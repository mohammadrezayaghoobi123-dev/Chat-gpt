import test from "node:test";
import assert from "node:assert/strict";
import {
  inspectStagingDurableObjectBindings,
  assertStagingWriteControlPreserved,
  LEGACY_WRITE_CONTROL_NAMESPACE,
  STAGING_WORKER_NAME,
} from "../staging-release-contract.js";

const TARGETS = [
  ["KNOWLEDGE_STORE", "KnowledgeStore"],
  ["ORCHESTRATOR_LEDGER", "OrchestratorLedger"],
  ["SECURITY_GATE_LEDGER", "SecurityGateLedger"],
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
    name: STAGING_WORKER_NAME + "_" + binding.class_name,
    script: STAGING_WORKER_NAME,
    class: binding.class_name,
    use_sqlite: true,
  }));
}

function legacyBinding(namespaceId = LEGACY_WRITE_CONTROL_NAMESPACE) {
  return {
    name: "WRITE_CONTROL",
    type: "durable_object_namespace",
    class_name: "WriteControl",
    namespace_id: namespaceId,
  };
}

function legacyNamespace(namespaceId = LEGACY_WRITE_CONTROL_NAMESPACE) {
  return {
    id: namespaceId,
    name: STAGING_WORKER_NAME + "_WriteControl",
    script: STAGING_WORKER_NAME,
    class: "WriteControl",
    use_sqlite: true,
  };
}

test("classifies first install when application classes are absent but WriteControl exists", () => {
  const result = inspectStagingDurableObjectBindings(
    [legacyBinding()],
    [legacyNamespace()],
  );
  assert.equal(result.state, "first-install");
  assert.deepEqual(result.classes, []);
});

test("accepts only the complete expected SQLite application Durable Object set", () => {
  const bindings = targetBindings();
  const result = inspectStagingDurableObjectBindings(bindings, targetNamespaces(bindings));
  assert.equal(result.state, "existing");
  assert.deepEqual(result.classes.map(item => [item.name, item.className, item.storage]), [
    ["KNOWLEDGE_STORE", "KnowledgeStore", "sqlite"],
    ["ORCHESTRATOR_LEDGER", "OrchestratorLedger", "sqlite"],
    ["SECURITY_GATE_LEDGER", "SecurityGateLedger", "sqlite"],
    ["TENANT_DIRECTORY", "TenantDirectory", "sqlite"],
  ]);
});

test("allows only the declared not-yet-deployed SecurityGateLedger during preflight", () => {
  const bindings = targetBindings().filter(binding => binding.name !== "SECURITY_GATE_LEDGER");
  const inventory = targetNamespaces(bindings);
  const result = inspectStagingDurableObjectBindings(
    bindings,
    inventory,
    STAGING_WORKER_NAME,
    { allowMissing: ["SECURITY_GATE_LEDGER"], requireExisting: true },
  );
  assert.equal(result.state, "existing");
  assert.equal(result.classes.length, 3);

  assert.throws(() => inspectStagingDurableObjectBindings(
    bindings.filter(binding => binding.name !== "TENANT_DIRECTORY"),
    targetNamespaces(bindings.filter(binding => binding.name !== "TENANT_DIRECTORY")),
    STAGING_WORKER_NAME,
    { allowMissing: ["SECURITY_GATE_LEDGER"], requireExisting: true },
  ));

  assert.throws(() => inspectStagingDurableObjectBindings(
    bindings,
    [...inventory, {
      id: "00000000000000000000000000000009",
      script: STAGING_WORKER_NAME,
      class: "SecurityGateLedger",
      use_sqlite: true,
    }],
    STAGING_WORKER_NAME,
    { allowMissing: ["SECURITY_GATE_LEDGER"], requireExisting: true },
  ));
});

test("fails closed on partial, duplicate, or aliased application namespaces", () => {
  assert.throws(() => inspectStagingDurableObjectBindings(
    targetBindings().slice(0, 2),
    targetNamespaces(),
  ));

  const duplicate = targetBindings();
  duplicate.push({ ...duplicate[0] });
  assert.throws(() => inspectStagingDurableObjectBindings(duplicate, targetNamespaces()));

  const aliased = targetBindings();
  aliased[1].namespace_id = aliased[0].namespace_id;
  assert.throws(() => inspectStagingDurableObjectBindings(aliased, targetNamespaces(aliased)));
});

test("fails closed on wrong type, wrong class, malformed ID, missing, foreign, or non-SQLite namespaces", () => {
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
});

test("requires WriteControl to remain bound to its exact pre-existing Staging SQLite namespace", () => {
  const before = [legacyBinding()];
  const after = [...targetBindings(), legacyBinding()];
  const inventory = [...targetNamespaces(), legacyNamespace()];
  const result = assertStagingWriteControlPreserved(before, after, inventory);
  assert.deepEqual(result, {
    preserved: true,
    bindingName: "WRITE_CONTROL",
    className: "WriteControl",
    namespaceId: LEGACY_WRITE_CONTROL_NAMESPACE,
    storage: "sqlite",
  });
});

test("fails closed when WriteControl is missing, remapped, duplicated, foreign, or non-SQLite", () => {
  const before = [legacyBinding()];
  assert.throws(() => assertStagingWriteControlPreserved(before, [], [legacyNamespace()]));
  assert.throws(() => assertStagingWriteControlPreserved(before, [
    { ...legacyBinding(), namespace_id: "00000000000000000000000000000001" },
  ], [legacyNamespace()]));
  assert.throws(() => assertStagingWriteControlPreserved(before, [
    legacyBinding(), legacyBinding(),
  ], [legacyNamespace()]));
  assert.throws(() => assertStagingWriteControlPreserved([], [], [legacyNamespace()]));
  assert.throws(() => assertStagingWriteControlPreserved(before, [legacyBinding()], [
    { ...legacyNamespace(), script: "another-worker" },
  ]));
  assert.throws(() => assertStagingWriteControlPreserved(before, [legacyBinding()], [
    { ...legacyNamespace(), use_sqlite: false },
  ]));
});
