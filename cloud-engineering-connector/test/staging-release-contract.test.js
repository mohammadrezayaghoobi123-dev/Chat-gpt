import test from "node:test";
import assert from "node:assert/strict";
import {
  inspectStagingDurableObjectBindings,
  assertStagingLegacyNamespacePreserved,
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
  return bindings.map((binding, index) => ({
    id: binding.namespace_id,
    name: `chat-gpt111-staging_${binding.class_name}`,
    script: "chat-gpt111-staging",
    class: binding.class_name,
    use_sqlite: true,
  }));
}

test("classifies an entirely absent target set as first-install without treating unrelated namespaces as targets", () => {
  const unrelated = [
    {
      id: "1d0f4257b609483eba4fc5fdb39ed781",
      name: "chat-gpt111-staging_WriteControl",
      script: "chat-gpt111-staging",
      class: "WriteControl",
      use_sqlite: true,
    },
    {
      id: "0abb663bc2f54886a228975a7636f12f",
      name: "master-brain-cloud-agent_AgentBudget",
      script: "master-brain-cloud-agent",
      class: "AgentBudget",
      use_sqlite: true,
    },
  ];
  const result = inspectStagingDurableObjectBindings(
    [{ name: "WRITE_CONTROL", type: "durable_object_namespace", class_name: "WriteControl", namespace_id: unrelated[0].id }],
    unrelated,
  );
  assert.equal(result.state, "first-install");
  assert.deepEqual(result.classes, []);
});

test("accepts only the complete expected SQLite Durable Object binding set", () => {
  const bindings = targetBindings();
  const result = inspectStagingDurableObjectBindings(bindings, targetNamespaces(bindings));
  assert.equal(result.state, "existing");
  assert.deepEqual(result.classes.map(item => [item.name, item.className, item.migrationTag]), [
    ["KNOWLEDGE_STORE", "KnowledgeStore", "v1"],
    ["ORCHESTRATOR_LEDGER", "OrchestratorLedger", "v2"],
    ["TENANT_DIRECTORY", "TenantDirectory", "v3"],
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
    assert.throws(() =>
      inspectStagingDurableObjectBindings(bindings, targetNamespaces()),
    );
  }

  const bindings = targetBindings();
  assert.throws(() =>
    inspectStagingDurableObjectBindings(bindings, targetNamespaces(bindings).slice(1)),
  );

  const foreign = targetNamespaces();
  foreign[0].script = "another-worker";
  assert.throws(() =>
    inspectStagingDurableObjectBindings(bindings, foreign),
  );

  const nonSqlite = targetNamespaces();
  nonSqlite[0].use_sqlite = false;
  assert.throws(() =>
    inspectStagingDurableObjectBindings(bindings, nonSqlite),
  );
});

test("preserves the legacy WriteControl namespace while allowing an unused binding to detach", () => {
  const prior = [{
    name: "WRITE_CONTROL",
    type: "durable_object_namespace",
    class_name: "WriteControl",
    namespace_id: "1d0f4257b609483eba4fc5fdb39ed781",
  }];
  const inventory = [{
    id: prior[0].namespace_id,
    name: "chat-gpt111-staging_WriteControl",
    script: "chat-gpt111-staging",
    class: "WriteControl",
    use_sqlite: true,
  }];

  assert.equal(assertStagingLegacyNamespacePreserved(prior, [...prior, ...targetBindings()], inventory), true);
  assert.equal(assertStagingLegacyNamespacePreserved(prior, targetBindings(), inventory), true);
  assert.throws(() => assertStagingLegacyNamespacePreserved(prior, [{
    ...prior[0],
    namespace_id: "00000000000000000000000000000001",
  }, ...targetBindings()], inventory));
  assert.throws(() => assertStagingLegacyNamespacePreserved(prior, targetBindings(), []));
});

test("permits the legacy binding to be absent without requiring its creation", () => {
  assert.equal(assertStagingLegacyNamespacePreserved([], targetBindings()), false);
});

test("validates the legacy WriteControl namespace owner and SQLite state", () => {
  const prior = [{
    name: "WRITE_CONTROL",
    type: "durable_object_namespace",
    class_name: "WriteControl",
    namespace_id: "1d0f4257b609483eba4fc5fdb39ed781",
  }];
  const inventory = [{
    id: prior[0].namespace_id,
    name: "chat-gpt111-staging_WriteControl",
    script: "chat-gpt111-staging",
    class: "WriteControl",
    use_sqlite: true,
  }];
  assert.equal(assertStagingLegacyNamespacePreserved(prior, prior, inventory), true);
  assert.throws(() => assertStagingLegacyNamespacePreserved(prior, prior, []));
  assert.throws(() => assertStagingLegacyNamespacePreserved(prior, prior, [{
    ...inventory[0],
    script: "another-worker",
  }]));
  assert.throws(() => assertStagingLegacyNamespacePreserved(prior, prior, [{
    ...inventory[0],
    use_sqlite: false,
  }]));
});
