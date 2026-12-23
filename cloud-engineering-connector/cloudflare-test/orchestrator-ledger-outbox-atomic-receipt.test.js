import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createOrchestratorOutboxPublisherAssertion, createOrchestratorOutboxReceiptAssertion,
  TEST_ORCHESTRATOR_PUBLIC_KEYS
} from "./orchestrator-ledger-test-helpers.js";

const NOW = Date.now();
const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-alpha";
const PROJECT_ID = "project-red";
const PUBLISHER_ID = "orchestrator-outbox-publisher";
const CONSUMER_ID = "orchestrator-outbox-consumer";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function assertionFor(subject, role, operation, now, scope = {}) {
  return createScheduledWorkerAssertion(KEY_SET, "test", {
    subject,
    role,
    operation,
    nowMs: now,
    ...scope,
  });
}

function receiptScope(event, leaseGeneration, envelopeSha256 = "c".repeat(64)) {
  return {
    eventId: event.eventId,
    eventType: event.eventType,
    idempotencyKey: event.idempotencyKey,
    taskId: event.taskId,
    tenantId: event.tenantId ?? TENANT_ID,
    projectId: event.projectId ?? PROJECT_ID,
    leaseGeneration,
    createdAt: event.createdAt,
    schemaVersion: 1,
    envelopeSha256,
  };
}

async function receiptAssertion(event, leaseGeneration, now, envelopeSha256 = "c".repeat(64)) {
  return createOrchestratorOutboxReceiptAssertion(
    KEY_SET,
    "test",
    { ...event, tenantId: event.tenantId ?? TENANT_ID, projectId: event.projectId ?? PROJECT_ID },
    leaseGeneration,
    now,
    envelopeSha256,
  );
}

function insertTaskAndOutbox(instance, { taskId, eventId, createdAt }) {
  const payload = { taskId, version: 1 };
  const payloadJson = JSON.stringify(payload);
  const idempotencyKey = "outbox-idem-" + eventId;
  const task = {
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: createdAt - 10,
    updatedAt: createdAt - 5,
  };
  const sql = instance.ctx.storage.sql;
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    taskId, "task-idem-" + taskId, "a".repeat(64), task.state, task.version,
    JSON.stringify(task), task.createdAt, task.updatedAt, TENANT_ID, PROJECT_ID,
  );
  sql.exec(
    "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
    eventId, idempotencyKey, taskId, "task.created", payloadJson,
    createdAt, createdAt, TENANT_ID, PROJECT_ID,
  );
  return {
    eventId,
    eventType: "task.created",
    idempotencyKey,
    taskId,
    payload,
    createdAt,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
  };
}

function storedOutbox(instance, eventId) {
  return instance.ctx.storage.sql.exec(
    "SELECT event_id, status, attempts, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id = ?",
    eventId,
  ).toArray()[0] ?? null;
}

function receiptCount(instance, eventId) {
  return instance.ctx.storage.sql.exec(
    "SELECT COUNT(*) AS count FROM orchestrator_outbox_receipts WHERE event_id = ?",
    eventId,
  ).one().count;
}

async function claimEvent(instance, event, now, leaseMs = 5_000) {
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  return instance.claimOutbox({
    workerId: PUBLISHER_ID,
    workerAssertion: await createOrchestratorOutboxPublisherAssertion(KEY_SET, "test", "claimOutbox", now),
    leaseMs,
    now,
  });
}

async function recordReceipt(instance, event, leaseGeneration, now, workerAssertion, envelopeSha256 = "c".repeat(64)) {
  return instance.recordOutboxReceipt({
    ...event,
    tenantId: event.tenantId ?? TENANT_ID,
    projectId: event.projectId ?? PROJECT_ID,
    schemaVersion: 1,
    envelopeSha256,
    consumerId: CONSUMER_ID,
    workerAssertion: workerAssertion ?? await createOrchestratorOutboxReceiptAssertion(KEY_SET, "test", { ...event, tenantId: event.tenantId ?? TENANT_ID, projectId: event.projectId ?? PROJECT_ID }, leaseGeneration, now, envelopeSha256),
    leaseGeneration,
    now,
  });
}

function providerSink({ idempotent }) {
  const accepted = new Set();
  let attempts = 0;
  let effects = 0;
  return {
    async deliver(event) {
      attempts += 1;
      if (!idempotent || !accepted.has(event.eventId)) {
        accepted.add(event.eventId);
        effects += 1;
      }
      return { status: 202, attempts, effects };
    },
    get attempts() { return attempts; },
    get effects() { return effects; },
  };
}

describe("OrchestratorLedger Outbox receipt-gated completion and ambiguous delivery", () => {
  it("rejects a legacy Publisher assertion before claiming or leasing an Outbox event", async () => {
    const ledger = ledgerFor("outbox-publisher-direct-write-denied");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const event = insertTaskAndOutbox(instance, {
        taskId: "outbox-publisher-denial-task",
        eventId: "outbox-publisher-denial-event",
        createdAt: NOW,
      });
      const legacyAssertion = await assertionFor(PUBLISHER_ID, "publisher", "claimOutbox", NOW);
      const result = await instance.claimOutbox({
        workerId: PUBLISHER_ID,
        workerAssertion: legacyAssertion,
        leaseMs: 5_000,
        now: NOW,
      });
      expect(result).toEqual({ claimed: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(storedOutbox(instance, event.eventId)).toMatchObject({
        status: "PENDING",
        attempts: 0,
        lease_worker_id: null,
        lease_generation: 0,
      });
    });
  });

  it("rejects a legacy Publisher assertion from failing an Outbox lease", async () => {
    const ledger = ledgerFor("outbox-publisher-fail-direct-write-denied");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const event = insertTaskAndOutbox(instance, {
        taskId: "outbox-fail-denial-task",
        eventId: "outbox-fail-denial-event",
        createdAt: NOW,
      });
      const claimed = await claimEvent(instance, event, NOW + 1);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      const legacyAssertion = await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", NOW + 2);
      const result = await instance.failOutbox({
        eventId: event.eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: legacyAssertion,
        leaseGeneration: 1,
        retryable: true,
        errorCode: "TRANSIENT_FAILURE",
        now: NOW + 2,
      });
      expect(result).toEqual({ failed: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(storedOutbox(instance, event.eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
    });
  });

  it("rejects a legacy Publisher assertion from completing an Outbox lease", async () => {
    const ledger = ledgerFor("outbox-publisher-complete-direct-write-denied");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const event = insertTaskAndOutbox(instance, {
        taskId: "outbox-complete-denial-task",
        eventId: "outbox-complete-denial-event",
        createdAt: NOW,
      });
      const claimed = await claimEvent(instance, event, NOW + 1);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      const legacyAssertion = await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", NOW + 2);
      const result = await instance.completeOutbox({
        eventId: event.eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: legacyAssertion,
        leaseGeneration: 1,
        now: NOW + 2,
      });
      expect(result).toEqual({ completed: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(storedOutbox(instance, event.eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(receiptCount(instance, event.eventId)).toBe(0);
    });
  });

  it("rejects a Receipt assertion presented for a different Outbox event", async () => {
    const ledger = ledgerFor("outbox-receipt-assertion-event-substitution");
    const createdAt = NOW + 350;

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const eventA = insertTaskAndOutbox(instance, {
        taskId: "receipt-assertion-task-a",
        eventId: "receipt-assertion-event-a",
        createdAt,
      });
      const eventB = insertTaskAndOutbox(instance, {
        taskId: "receipt-assertion-task-b",
        eventId: "receipt-assertion-event-b",
        createdAt: createdAt + 1,
      });

      const claimA = await claimEvent(instance, eventA, createdAt + 20);
      const claimB = await claimEvent(instance, eventB, createdAt + 21);
      expect(claimA).toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(claimB).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const assertionForA = await assertionFor(
        CONSUMER_ID,
        "consumer",
        "recordOutboxReceipt",
        createdAt + 22,
        receiptScope(eventA, claimA.leaseGeneration),
      );

      const substituted = await instance.recordOutboxReceipt({
        ...eventB,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        schemaVersion: 1,
        envelopeSha256: "c".repeat(64),
        consumerId: CONSUMER_ID,
        workerAssertion: assertionForA,
        leaseGeneration: claimB.leaseGeneration,
        now: createdAt + 23,
      });

      expect(substituted).toMatchObject({
        recorded: false,
        reason: "ORCHESTRATOR_REQUIRED",
      });
      expect(storedOutbox(instance, eventB.eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
      expect(receiptCount(instance, eventB.eventId)).toBe(0);
    });
  });

  it("rejects completion until a durable receipt exists", async () => {
    const ledger = ledgerFor("outbox-completion-requires-receipt");
    const taskId = "receipt-required-task";
    const eventId = "receipt-required-event";
    const createdAt = NOW;
    const claimNow = NOW + 20;

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, { eventId }, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const result = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await createOrchestratorOutboxPublisherAssertion(KEY_SET, "test", "completeOutbox", claimNow + 1),
        leaseGeneration: 1,
        now: claimNow + 1,
      });

      expect(result).toMatchObject({
        completed: false,
        reason: "OUTBOX_RECEIPT_REQUIRED",
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
      expect(receiptCount(instance, eventId)).toBe(0);
    });
  });

  it("rejects a generation-matching Receipt from an untrusted consumer", async () => {
    const ledger = ledgerFor("outbox-receipt-untrusted-consumer");
    const taskId = "untrusted-receipt-task";
    const eventId = "untrusted-receipt-event";
    const createdAt = NOW + 25;
    const claimNow = createdAt + 10;

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, { eventId }, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'COMPLETED', lease_worker_id = NULL, lease_until = 0 WHERE event_id = ? AND lease_generation = 1",
        eventId,
      );
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, 1, ?, ?)",
        eventId, "task.created", "c".repeat(64), "untrusted-consumer",
        claimNow + 1, TENANT_ID, PROJECT_ID,
      );

      const result = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await createOrchestratorOutboxPublisherAssertion(KEY_SET, "test", "completeOutbox", claimNow + 2),
        leaseGeneration: 1,
        now: claimNow + 2,
      });
      expect(result).toMatchObject({
        completed: false,
        reason: "OUTBOX_RECEIPT_UNTRUSTED",
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({ status: "COMPLETED", lease_generation: 1 });
    });
  });

  it("keeps legacy generation-zero receipts unverified and unable to complete an active Outbox event", async () => {
    const ledger = ledgerFor("outbox-legacy-receipt-remains-unverified");
    const taskId = "legacy-receipt-task";
    const eventId = "legacy-receipt-event";
    const createdAt = NOW + 50;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const event = insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, event, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, 0, ?, ?)",
        eventId, event.eventType, "c".repeat(64), CONSUMER_ID, receiptNow, TENANT_ID, PROJECT_ID,
      );

      const receiptReplay = await recordReceipt(
        instance,
        event,
        1,
        receiptNow,
        await receiptAssertion(event, 1, receiptNow),
      );
      expect(receiptReplay).toMatchObject({
        recorded: false,
        blocked: true,
        reason: "LEGACY_OUTBOX_RECEIPT_UNVERIFIED",
      });

      const completion = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await createOrchestratorOutboxPublisherAssertion(KEY_SET, "test", "completeOutbox", receiptNow + 1),
        leaseGeneration: 1,
        now: receiptNow + 1,
      });
      expect(completion).toMatchObject({
        completed: false,
        reason: "OUTBOX_RECEIPT_REQUIRED",
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
        lease_worker_id: PUBLISHER_ID,
      });
      expect(receiptCount(instance, eventId)).toBe(1);
    });
  });

  it("rolls back receipt, completion, and consumer assertion together when SQLite aborts", async () => {
    const ledger = ledgerFor("outbox-receipt-transaction-rollback");
    const taskId = "receipt-rollback-task";
    const eventId = "receipt-rollback-event";
    const createdAt = NOW + 100;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;
    const external = providerSink({ idempotent: true });
    let consumerAssertion;
    let event;

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      event = insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      consumerAssertion = await receiptAssertion(event, 1, receiptNow);
      const claimed = await claimEvent(instance, event, claimNow);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(await external.deliver(event)).toMatchObject({ status: 202, effects: 1 });

      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER fail_outbox_receipt_insert BEFORE INSERT ON orchestrator_outbox_receipts BEGIN SELECT RAISE(ABORT, 'forced_receipt_insert_failure'); END",
      );
      let insertError;
      try {
        await recordReceipt(instance, event, 1, receiptNow, consumerAssertion);
      } catch (error) {
        insertError = error;
      }
      expect(String(insertError)).toContain("forced_receipt_insert_failure");
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(() => instance.ctx.storage.sql.exec("DROP TRIGGER fail_outbox_receipt_insert")).not.toThrow();

      const duplicateDelivery = await external.deliver(event);
      expect(duplicateDelivery).toMatchObject({ status: 202, attempts: 2, effects: 1 });

      const settled = await recordReceipt(instance, event, 1, receiptNow + 1, consumerAssertion);
      expect(settled).toMatchObject({
        recorded: true,
        completed: true,
        eventId,
        leaseGeneration: 1,
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "COMPLETED",
        lease_worker_id: null,
        lease_generation: 1,
        lease_until: 0,
      });
      expect(receiptCount(instance, eventId)).toBe(1);
    });

    await evictDurableObject(ledger);
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const replay = await recordReceipt(
        instance,
        event,
        1,
        receiptNow + 2,
        await receiptAssertion(event, 1, receiptNow + 2),
      );
      expect(replay).toMatchObject({ recorded: false, replay: true, eventId });
      const conflict = await recordReceipt(
        instance,
        event,
        1,
        receiptNow + 3,
        await receiptAssertion(event, 1, receiptNow + 3, "d".repeat(64)),
        "d".repeat(64),
      );
      expect(conflict).toMatchObject({
        recorded: false,
        conflict: true,
        reason: "OUTBOX_EVENT_ID_CONFLICT",
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({ status: "COMPLETED" });
      expect(receiptCount(instance, eventId)).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT lease_generation FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one().lease_generation).toBe(1);
    });
  });

  it("fences stale receipts after reclaim and exposes destination idempotency requirements", async () => {
    for (const idempotent of [true, false]) {
      const suffix = idempotent ? "idempotent" : "non-idempotent";
      const ledger = ledgerFor("outbox-provider-reclaim-" + suffix);
      const taskId = "provider-task-" + suffix;
      const eventId = "provider-event-" + suffix;
      const createdAt = NOW + (idempotent ? 200 : 300);
      const firstClaimAt = createdAt + 10;
      const firstLeaseMs = 1_000;
      const external = providerSink({ idempotent });
      let event;

      await runInDurableObject(ledger, async instance => {
        instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
        event = insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
        const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
        expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });
        expect(await external.deliver(event)).toMatchObject({ status: 202, effects: 1 });
      });

      await evictDurableObject(ledger);
      const reclaimedAt = firstClaimAt + firstLeaseMs + 1;
      await runInDurableObject(ledger, async instance => {
        instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
        const expiredReceipt = await recordReceipt(
          instance,
          event,
          1,
          reclaimedAt,
          await receiptAssertion(event, 1, reclaimedAt),
        );
        expect(expiredReceipt).toMatchObject({
          recorded: false,
          blocked: true,
          reason: "OUTBOX_LEASE_FENCE_MISMATCH",
        });

        const claimedAt = reclaimedAt + 1;
        const reclaimed = await claimEvent(instance, event, claimedAt, 5_000);
        expect(reclaimed).toMatchObject({
          claimed: true,
          leaseGeneration: 2,
          reconciliationRequired: true,
        });

        const staleReceipt = await recordReceipt(
          instance,
          event,
          1,
          claimedAt + 1,
          await receiptAssertion(event, 1, claimedAt + 1),
        );
        expect(staleReceipt).toMatchObject({
          recorded: false,
          blocked: true,
          reason: "OUTBOX_LEASE_FENCE_MISMATCH",
        });
        expect(receiptCount(instance, eventId)).toBe(0);

        const redelivery = await external.deliver(event);
        expect(redelivery).toMatchObject({
          status: 202,
          attempts: 2,
          effects: idempotent ? 1 : 2,
        });

        const settled = await recordReceipt(instance, event, 2, claimedAt + 2);
        expect(settled).toMatchObject({
          recorded: true,
          completed: true,
          eventId,
          leaseGeneration: 2,
        });
        expect(storedOutbox(instance, eventId)).toMatchObject({
          status: "COMPLETED",
          lease_generation: 2,
        });
        expect(receiptCount(instance, eventId)).toBe(1);
      });
    }
  });
});
