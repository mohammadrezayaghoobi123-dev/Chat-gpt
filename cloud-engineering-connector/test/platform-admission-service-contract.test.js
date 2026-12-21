import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const connectorDirectory = dirname(testDirectory);

function read(relativePath) {
  return readFileSync(join(connectorDirectory, relativePath), "utf8");
}

function serviceEntries(toml) {
  const entries = [];
  let section = null;
  let current = {};
  const flush = () => {
    if (section?.endsWith(".services]]") || section === "[[services]]") {
      entries.push({ section, ...current });
    }
  };
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[[")) {
      flush();
      section = line;
      current = {};
      continue;
    }
    const match = /^(binding|service)\s*=\s*"([^"]+)"$/.exec(line);
    if (match) current[match[1]] = match[2];
  }
  flush();
  return entries;
}

function tableBody(toml, header) {
  const lines = toml.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === header);
  assert.notEqual(start, -1, `Worker Wrangler config must declare ${header}`);
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;
  return lines.slice(start + 1, end).join("\n");
}

function serviceName(toml, staging = false) {
  const body = staging ? tableBody(toml, "[env.staging]") : toml.split(/^\s*\[/m)[0];
  const match = /^name\s*=\s*"([^"]+)"/m.exec(body);
  assert.ok(match, "Worker Wrangler config must declare its service name in the selected scope");
  return match[1];
}

function durableObjectBindings(toml, section) {
  const entries = [];
  let activeSection = null;
  let current = null;
  const flush = () => {
    if (activeSection && current) entries.push({ section: activeSection, ...current });
  };
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[[")) {
      flush();
      activeSection = line;
      current = {};
      continue;
    }
    if (line.startsWith("[")) {
      flush();
      activeSection = line;
      current = null;
      continue;
    }
    if (!current) continue;
    const match = /^(name|class_name|script_name)\s*=\s*"([^"]+)"$/.exec(line);
    if (match) current[match[1]] = match[2];
  }
  flush();
  return entries.filter(entry => entry.section === section);
}

function assertDurableObjectBinding(toml, section, name, className, scriptName) {
  const entry = durableObjectBindings(toml, section).find(item => item.name === name);
  assert.ok(entry, `Missing ${section} binding ${name}`);
  assert.equal(entry.class_name, className, `${name} must use its declared Durable Object class`);
  if (scriptName === undefined) {
    assert.equal(entry.script_name, undefined, `${name} must remain bound to the local Worker`);
  } else {
    assert.equal(entry.script_name, scriptName, `${name} must target the expected Worker service`);
  }
}


function assertNoDurableObjectBinding(toml, section, name) {
  assert.equal(durableObjectBindings(toml, section).some(entry => entry.name === name), false,
    `Unexpected ${section} binding ${name}`);
}

function assertServiceTarget(toml, binding, target, staging = false) {
  const section = staging ? "[[env.staging.services]]" : "[[services]]";
  const entry = serviceEntries(toml).find(item =>
    item.section === section && item.binding === binding
  );
  assert.ok(entry, `Missing ${section} binding ${binding}`);
  assert.equal(entry.service, target, `${binding} must target the declared Worker service`);
}

function assertWorkerExists(directory) {
  assert.ok(existsSync(join(connectorDirectory, directory, "worker.js")),
    `Missing Worker entrypoint: ${directory}/worker.js`);
  assert.ok(existsSync(join(connectorDirectory, directory, "wrangler.toml")),
    `Missing Worker Wrangler config: ${directory}/wrangler.toml`);
}

test("root and staging Scheduler service bindings resolve to real Worker services", () => {
  const root = read("wrangler.toml");
  const scheduler = read("platform-admission-scheduler/wrangler.toml");
  assertWorkerExists("platform-admission-scheduler");
  assertServiceTarget(root, "PLATFORM_ADMISSION_SCHEDULER", serviceName(scheduler));
  assertServiceTarget(root, "PLATFORM_ADMISSION_SCHEDULER", serviceName(scheduler, true), true);
});

test("Scheduler signer bindings resolve to isolated root and staging Worker services", () => {
  const scheduler = read("platform-admission-scheduler/wrangler.toml");
  const signer = read("platform-admission-signer/wrangler.toml");
  const directorySigner = read("platform-admission-directory-signer/wrangler.toml");
  assertWorkerExists("platform-admission-signer");
  assertWorkerExists("platform-admission-directory-signer");
  assertServiceTarget(scheduler, "PLATFORM_ADMISSION_SIGNER", serviceName(signer));
  assertServiceTarget(scheduler, "PLATFORM_ADMISSION_SIGNER", serviceName(signer, true), true);
  assertServiceTarget(scheduler, "DIRECTORY_POLICY_SIGNER", serviceName(directorySigner));
  assertServiceTarget(scheduler, "DIRECTORY_POLICY_SIGNER", serviceName(directorySigner, true), true);
});

test("Scheduler and signer Durable Object bindings have their required migrations and Ledger targets", () => {
  const root = read("wrangler.toml");
  const scheduler = read("platform-admission-scheduler/wrangler.toml");
  const signer = read("platform-admission-signer/wrangler.toml");
  const directorySigner = read("platform-admission-directory-signer/wrangler.toml");

  assertDurableObjectBinding(scheduler, "[[durable_objects.bindings]]",
    "ORCHESTRATOR_LEDGER", "OrchestratorLedger", "chat-gpt111");
  assertDurableObjectBinding(scheduler, "[[env.staging.durable_objects.bindings]]",
    "ORCHESTRATOR_LEDGER", "OrchestratorLedger", "chat-gpt111-staging");

  assert.match(signer, /name\s*=\s*"ISSUANCE_REGISTRY"[\s\S]*?class_name\s*=\s*"AdmissionIssuanceRegistry"/);
  assert.match(signer, /new_sqlite_classes\s*=\s*\["AdmissionIssuanceRegistry"\]/);
  assertDurableObjectBinding(directorySigner, "[[durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111");
  assertDurableObjectBinding(directorySigner, "[[env.staging.durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111-staging");
  assertDurableObjectBinding(root, "[[durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", undefined);
});


test("Connector ADMISSION_SIGNER binding resolves to the dedicated legacy signer Worker in root and staging", () => {
  const root = read("wrangler.toml");
  const signer = read("admission-signer/wrangler.toml");
  assertWorkerExists("admission-signer");
  assertServiceTarget(root, "ADMISSION_SIGNER", serviceName(signer));
  assertServiceTarget(root, "ADMISSION_SIGNER", serviceName(signer, true), true);
});


test("root and staging Durable Object graph preserves environment isolation and cross-Worker targets", () => {
  const connector = read("wrangler.toml");
  const scheduler = read("platform-admission-scheduler/wrangler.toml");
  const directorySigner = read("platform-admission-directory-signer/wrangler.toml");
  const platformSigner = read("platform-admission-signer/wrangler.toml");

  // Main Connector: Registry is intentionally Staging-only; do not silently
  // introduce a root/default Registry binding or lose the Staging dependency.
  for (const [name, className] of [
    ["KNOWLEDGE_STORE", "KnowledgeStore"],
    ["ORCHESTRATOR_LEDGER", "OrchestratorLedger"],
    ["TENANT_DIRECTORY", "TenantDirectory"],
  ]) {
    assertDurableObjectBinding(connector, "[[durable_objects.bindings]]", name, className, undefined);
    assertDurableObjectBinding(connector, "[[env.staging.durable_objects.bindings]]", name, className, undefined);
  }
  assertNoDurableObjectBinding(connector, "[[durable_objects.bindings]]", "TENANT_REGISTRY");
  assertDurableObjectBinding(connector, "[[env.staging.durable_objects.bindings]]",
    "TENANT_REGISTRY", "TenantRegistry", undefined);
  assertDurableObjectBinding(connector, "[[env.staging.durable_objects.bindings]]",
    "WRITE_CONTROL", "WriteControl", undefined);

  // Scheduler queue is local to each Scheduler Worker; Ledger is cross-script
  // and must target the environment-matched Connector Worker.
  assertDurableObjectBinding(scheduler, "[[durable_objects.bindings]]",
    "ADMISSION_INTENT_QUEUE", "AdmissionIntentQueue", undefined);
  assertDurableObjectBinding(scheduler, "[[env.staging.durable_objects.bindings]]",
    "ADMISSION_INTENT_QUEUE", "AdmissionIntentQueue", undefined);
  assertDurableObjectBinding(scheduler, "[[durable_objects.bindings]]",
    "ORCHESTRATOR_LEDGER", "OrchestratorLedger", "chat-gpt111");
  assertDurableObjectBinding(scheduler, "[[env.staging.durable_objects.bindings]]",
    "ORCHESTRATOR_LEDGER", "OrchestratorLedger", "chat-gpt111-staging");

  // Directory signer uses Directory in both environments and Registry only in Staging.
  assertDurableObjectBinding(directorySigner, "[[durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111");
  assertNoDurableObjectBinding(directorySigner, "[[durable_objects.bindings]]", "TENANT_REGISTRY");
  assertDurableObjectBinding(directorySigner, "[[env.staging.durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111-staging");
  assertDurableObjectBinding(directorySigner, "[[env.staging.durable_objects.bindings]]",
    "TENANT_REGISTRY", "TenantRegistry", "chat-gpt111-staging");

  // Platform signer owns a separate issuance registry in each environment.
  assertDurableObjectBinding(platformSigner, "[[durable_objects.bindings]]",
    "ISSUANCE_REGISTRY", "AdmissionIssuanceRegistry", undefined);
  assertDurableObjectBinding(platformSigner, "[[env.staging.durable_objects.bindings]]",
    "ISSUANCE_REGISTRY", "AdmissionIssuanceRegistry", undefined);
  assert.match(platformSigner, /\[\[migrations\]\][\s\S]*?tag = "v1"[\s\S]*?new_sqlite_classes = \["AdmissionIssuanceRegistry"\]/);
  assert.match(platformSigner, /\[\[env\.staging\.migrations\]\][\s\S]*?tag = "v1"[\s\S]*?new_sqlite_classes = \["AdmissionIssuanceRegistry"\]/);
});
