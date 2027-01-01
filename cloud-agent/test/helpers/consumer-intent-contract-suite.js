import assert from "node:assert/strict";

export function registerConsumerIntentContractSuite({ test, createConsumer, createIntent }) {
  if (typeof test !== "function" || typeof createConsumer !== "function" || typeof createIntent !== "function") {
    throw new TypeError("Consumer intent contract suite requires test, createConsumer, and createIntent.");
  }

  test("Consumer prepare is idempotent for the same scoped immutable intent", async () => {
    const { consumer } = createConsumer();
    const first = await consumer.prepare(createIntent());
    const retry = await consumer.prepare(createIntent());
    assert.equal(first.status, "PREPARED");
    assert.equal(first.revision, 1);
    assert.equal(retry.idempotent_replay, true);
    assert.equal(retry.intent.immutable_digest, first.intent.immutable_digest);
    assert.deepEqual(await consumer.listNonTerminal(), [first.intent]);
  });

  test("Consumer rejects operation-id reuse with a changed immutable digest", async () => {
    const { consumer } = createConsumer();
    await consumer.prepare(createIntent());
    await assert.rejects(
      consumer.prepare(createIntent({ request_digest: "c".repeat(64) })),
      error => error.code === "CONSUMER_OPERATION_CONFLICT"
    );
    assert.equal((await consumer.listNonTerminal()).length, 1);
  });

  test("Consumer scopes operation identity by tenant and project", async () => {
    const { consumer } = createConsumer();
    const first = await consumer.prepare(createIntent());
    const otherTenant = await consumer.prepare(createIntent({ tenant_id: "tenant-b" }));
    const otherProject = await consumer.prepare(createIntent({ project_id: "project-b" }));
    assert.equal(first.status, "PREPARED");
    assert.notEqual(first.intent.immutable_digest, otherTenant.intent.immutable_digest);
    assert.notEqual(first.intent.immutable_digest, otherProject.intent.immutable_digest);
    assert.equal((await consumer.get({ tenant_id: "tenant-c", project_id: "project-a", operation_id: "operation-001" })), null);
  });

  test("Consumer rejects incomplete, secret-bearing, and malformed root or event identity fields", async () => {
    const { consumer } = createConsumer();
    const incomplete = createIntent();
    delete incomplete.bootstrap_root_digest;
    await assert.rejects(consumer.prepare(incomplete), /fields are incomplete/);
    await assert.rejects(consumer.prepare({ ...createIntent(), api_token: "must-not-persist" }), /unsupported data/);
    await assert.rejects(consumer.prepare(createIntent({ bootstrap_root_digest: "not-a-digest" })), /SHA-256/);
    await assert.rejects(consumer.prepare(createIntent({ expected_witness_event_hash: "f".repeat(64) })), /genesis hash/);
    assert.deepEqual(await consumer.listNonTerminal(), []);
    await assert.rejects(consumer.advance({ ...scope, expected_revision: 5, expected_status: "FINALIZED", next_status: "QUARANTINED", evidence: { reason_code: "LATE_FORK" } }), error => error.code === "CONSUMER_INVALID_TRANSITION");
  });

  test("Consumer lifecycle requires evidence at every transition and uses monotonic CAS revisions", async () => {
    const { consumer } = createConsumer();
    await consumer.prepare(createIntent());
    const scope = { tenant_id: "tenant-a", project_id: "project-a", operation_id: "operation-001" };
    await assert.rejects(consumer.advance({ ...scope, expected_revision: 1, expected_status: "PREPARED", next_status: "WITNESS_CONFIRMED", evidence: {} }), /requires witness_receipt_digest/);
    const witness = await consumer.advance({ ...scope, expected_revision: 1, expected_status: "PREPARED", next_status: "WITNESS_CONFIRMED", evidence: { witness_receipt_digest: "1".repeat(64) } });
    assert.equal(witness.revision, 2);
    await assert.rejects(consumer.advance({ ...scope, expected_revision: 1, expected_status: "PREPARED", next_status: "WITNESS_CONFIRMED", evidence: { witness_receipt_digest: "1".repeat(64) } }), error => error.code === "CONSUMER_STALE_REVISION");
    await assert.rejects(consumer.advance({ ...scope, expected_revision: 2, expected_status: "WITNESS_CONFIRMED", next_status: "FINALIZED", evidence: { finalization_digest: "4".repeat(64) } }), error => error.code === "CONSUMER_INVALID_TRANSITION");
  });

  test("Consumer cannot finalize before exact Witness, Anchor, and third-domain evidence", async () => {
    const { consumer } = createConsumer();
    await consumer.prepare(createIntent());
    const scope = { tenant_id: "tenant-a", project_id: "project-a", operation_id: "operation-001" };
    const witness = await consumer.advance({ ...scope, expected_revision: 1, expected_status: "PREPARED", next_status: "WITNESS_CONFIRMED", evidence: { witness_receipt_digest: "1".repeat(64) } });
    const anchor = await consumer.advance({ ...scope, expected_revision: witness.revision, expected_status: witness.status, next_status: "ANCHOR_CONFIRMED", evidence: { anchor_receipt_digest: "2".repeat(64) } });
    const reconciled = await consumer.advance({ ...scope, expected_revision: anchor.revision, expected_status: anchor.status, next_status: "RECONCILED", evidence: { third_domain_observation_digest: "3".repeat(64) } });
    const finalized = await consumer.advance({ ...scope, expected_revision: reconciled.revision, expected_status: reconciled.status, next_status: "FINALIZED", evidence: { finalization_digest: "4".repeat(64) } });
    assert.equal(finalized.status, "FINALIZED");
    assert.equal(finalized.revision, 5);
    assert.deepEqual(finalized.intent.evidence, {
      witness_receipt_digest: "1".repeat(64),
      anchor_receipt_digest: "2".repeat(64),
      third_domain_observation_digest: "3".repeat(64),
      finalization_digest: "4".repeat(64)
    });
    assert.deepEqual(await consumer.listNonTerminal(), []);
    await assert.rejects(consumer.advance({ tenant_id: "tenant-a", project_id: "project-a", operation_id: "operation-001", expected_revision: 5, expected_status: "FINALIZED", next_status: "QUARANTINED", evidence: { reason_code: "LATE_FORK" } }), error => error.code === "CONSUMER_INVALID_TRANSITION");
  });

  test("Consumer quarantine is terminal and remains visible only within its scope", async () => {
    const { consumer } = createConsumer();
    await consumer.prepare(createIntent());
    const scope = { tenant_id: "tenant-a", project_id: "project-a", operation_id: "operation-001" };
    const quarantined = await consumer.advance({ ...scope, expected_revision: 1, expected_status: "PREPARED", next_status: "QUARANTINED", evidence: { reason_code: "WITNESS_FORK" } });
    assert.equal(quarantined.status, "QUARANTINED");
    assert.equal(quarantined.intent.quarantine_reason, "WITNESS_FORK");
    await assert.rejects(consumer.advance({ ...scope, expected_revision: 2, expected_status: "QUARANTINED", next_status: "WITNESS_CONFIRMED", evidence: { witness_receipt_digest: "1".repeat(64) } }), error => error.code === "CONSUMER_INVALID_TRANSITION");
    assert.deepEqual(await consumer.listNonTerminal(), []);
    assert.equal(await consumer.get({ tenant_id: "tenant-b", project_id: "project-a", operation_id: "operation-001" }), null);
  });

  test("Consumer recovery listing is bounded, deterministic, and excludes terminal intents", async () => {
    const { consumer } = createConsumer();
    await consumer.prepare(createIntent({ operation_id: "operation-z", tenant_id: "tenant-b" }));
    await consumer.prepare(createIntent({ operation_id: "operation-a", tenant_id: "tenant-a" }));
    await consumer.prepare(createIntent({ operation_id: "operation-b", tenant_id: "tenant-a" }));
    await consumer.advance({ tenant_id: "tenant-a", project_id: "project-a", operation_id: "operation-a", expected_revision: 1, expected_status: "PREPARED", next_status: "QUARANTINED", evidence: { reason_code: "TEST" } });
    const page = await consumer.listNonTerminal({ limit: 1 });
    assert.equal(page.length, 1);
    assert.equal(page[0].operation_id, "operation-b");
    await assert.rejects(consumer.listNonTerminal({ limit: 101 }), /between 1 and 100/);
  });
}
