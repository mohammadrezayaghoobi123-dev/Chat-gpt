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

test("Scheduler routes Ledger operations through private Runtime and Runtime retains the canonical Ledger binding", () => {
  const root = read("wrangler.toml");
  const scheduler = read("platform-admission-scheduler/wrangler.toml");
  const runtime = read("orchestrator-runtime/wrangler.toml");
  const signer = read("platform-admission-signer/wrangler.toml");
  const directorySigner = read("platform-admission-directory-signer/wrangler.toml");

  assertWorkerExists("orchestrator-runtime");
  assertServiceTarget(scheduler, "ORCHESTRATOR_RUNTIME", "chat-gpt111-orchestrator-runtime");
  assertServiceTarget(scheduler, "ORCHESTRATOR_RUNTIME", serviceName(runtime), true);
  assert.equal(
    durableObjectBindings(scheduler, "[[durable_objects.bindings]]")
      .some(entry => entry.name === "ORCHESTRATOR_LEDGER"),
    false,
    "Scheduler must not bind the Ledger Durable Object directly",
  );
  assert.equal(
    durableObjectBindings(scheduler, "[[env.staging.durable_objects.bindings]]")
      .some(entry => entry.name === "ORCHESTRATOR_LEDGER"),
    false,
    "Staging Scheduler must not bind the Ledger Durable Object directly",
  );
  assertDurableObjectBinding(runtime, "[[durable_objects.bindings]]",
    "ORCHESTRATOR_LEDGER", "OrchestratorLedger", "chat-gpt111-staging");
  assert.match(runtime, /ORCHESTRATOR_LEDGER_ID\s*=\s*"platform-task-admission-global-v1"/,
    "Runtime must reuse the existing Scheduler Ledger object identity");

  assert.match(signer, /name\s*=\s*"ISSUANCE_REGISTRY"[\s\S]*?class_name\s*=\s*"AdmissionIssuanceRegistry"/);
  assert.match(signer, /new_sqlite_classes\s*=\s*\["AdmissionIssuanceRegistry"\]/);
  assertDurableObjectBinding(directorySigner, "[[durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111");
  assertDurableObjectBinding(directorySigner, "[[env.staging.durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", "chat-gpt111-staging");
  assertDurableObjectBinding(root, "[[durable_objects.bindings]]",
    "TENANT_DIRECTORY", "TenantDirectory", undefined);
});
