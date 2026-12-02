import test from "node:test";
import assert from "node:assert/strict";
import {
  inspectStagingDurableObjectBindings,
  assertStagingLegacyBindingPreserved,
  usesLegacyWriteControlBindingReference,
} from "../staging-release-contract.js";

const TARGETS = [
  ["KNOWLEDGE_STORE", "KnowledgeStore"],
  ["ORCHESTRATOR_LEDGER", "OrchestratorLedger"],
  ["TENANT_DIRECTORY", "TenantDirectory"],
];

function targetBindings() {
  return TARGETS.map(([name, className], index) => ({
    name,
    type: "durable_object_namespace",
    class_name: className,
    namespace_id: (index + 1).toString(16).padStart(32, "0"),
  }));
}

function targetNamespaces(bindings = targetBindings()) {
  return bindings.map(binding => ({
    id: binding.namespace_id,
    name: `chat-gpt111-staging_${binding.class_name}`,
    script: "chat-gpt111-staging",
    class: binding.class_name,
    use_sqlite: true,
  }));
}

function legacyBinding() {
  return [{
    name: "WRITE_CONTROL",
    type: "durable_object_namespace",
    class_name: "WriteControl",
    namespace_id: "1d0f4257b609483eba4fc5fdb39ed781",
  }];
}

function legacyNamespace() {
  return [{
    id: "1d0f4257b609483eba4fc5fdb39ed781",
    name: "chat-gpt111-staging_WriteControl",
    script: "chat-gpt111-staging",
    class: "WriteControl",
    use_sqlite: true,
  }];
}

test("classifies an entirely absent application DO set as first install while preserving legacy WriteControl", () => {
  const bindings = legacyBinding();
  const inventory = [
    ...legacyNamespace(),
    {
      id: "0abb663bc2f54886a228975a7636f12f",
      name: "master-brain-cloud-agent_AgentBudget",
      script: "master-brain-cloud-agent",
      class: "AgentBudget",
      use_sqlite: true,
    },
  ];
  const result = inspectStagingDurableObjectBindings(bindings, inventory);
  assert.equal(result.state, "first-install");
  assert.equal(result.lifecycle, "declarative-exports");
  assert.deepEqual(result.classes, []);
  assert.deepEqual(
    assertStagingLegacyBindingPreserved(bindings, bindings, inventory),
    {
      preserved: true,
      bindingName: "WRITE_CONTROL",
      className: "WriteControl",
      namespaceId: "1d0f4257b609483eba4fc5fdb39ed781",
      storage: "sqlite",
    },
  );
});

test("accepts only the complete expected SQLite application DO binding set", () => {
  const bindings = targetBindings();
  const result = inspectStagingDurableObjectBindings(bindings, targetNamespaces(bindings));
  assert.equal(result.state, "existing");
  assert.equal(result.lifecycle, "declarative-exports");
  assert.deepEqual(result.classes.map(item => [item.name, item.className, item.storage]), [
    ["KNOWLEDGE_STORE", "KnowledgeStore", "sqlite"],
    ["ORCHESTRATOR_LEDGER", "OrchestratorLedger", "sqlite"],
    ["TENANT_DIRECTORY", "TenantDirectory", "sqlite"],
  ]);
});

test("fails closed on a partial Durable Object binding set", () => {
  assert.throws(() =>
    inspectStagingDurableObjectBindings(targetBindings().slice(0, 2), targetNamespaces()),
  );
});

test("fails closed on duplicate binding names or duplicate namespace aliases", () => {
  const bindings = targetBindings();
  assert.throws(() =>
    inspectStagingDurableObjectBindings([...bindings, { ...bindings[0] }], targetNamespaces(bindings)),
  );

  const aliased = targetBindings();
  aliased[1].namespace_id = aliased[0].namespace_id;
  assert.throws(() =>
    inspectStagingDurableObjectBindings(aliased, targetNamespaces(aliased)),
  );
});

test("fails closed on wrong type, class, missing, foreign, or non-SQLite namespaces", () => {
  const mutations = [
    bindings => { bindings[0].type = "kv_namespace"; },
    bindings => { bindings[0].class_name = "OtherClass"; },
    bindings => { bindings[0].namespace_id = ""; },
  ];
  for (const mutate of mutations) {
    const bindings = targetBindings();
    mutate(bindings);
    assert.throws(() => inspectStagingDurableObjectBindings(bindings, targetNamespaces()));
  }

  const bindings = targetBindings();
  assert.throws(() => inspectStagingDurableObjectBindings(bindings, targetNamespaces(bindings).slice(1)));

  const foreign = targetNamespaces();
  foreign[0].script = "another-worker";
  assert.throws(() => inspectStagingDurableObjectBindings(bindings, foreign));

  const nonSqlite = targetNamespaces();
  nonSqlite[0].use_sqlite = false;
  assert.throws(() => inspectStagingDurableObjectBindings(bindings, nonSqlite));

  const orphaned = targetNamespaces();
  orphaned.push({
    id: "ffffffffffffffffffffffffffffffff",
    name: "chat-gpt111-staging_Orphan",
    script: "chat-gpt111-staging",
    class: "KnowledgeStore",
    use_sqlite: true,
  });
  assert.throws(() => inspectStagingDurableObjectBindings(bindings, orphaned));
});

test("requires existing WriteControl binding and namespace to remain exact after release", () => {
  const prior = legacyBinding();
  const inventory = legacyNamespace();
  assert.equal(
    assertStagingLegacyBindingPreserved(prior, [...prior, ...targetBindings()], inventory).preserved,
    true,
  );
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, targetBindings(), inventory));
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, [{
    ...prior[0],
    namespace_id: "00000000000000000000000000000001",
  }, ...targetBindings()], inventory));
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, prior, []));
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, prior, [{
    ...inventory[0],
    script: "another-worker",
  }]));
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, prior, [{
    ...inventory[0],
    use_sqlite: false,
  }]));
});

test("rejects duplicate or malformed legacy WriteControl bindings", () => {
  const prior = legacyBinding();
  const inventory = legacyNamespace();
  assert.throws(() => assertStagingLegacyBindingPreserved([], prior, inventory));
  assert.throws(() => assertStagingLegacyBindingPreserved([...prior, ...prior], prior, inventory));
  assert.throws(() => assertStagingLegacyBindingPreserved(prior, [...prior, ...prior], inventory));
  assert.throws(() => assertStagingLegacyBindingPreserved(
    [{ ...prior[0], namespace_id: "not-an-id" }],
    prior,
    inventory,
  ));
});

test("detects actual legacy binding use without mistaking class exports for runtime access", () => {
  for (const source of [
    "const store = env.WRITE_CONTROL;",
    "const store = env?.WRITE_CONTROL;",
    "const store = ctx.env.WRITE_CONTROL;",
    "const store = context.env[\"WRITE_CONTROL\"];",
    "const { WRITE_CONTROL } = env;",
  ]) {
    assert.equal(usesLegacyWriteControlBindingReference(source), true, source);
  }
  for (const source of [
    "export class WriteControl extends DurableObject {}",
    "export { WriteControl } from './write-control.js';",
    "const name = 'WRITE_CONTROL';",
    "env.MCP_AUTH_TOKEN;",
  ]) {
    assert.equal(usesLegacyWriteControlBindingReference(source), false, source);
  }
  assert.throws(() => usesLegacyWriteControlBindingReference(null));
});
