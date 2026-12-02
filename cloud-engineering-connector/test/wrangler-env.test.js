import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const workerSource = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
const stagingStart = config.search(/^\[env\.staging(?:\.|\])/m);
const staging = stagingStart >= 0 ? config.slice(stagingStart) : "";

function namespaceId(section) {
  const match = section.match(/namespace_id\s*=\s*"([0-9]+)"/);
  return match?.[1] ?? null;
}

function arrayTableBlocks(source, tableName) {
  const marker = `[[${tableName}]]`;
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

function hasNameAndClass(blocks, name, className) {
  return blocks.some(block =>
    new RegExp(`^name\\s*=\\s*"${name}"\\s*$`, "m").test(block) &&
    new RegExp(`^class_name\\s*=\\s*"${className}"\\s*$`, "m").test(block),
  );
}

function hasMigration(blocks, tag, className) {
  return blocks.some(block =>
    new RegExp(`^tag\\s*=\\s*"${tag}"\\s*$`, "m").test(block) &&
    new RegExp(`^new_sqlite_classes\\s*=\\s*\\["${className}"\\]\\s*$`, "m").test(block),
  );
}

const durableObjectContracts = [
  { binding: "KNOWLEDGE_STORE", className: "KnowledgeStore", migration: "v1" },
  { binding: "ORCHESTRATOR_LEDGER", className: "OrchestratorLedger", migration: "v2" },
  { binding: "TENANT_DIRECTORY", className: "TenantDirectory", migration: "v3" },
];

test("Staging declares its own Rate Limiting namespace", () => {
  assert.ok(staging, "missing Staging environment configuration");
  assert.match(staging, /\[\[env\.staging\.ratelimits\]\]/);
  assert.equal(namespaceId(staging), "78294164");
});

test("Staging and Production Rate Limiting namespaces are distinct positive integers", () => {
  const productionId = namespaceId(stagingStart >= 0 ? config.slice(0, stagingStart) : config);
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
  const productionSection = config.slice(0, config.indexOf("[env.staging.vars]"));
  const stagingSection = config.slice(config.indexOf("[env.staging.vars]"));
  assert.ok(productionSection.includes("[[kv_namespaces]]"));
  assert.ok(productionSection.includes('binding = "OAUTH_KV"'));
  assert.ok(productionSection.includes('id = "3cc3207de5754d7cb968be0df9604cac"'));
  assert.ok(stagingSection.includes("[[env.staging.kv_namespaces]]"));
  assert.ok(stagingSection.includes('binding = "OAUTH_KV"'));
  assert.ok(stagingSection.includes('id = "4a2b689d12f34f3e8348720c0637589d"'));
  assert.notEqual("3cc3207de5754d7cb968be0df9604cac", "4a2b689d12f34f3e8348720c0637589d");
});

test("Production exports and declares every required Durable Object binding and migration", () => {
  const bindings = arrayTableBlocks(config, "durable_objects.bindings");
  const migrations = arrayTableBlocks(config, "migrations");

  for (const contract of durableObjectContracts) {
    assert.ok(
      hasNameAndClass(bindings, contract.binding, contract.className),
      `Production must bind ${contract.binding} to ${contract.className}`,
    );
    assert.ok(
      hasMigration(migrations, contract.migration, contract.className),
      `Production must migrate ${contract.className} in ${contract.migration}`,
    );
  }
});

test("Staging independently declares every required Durable Object binding and migration", () => {
  const bindings = arrayTableBlocks(staging, "env.staging.durable_objects.bindings");
  const migrations = arrayTableBlocks(staging, "env.staging.migrations");

  for (const contract of durableObjectContracts) {
    assert.ok(
      hasNameAndClass(bindings, contract.binding, contract.className),
      `Staging must bind ${contract.binding} to ${contract.className}; Durable Object bindings are environment-scoped`,
    );
    assert.ok(
      hasMigration(migrations, contract.migration, contract.className),
      `Staging must declare migration ${contract.migration} for ${contract.className}`,
    );
  }
});

test("Worker entrypoint exports every configured Durable Object class", () => {
  for (const { className } of durableObjectContracts) {
    assert.match(
      indexSource,
      new RegExp(`export\\s*\\{\\s*${className}\\s*\\}\\s*from\\s*["']`),
      `index.js must export ${className}`,
    );
  }
});

test("tenant project-action code fails closed through the configured TenantDirectory binding", () => {
  assert.match(workerSource, /createTenantDirectoryAdapters\(env\.TENANT_DIRECTORY,/);
  assert.match(workerSource, /action:\s*"project\.create_pr"/);
});
