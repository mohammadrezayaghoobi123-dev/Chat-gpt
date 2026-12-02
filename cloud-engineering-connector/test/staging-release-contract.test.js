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
    ["TENANT_DIRECTORY", "TenantDirectory", "sqlite"],
  ]);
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

import * as releaseContract from "../staging-release-contract.js";

const STAGING_OAUTH_KV_ID = "4a2b689d12f34f3e8348720c0637589d";
const STAGING_OAUTH_KV_TITLE = "chat-gpt111-oauth-staging";

test("exposes a fail-closed OAuth KV namespace preflight contract", () => {
  assert.equal(
    typeof releaseContract.assertOAuthKvNamespaceProvisioned,
    "function",
    "the release contract must expose OAuth KV namespace preflight validation",
  );
  const inventory = [{ id: STAGING_OAUTH_KV_ID, title: STAGING_OAUTH_KV_TITLE }];
  assert.deepEqual(
    releaseContract.assertOAuthKvNamespaceProvisioned(
      inventory,
      STAGING_OAUTH_KV_ID,
      STAGING_OAUTH_KV_TITLE,
    ),
    { provisioned: true, namespaceId: STAGING_OAUTH_KV_ID, title: STAGING_OAUTH_KV_TITLE },
  );
  assert.throws(() => releaseContract.assertOAuthKvNamespaceProvisioned(
    [], STAGING_OAUTH_KV_ID, STAGING_OAUTH_KV_TITLE,
  ));
  assert.throws(() => releaseContract.assertOAuthKvNamespaceProvisioned(
    [{ id: STAGING_OAUTH_KV_ID, title: "wrong-namespace" }],
    STAGING_OAUTH_KV_ID,
    STAGING_OAUTH_KV_TITLE,
  ));
  assert.throws(() => releaseContract.assertOAuthKvNamespaceProvisioned(
    [
      { id: STAGING_OAUTH_KV_ID, title: STAGING_OAUTH_KV_TITLE },
      { id: STAGING_OAUTH_KV_ID, title: STAGING_OAUTH_KV_TITLE },
    ],
    STAGING_OAUTH_KV_ID,
    STAGING_OAUTH_KV_TITLE,
  ));
});

test("exposes a fail-closed post-deploy OAuth KV binding contract", () => {
  assert.equal(
    typeof releaseContract.assertOAuthKvBindingAttached,
    "function",
    "the release contract must expose OAuth KV post-deploy binding validation",
  );
  const binding = { type: "kv_namespace", name: "OAUTH_KV", namespace_id: STAGING_OAUTH_KV_ID };
  assert.deepEqual(
    releaseContract.assertOAuthKvBindingAttached([binding], STAGING_OAUTH_KV_ID),
    { attached: true, bindingName: "OAUTH_KV", namespaceId: STAGING_OAUTH_KV_ID },
  );
  for (const invalid of [
    [],
    [{ ...binding, namespace_id: "3cc3207de5754d7cb968be0df9604cac" }],
    [{ ...binding, type: "durable_object_namespace" }],
    [binding, { ...binding }],
  ]) {
    assert.throws(() => releaseContract.assertOAuthKvBindingAttached(invalid, STAGING_OAUTH_KV_ID));
  }
});
