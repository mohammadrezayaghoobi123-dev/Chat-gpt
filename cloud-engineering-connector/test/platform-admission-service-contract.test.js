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

function serviceName(toml, staging = false) {
  const pattern = staging
    ? /\[env\.staging\][\s\S]*?^name\s*=\s*"([^"]+)"/m
    : /^name\s*=\s*"([^"]+)"/m;
  const match = pattern.exec(toml);
  assert.ok(match, "Worker Wrangler config must declare its service name");
  return match[1];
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

  assert.match(scheduler, /name\s*=\s*"ADMISSION_INTENT_QUEUE"[\s\S]*?class_name\s*=\s*"AdmissionIntentQueue"/);
  assert.match(scheduler, /new_sqlite_classes\s*=\s*\["AdmissionIntentQueue"\]/);
  assert.match(scheduler, /name\s*=\s*"ORCHESTRATOR_LEDGER"[\s\S]*?class_name\s*=\s*"OrchestratorLedger"[\s\S]*?script_name\s*=\s*"chat-gpt111"/);
  assert.match(scheduler, /\[env\.staging\][\s\S]*?script_name\s*=\s*"chat-gpt111-staging"/);

  assert.match(signer, /name\s*=\s*"ISSUANCE_REGISTRY"[\s\S]*?class_name\s*=\s*"AdmissionIssuanceRegistry"/);
  assert.match(signer, /new_sqlite_classes\s*=\s*\["AdmissionIssuanceRegistry"\]/);
  assert.match(directorySigner, /name\s*=\s*"TENANT_DIRECTORY"[\s\S]*?class_name\s*=\s*"TenantDirectory"[\s\S]*?script_name\s*=\s*"chat-gpt111"/);
  assert.match(directorySigner, /\[env\.staging\][\s\S]*?script_name\s*=\s*"chat-gpt111-staging"/);
  assert.match(root, /name\s*=\s*"TENANT_DIRECTORY"[\s\S]*?class_name\s*=\s*"TenantDirectory"/);
});
