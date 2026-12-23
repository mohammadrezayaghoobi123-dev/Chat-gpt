import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const workerSource = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
const writeControlSource = readFileSync(new URL("../write-control.js", import.meta.url), "utf8");
const runtimeConfig = readFileSync(new URL("../orchestrator-runtime/wrangler.toml", import.meta.url), "utf8");
const runtimeWorkerSource = readFileSync(new URL("../orchestrator-runtime/worker.js", import.meta.url), "utf8");
const testConfig = readFileSync(new URL("../wrangler.test.toml", import.meta.url), "utf8");
const stagingStart = config.search(/^\[env\.staging\.vars\]/m);
const production = stagingStart >= 0 ? config.slice(0, stagingStart) : "";
const staging = stagingStart >= 0 ? config.slice(stagingStart) : "";

function namespaceId(section) {
  const match = section.match(/namespace_id\s*=\s*"([0-9]+)"/);
  return match?.[1] ?? null;
}

function arrayTableBlocks(source, marker) {
  const blocks = [];
  let cursor = 0;
  while (true) {
    const start = source.indexOf(marker, cursor);
    if (start < 0) break;
    const contentStart = start + marker.length;
    const remainder = source.slice(contentStart);
    const nextTable = remainder.search(/\r?\n(?=\[)/);
    blocks.push(nextTable < 0 ? remainder : remainder.slice(0, nextTable));
    cursor = contentStart + (nextTable < 0 ? remainder.length : nextTable);
  }
  return blocks;
}

function tableBlock(source, header) {
  const marker = `[${header}]`;
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const contentStart = start + marker.length;
  const remainder = source.slice(contentStart);
  const nextTable = remainder.search(/\r?\n(?=\[)/);
  return nextTable < 0 ? remainder : remainder.slice(0, nextTable);
}

function hasNameAndClass(blocks, name, className) {
  return blocks.some(block =>
    new RegExp(`^name\\s*=\\s*"${name}"\\s*$`, "m").test(block) &&
    new RegExp(`^class_name\\s*=\\s*"${className}"\\s*$`, "m").test(block),
  );
}

function hasExport(section, prefix, className) {
  const block = tableBlock(section, `${prefix}.${className}`);
  return Boolean(
    block &&
    /^type\s*=\s*"durable-object"\s*$/m.test(block) &&
    /^storage\s*=\s*"sqlite"\s*$/m.test(block),
  );
}

const productionContracts = [
  { binding: "KNOWLEDGE_STORE", className: "KnowledgeStore" },
  { binding: "ORCHESTRATOR_LEDGER", className: "OrchestratorLedger" },
  { binding: "TENANT_DIRECTORY", className: "TenantDirectory" },
];
const stagingContracts = [
  { binding: "KNOWLEDGE_STORE", className: "KnowledgeStore" },
  { binding: "TENANT_DIRECTORY", className: "TenantDirectory" },
  { binding: "WRITE_CONTROL", className: "WriteControl" },
];

test("Staging declares its own Rate Limiting namespace", () => {
  assert.ok(staging, "missing Staging environment configuration");
  assert.match(staging, /\[\[env\.staging\.ratelimits\]\]/);
  assert.equal(namespaceId(staging), "78294164");
});

test("Staging and Production Rate Limiting namespaces are distinct positive integers", () => {
  const productionId = namespaceId(production);
  const stagingId = namespaceId(staging);
  assert.ok(productionId && /^[1-9][0-9]*$/.test(productionId));
  assert.ok(stagingId && /^[1-9][0-9]*$/.test(stagingId));
  assert.notEqual(stagingId, productionId);
});

test("Staging explicitly declares non-inherited runtime variables", () => {
  assert.match(staging, /\[env\.staging\.vars\]/);
  assert.match(staging, /SERVICE_MODE\s*=\s*"cloud"/);
});

test("Production and Staging declare isolated OAuth KV namespaces", () => {
  assert.ok(production.includes("[[kv_namespaces]]"));
  assert.ok(production.includes('binding = "OAUTH_KV"'));
  assert.ok(production.includes('id = "3cc3207de5754d7cb968be0df9604cac"'));
  assert.ok(staging.includes("[[env.staging.kv_namespaces]]"));
  assert.ok(staging.includes('binding = "OAUTH_KV"'));
  assert.ok(staging.includes('id = "4a2b689d12f34f3e8348720c0637589d"'));
  assert.notEqual("3cc3207de5754d7cb968be0df9604cac", "4a2b689d12f34f3e8348720c0637589d");
});

test("Production declares exactly the three application Durable Object bindings", () => {
  const bindings = arrayTableBlocks(production, "[[durable_objects.bindings]]");
  assert.equal(bindings.length, productionContracts.length);
  for (const contract of productionContracts) {
    assert.ok(hasNameAndClass(bindings, contract.binding, contract.className));
    assert.ok(hasExport(production, "exports", contract.className));
  }
  assert.ok(!hasNameAndClass(bindings, "WRITE_CONTROL", "WriteControl"));
  assert.equal(tableBlock(production, "exports.WriteControl"), null);
});

test("Staging declares only non-Ledger Durable Objects for the public MCP Worker", () => {
  const bindings = arrayTableBlocks(staging, "[[env.staging.durable_objects.bindings]]");
  assert.equal(bindings.length, stagingContracts.length);
  for (const contract of stagingContracts) {
    assert.ok(
      hasNameAndClass(bindings, contract.binding, contract.className),
      `Staging must bind ${contract.binding} to ${contract.className}`,
    );
    assert.ok(
      hasExport(staging, "env.staging.exports", contract.className),
      `Staging must keep ${contract.className} live with SQLite storage`,
    );
  }
});

test("Vitest Wrangler config cannot publish a public Worker or bind live Cloudflare resources", () => {
  assert.match(testConfig, /^name\s*=\s*"chat-gpt111-test-only"$/m);
  assert.match(testConfig, /^workers_dev\s*=\s*false$/m);
  assert.match(testConfig, /^preview_urls\s*=\s*false$/m);
  assert.match(testConfig, /https:\/\/test\.invalid/);
  assert.doesNotMatch(testConfig, /workers\.dev/);
  assert.doesNotMatch(testConfig, /3cc3207de5754d7cb968be0df9604cac|4a2b689d12f34f3e8348720c0637589d|78294163|78294164/);
});

test("Staging MCP Worker has no direct Ledger binding and reaches Runtime only through Service Binding", () => {
  assert.doesNotMatch(staging, /name\s*=\s*"ORCHESTRATOR_LEDGER"/);
  assert.match(staging, /binding\s*=\s*"ORCHESTRATOR_RUNTIME"/);
  assert.match(staging, /service\s*=\s*"chat-gpt111-orchestrator-runtime-staging"/);
  assert.ok(hasExport(staging, "env.staging.exports", "OrchestratorLedger"));
  assert.doesNotMatch(workerSource, /ORCHESTRATOR_LEDGER|ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS|LEDGER_WORKER_ASSERTION_KEYS/);
});

test("Private Runtime has no public Worker URL and binds the Staging-owned Ledger cross-script", () => {
  assert.match(runtimeConfig, /^workers_dev\s*=\s*false$/m);
  assert.match(runtimeConfig, /^preview_urls\s*=\s*false$/m);
  assert.match(runtimeConfig, /^name\s*=\s*"chat-gpt111-orchestrator-runtime-staging"$/m);
  assert.match(runtimeConfig, /^name\s*=\s*"ORCHESTRATOR_LEDGER"$/m);
  assert.match(runtimeConfig, /^class_name\s*=\s*"OrchestratorLedger"$/m);
  assert.match(runtimeConfig, /^script_name\s*=\s*"chat-gpt111-staging"$/m);
  assert.match(runtimeWorkerSource, /createOrchestratorWorkerAssertion/);
  assert.match(runtimeWorkerSource, /ORCHESTRATOR_LEDGER/);
  assert.match(runtimeConfig, /Required secret: ORCHESTRATOR_CALLER_ASSERTION_KEYS/);
  assert.match(runtimeConfig, /Required secret: ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS/);
  assert.match(runtimeConfig, /TASK_ADMISSION_PUBLIC_KEYS/);
  assert.match(runtimeConfig, /ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID/);
  assert.match(staging, /Required non-secret variable: ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS/);
});

test("OrchestratorLedger remains exported for the private cross-script binding", () => {
  assert.match(indexSource, /export\s*\{\s*OrchestratorLedger\s*\}\s*from/);
});

test("Worker uses declarative exports and does not mix in legacy Durable Object migrations", () => {
  assert.doesNotMatch(config, /^\s*\[\[(?:env\.staging\.)?migrations\]\]/m);
  assert.match(config, /^\[exports\.KnowledgeStore\]$/m);
  assert.match(config, /^\[env\.staging\.exports\.WriteControl\]$/m);
});

test("Worker entrypoint exports every configured Durable Object class", () => {
  for (const { className } of stagingContracts) {
    assert.match(
      indexSource,
      new RegExp(`export\\s*\\{\\s*${className}\\s*\\}\\s*from`),
      `index.js must export ${className}`,
    );
  }
});

test("WriteControl source preserves the SQLite-backed compatibility class", () => {
  assert.match(writeControlSource, /export class WriteControl extends DurableObject/);
  assert.match(writeControlSource, /CREATE TABLE IF NOT EXISTS write_operations/);
  assert.match(writeControlSource, /CREATE TABLE IF NOT EXISTS write_admissions/);
  assert.match(writeControlSource, /lease_generation/);
  assert.match(writeControlSource, /UNKNOWN/);
});

test("WriteControl remains isolated from the current public Worker request path", () => {
  assert.doesNotMatch(workerSource, /env\.WRITE_CONTROL/);
  assert.doesNotMatch(workerSource, /writeControl\./);
});

test("tenant project-action code fails closed through the configured TenantDirectory binding", () => {
  assert.match(workerSource, /createTenantDirectoryAdapters\(env\.TENANT_DIRECTORY,/);
  assert.match(workerSource, /action:\s*"project\.create_pr"/);
});
