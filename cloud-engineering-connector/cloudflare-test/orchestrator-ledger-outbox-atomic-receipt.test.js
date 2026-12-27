import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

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

function assertionJti(assertion) {
  const payload = assertion.split(".")[2];
  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)).jti;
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
  return assertionFor(CONSUMER_ID, "consumer", "recordOutboxReceipt", now,
    receiptScope(event, leaseGeneration, envelopeSha256));
}

async function insertTaskAndOutbox(instance, { taskId, eventId, createdAt }) {
  const payload = { taskId, version: 1 };
  const idempotencyKey = "outbox-idem-" + eventId;
  const task = {
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: createdAt - 10,
    updatedAt: createdAt - 5,
    executorId: "worker-outbox-test",
    agentRound: 0,
  };
  const admitted = await createTaskWithAdmission(instance, {
    task,
    idempotencyKey: "task-idem-" + taskId,
    inputHash: "a".repeat(64),
    now: Date.now(),
    workerKeySet: KEY_SET,
  });
  expect(admitted.created).toBe(true);
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
  const sql = instance.ctx.storage.sql;
  // This suite targets task.created receipt behavior; keep the atomic
  // task.admitted event out of this fixture's publisher candidate set.
  sql.exec(
    "UPDATE orchestrator_outbox_events SET retry_state = 'DEAD_LETTER', last_error_code = 'TEST_FIXTURE_ISOLATION', dead_lettered_at = ?, updated_at = ? WHERE task_id = ? AND event_type = 'task.admitted'",
    createdAt, createdAt, taskId,
  );
  sql.exec(
    "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
    eventId, idempotencyKey, taskId, "task.created", JSON.stringify(payload),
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
    "SELECT event_id, status, attempts, lease_worker_id, lease_generation, lease_until, retry_state, next_attempt_at, last_error_code, dead_lettered_at FROM orchestrator_outbox_events WHERE event_id = ?",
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
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
  return instance.claimOutbox({
    workerId: PUBLISHER_ID,
    workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "claimOutbox", now),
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
    workerAssertion: workerAssertion ?? await receiptAssertion(event, leaseGeneration, now, envelopeSha256),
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
  it("rejects a Receipt assertion presented for a different Outbox event", async () => {
    const ledger = ledgerFor("outbox-receipt-assertion-event-substitution");
    const createdAt = NOW + 350;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const eventA = await insertTaskAndOutbox(instance, {
        taskId: "receipt-assertion-task-a",
        eventId: "receipt-assertion-event-a",
        createdAt,
      });
      const eventB = await insertTaskAndOutbox(instance, {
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
        reason: "AUTHENTICATED_WORKER_REQUIRED",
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
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, { eventId }, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const result = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", claimNow + 1),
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
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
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
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", claimNow + 2),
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
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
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
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", receiptNow + 1),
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
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      consumerAssertion = await receiptAssertion(event, 1, receiptNow);
      const claimed = await claimEvent(instance, event, claimNow);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(await external.deliver(event)).toMatchObject({ status: 202, effects: 1 });

      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER fail_outbox_completion BEFORE UPDATE OF status ON orchestrator_outbox_events WHEN NEW.status = 'COMPLETED' BEGIN SELECT RAISE(ABORT, 'forced_outbox_completion_failure'); END",
      );
      let insertError;
      try {
        await recordReceipt(instance, event, 1, receiptNow, consumerAssertion);
      } catch (error) {
        insertError = error;
      }
      expect(String(insertError)).toContain("forced_outbox_completion_failure");
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'recordOutboxReceipt'",
        CONSUMER_ID,
      ).one().count).toBe(0);
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        lease_generation: 1,
      });
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(() => instance.ctx.storage.sql.exec("DROP TRIGGER fail_outbox_completion")).not.toThrow();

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
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'recordOutboxReceipt'",
        CONSUMER_ID,
      ).one().count).toBe(1);
    });

    await evictDurableObject(ledger);
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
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
        instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
        event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
        const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
        expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });
        expect(await external.deliver(event)).toMatchObject({ status: 202, effects: 1 });
      });

      await evictDurableObject(ledger);
      const reclaimedAt = firstClaimAt + firstLeaseMs + 1;
      await runInDurableObject(ledger, async instance => {
        instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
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

  it("rejects Outbox Receipt replay when persisted tenant/project attribution was substituted", async () => {
    const ledger = ledgerFor("outbox-receipt-replay-scope-substitution");
    const taskId = "receipt-scope-substitution-task";
    const eventId = "receipt-scope-substitution-event";
    const createdAt = NOW + 400;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;
    const event = await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const source = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const claimed = await claimEvent(instance, source, claimNow);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      const settled = await recordReceipt(instance, source, 1, receiptNow);
      expect(settled).toMatchObject({ recorded: true, completed: true, eventId });
      // Simulate out-of-band on-disk corruption: deliberately remove only the
      // UPDATE guard, substitute the persisted attribution, then restore the
      // guard before exercising the public replay path. The separate schema
      // test proves the guard itself rejects ordinary UPDATE statements.
      instance.ctx.storage.sql.exec(
        "DROP TRIGGER orchestrator_outbox_receipts_no_update",
      );
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_outbox_receipts SET tenant_id = ?, project_id = ? WHERE event_id = ?",
        "tenant-beta", "project-blue", eventId,
      );
      expect(instance.ctx.storage.sql.exec(
        "SELECT tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one()).toMatchObject({ tenant_id: "tenant-beta", project_id: "project-blue" });
      instance.ctx.storage.sql.exec(`
        CREATE TRIGGER orchestrator_outbox_receipts_no_update
        BEFORE UPDATE ON orchestrator_outbox_receipts
        BEGIN SELECT RAISE(ABORT, 'OUTBOX_RECEIPT_IMMUTABLE'); END
      `);
      return source;
    });

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const replay = await recordReceipt(
        instance,
        event,
        1,
        receiptNow + 1,
        await receiptAssertion(event, 1, receiptNow + 1),
      );
      expect(replay).toMatchObject({
        recorded: false,
        conflict: true,
        reason: "OUTBOX_EVENT_ID_CONFLICT",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one()).toMatchObject({ tenant_id: "tenant-beta", project_id: "project-blue" });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "COMPLETED",
        lease_generation: 1,
      });
      expect(receiptCount(instance, eventId)).toBe(1);
    });
  });

  it("prevents Outbox Receipt deletion and replacement at the SQLite boundary", async () => {
    const ledger = ledgerFor("outbox-receipt-immutable-delete-replace");
    const taskId = "receipt-immutable-task";
    const eventId = "receipt-immutable-event";
    const createdAt = NOW + 450;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, event, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(await recordReceipt(instance, event, 1, receiptNow))
        .toMatchObject({ recorded: true, completed: true, eventId });

      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      )).toThrow(/OUTBOX_RECEIPT_IMMUTABLE/);
      expect(() => instance.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, 1, ?, ?)",
        eventId, "task.created", "d".repeat(64), CONSUMER_ID,
        receiptNow + 1, TENANT_ID, PROJECT_ID,
      )).toThrow(/OUTBOX_RECEIPT_IMMUTABLE/);

      expect(receiptCount(instance, eventId)).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT envelope_sha256, tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one()).toMatchObject({
        envelope_sha256: "c".repeat(64),
        tenant_id: TENANT_ID,
        project_id: PROJECT_ID,
      });
    });
  });


  it("upgrades schema v34 to v35 without rewriting historical Outbox Receipts", async () => {
    const ledger = ledgerFor("outbox-receipt-v34-to-v35-preserves-history");
    const eventId = "historical-v34-outbox-receipt";
    const historical = {
      event_id: eventId,
      event_type: "task.created",
      schema_version: 1,
      envelope_sha256: "e".repeat(64),
      consumer_id: CONSUMER_ID,
      received_at: NOW + 500,
      lease_generation: 0,
      tenant_id: "tenant-legacy-history",
      project_id: "project-legacy-history",
    };

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      // Reconstruct the v34 boundary: remove only the v35 guards and marker.
      for (const trigger of [
        "orchestrator_outbox_receipts_no_update",
        "orchestrator_outbox_receipts_no_delete",
        "orchestrator_outbox_receipts_no_replace",
      ]) {
        sql.exec("DROP TRIGGER " + trigger);
      }
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 35");
      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        historical.event_id,
        historical.event_type,
        historical.schema_version,
        historical.envelope_sha256,
        historical.consumer_id,
        historical.received_at,
        historical.lease_generation,
        historical.tenant_id,
        historical.project_id,
      );

      expect(sql.exec(
        "SELECT event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one()).toEqual(historical);

      instance.ensureSchema();

      expect(sql.exec(
        "SELECT event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).one()).toEqual(historical);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).one()).toMatchObject({ version: 35 });
      expect(instance.ping()).toMatchObject({
        ok: true,
        schemaVersion: 35,
        storage: {
          outboxReceiptIntegrity: true,
          outboxReceiptTriggers: true,
        },
      });
    });
  });


  it("allows only one concurrent Outbox Receipt settlement for a single consumer JTI", async () => {
    const ledger = ledgerFor("outbox-receipt-concurrent-consumer-jti");
    const taskId = "receipt-concurrent-jti-task";
    const eventId = "receipt-concurrent-jti-event";
    const createdAt = NOW + 600;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, event, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const sharedAssertion = await receiptAssertion(event, 1, receiptNow);
      const results = await Promise.all([
        recordReceipt(instance, event, 1, receiptNow, sharedAssertion),
        recordReceipt(instance, event, 1, receiptNow, sharedAssertion),
      ]);

      expect(results.filter(result => result.recorded === true)).toHaveLength(1);
      expect(results.filter(result =>
        result.recorded === false && result.reason === "AUTHENTICATED_WORKER_REQUIRED",
      )).toHaveLength(1);
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "COMPLETED",
        lease_worker_id: null,
        lease_generation: 1,
        lease_until: 0,
      });
      expect(receiptCount(instance, eventId)).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'recordOutboxReceipt'",
        CONSUMER_ID,
      ).one().count).toBe(1);
    });
  });


  it("keeps Task Admission immutable across an active Outbox lease", async () => {
    const ledger = ledgerFor("outbox-receipt-admission-immutable-during-lease");
    const taskId = "receipt-admission-immutable-task";
    const eventId = "receipt-admission-immutable-event";
    const createdAt = NOW + 700;
    const claimNow = createdAt + 10;
    const receiptNow = claimNow + 1;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      expect(await claimEvent(instance, event, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const sql = instance.ctx.storage.sql;
      // A claim is only possible through the Admission INNER JOIN in claimOutbox.
      // The persisted Admission row is also protected by an immutable no-delete trigger.
      expect(() => sql.exec(
        "DELETE FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        taskId,
      )).toThrow(/TASK_ADMISSION_RECEIPT_IMMUTABLE/);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one().count).toBe(1);

      const assertion = await receiptAssertion(event, 1, receiptNow);
      const accepted = await recordReceipt(instance, event, 1, receiptNow, assertion);
      expect(accepted).toMatchObject({
        recorded: true,
        completed: true,
        eventId,
        leaseGeneration: 1,
      });
      expect(receiptCount(instance, eventId)).toBe(1);
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "COMPLETED",
        lease_worker_id: null,
        lease_generation: 1,
        lease_until: 0,
      });
    });
  });

  it("rolls back publisher JTI consumption when the Outbox claim transition fails", async () => {
    const ledger = ledgerFor("outbox-claim-transition-rollback");
    const taskId = "claim-rollback-task";
    const eventId = "claim-rollback-event";
    const createdAt = NOW + 800;
    const claimNow = createdAt + 10;
    let publisherAssertion;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      publisherAssertion = await assertionFor(
        PUBLISHER_ID, "publisher", "claimOutbox", claimNow,
      );

      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER fail_outbox_claim BEFORE UPDATE OF status ON orchestrator_outbox_events WHEN NEW.status = 'IN_PROGRESS' BEGIN SELECT RAISE(ABORT, 'forced_outbox_claim_failure'); END",
      );
      let claimError;
      try {
        await instance.claimOutbox({
          workerId: PUBLISHER_ID,
          workerAssertion: publisherAssertion,
          leaseMs: 5_000,
          now: claimNow,
        });
      } catch (error) {
        claimError = error;
      }
      expect(String(claimError)).toContain("forced_outbox_claim_failure");
      expect(storedOutbox(instance, event.eventId)).toMatchObject({
        status: "PENDING",
        attempts: 0,
        lease_worker_id: null,
        lease_generation: 0,
        lease_until: 0,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'claimOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(0);
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "PENDING",
        attempts: 0,
        lease_generation: 0,
      });
      expect(() => instance.ctx.storage.sql.exec("DROP TRIGGER fail_outbox_claim")).not.toThrow();

      const claimed = await instance.claimOutbox({
        workerId: PUBLISHER_ID,
        workerAssertion: publisherAssertion,
        leaseMs: 5_000,
        now: claimNow,
      });
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'claimOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(1);
    });
  });

  it("rolls back failOutbox publisher JTI consumption when the Outbox failure transition aborts", async () => {
    const ledger = ledgerFor("outbox-failure-transition-rollback");
    const taskId = "failure-rollback-task";
    const eventId = "failure-rollback-event";
    const createdAt = NOW + 900;
    const claimNow = createdAt + 10;
    const failNow = claimNow + 1;
    let publisherAssertion;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const claimed = await claimEvent(instance, event, claimNow);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      publisherAssertion = await assertionFor(
        PUBLISHER_ID, "publisher", "failOutbox", failNow,
      );

      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER fail_outbox_failure BEFORE UPDATE OF status ON orchestrator_outbox_events WHEN OLD.event_id = '" + eventId + "' AND OLD.status = 'IN_PROGRESS' AND NEW.status = 'PENDING' BEGIN SELECT RAISE(ABORT, 'forced_outbox_failure_transition'); END",
      );
      let failureError;
      try {
        await instance.failOutbox({
          eventId,
          workerId: PUBLISHER_ID,
          workerAssertion: publisherAssertion,
          leaseGeneration: 1,
          retryable: true,
          errorCode: "TEST_PROVIDER_FAILURE",
          now: failNow,
        });
      } catch (error) {
        failureError = error;
      }
      expect(String(failureError)).toContain("forced_outbox_failure_transition");
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'failOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(0);
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(() => instance.ctx.storage.sql.exec("DROP TRIGGER fail_outbox_failure")).not.toThrow();

      const failed = await instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: publisherAssertion,
        leaseGeneration: 1,
        retryable: true,
        errorCode: "TEST_PROVIDER_FAILURE",
        now: failNow,
      });
      expect(failed).toMatchObject({
        failed: true,
        retryScheduled: true,
        deadLettered: false,
        event: {
          eventId,
          status: "PENDING",
          attempts: 1,
          retryState: "RETRY_WAIT",
          leaseWorkerId: null,
          leaseGeneration: 1,
          leaseUntil: 0,
          lastErrorCode: "TEST_PROVIDER_FAILURE",
        },
      });
      expect(failed.nextAttemptAt).toBeGreaterThan(failNow);
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "PENDING",
        attempts: 1,
        lease_worker_id: null,
        lease_generation: 1,
        lease_until: 0,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT retry_state, next_attempt_at, last_error_code FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).one()).toMatchObject({
        retry_state: "RETRY_WAIT",
        last_error_code: "TEST_PROVIDER_FAILURE",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'failOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(1);
    });
  });


  it("rolls back failOutbox dead-letter transition and publisher JTI consumption atomically", async () => {
    const ledger = ledgerFor("outbox-dead-letter-transition-rollback");
    const taskId = "dead-letter-rollback-task";
    const eventId = "dead-letter-rollback-event";
    const createdAt = NOW + 1200;
    const claimNow = createdAt + 10;
    const failNow = claimNow + 1;
    let publisherAssertion;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const claimed = await claimEvent(instance, event, claimNow);
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      publisherAssertion = await assertionFor(
        PUBLISHER_ID, "publisher", "failOutbox", failNow,
      );

      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER fail_dead_letter_transition BEFORE UPDATE OF retry_state ON orchestrator_outbox_events WHEN OLD.event_id = '" + eventId + "' AND NEW.retry_state = 'DEAD_LETTER' BEGIN SELECT RAISE(ABORT, 'forced_dead_letter_transition'); END",
      );
      let failureError;
      try {
        await instance.failOutbox({
          eventId,
          workerId: PUBLISHER_ID,
          workerAssertion: publisherAssertion,
          leaseGeneration: 1,
          retryable: false,
          errorCode: "TEST_PERMANENT_FAILURE",
          now: failNow,
        });
      } catch (error) {
        failureError = error;
      }
      expect(String(failureError)).toContain("forced_dead_letter_transition");
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'failOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(0);
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 1,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 1,
      });
      expect(() => instance.ctx.storage.sql.exec("DROP TRIGGER fail_dead_letter_transition")).not.toThrow();

      const failed = await instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: publisherAssertion,
        leaseGeneration: 1,
        retryable: false,
        errorCode: "TEST_PERMANENT_FAILURE",
        now: failNow,
      });
      expect(failed).toMatchObject({
        failed: true,
        retryScheduled: false,
        deadLettered: true,
        nextAttemptAt: null,
        event: {
          eventId,
          status: "PENDING",
          attempts: 1,
          retryState: "DEAD_LETTER",
          leaseWorkerId: null,
          leaseGeneration: 1,
          leaseUntil: 0,
          lastErrorCode: "TEST_PERMANENT_FAILURE",
        },
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "PENDING",
        attempts: 1,
        lease_worker_id: null,
        lease_generation: 1,
        lease_until: 0,
        retry_state: "DEAD_LETTER",
        last_error_code: "TEST_PERMANENT_FAILURE",
      });
      expect(storedOutbox(instance, eventId).dead_lettered_at).toBe(failNow);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'failOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(1);
    });
  });


  it("rejects expired and stale Outbox publishers across lease reclaim without consuming their JTIs", async () => {
    const ledger = ledgerFor("outbox-stale-publisher-fence");
    const taskId = "stale-publisher-task";
    const eventId = "stale-publisher-event";
    const createdAt = NOW + 1300;
    const firstClaimAt = createdAt + 10;
    const firstLeaseMs = 1_000;
    const expiredAt = firstClaimAt + firstLeaseMs;
    const reclaimedAt = expiredAt + 2;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const expiredFailure = await instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", expiredAt),
        leaseGeneration: 1,
        retryable: true,
        errorCode: "EXPIRED_WORKER_FAILURE",
        now: expiredAt,
      });
      expect(expiredFailure).toMatchObject({
        failed: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      const expiredCompletion = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", expiredAt + 1),
        leaseGeneration: 1,
        now: expiredAt + 1,
      });
      expect(expiredCompletion).toMatchObject({
        completed: false,
        reason: "LEASE_FENCE_MISMATCH",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation IN ('failOutbox','completeOutbox')",
        PUBLISHER_ID,
      ).one().count).toBe(0);
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = {
        eventId,
        eventType: "task.created",
        idempotencyKey: "outbox-idem-" + eventId,
        taskId,
        payload: { taskId, version: 1 },
        createdAt,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      };
      const reclaimed = await claimEvent(instance, event, reclaimedAt, 5_000);
      expect(reclaimed).toMatchObject({
        claimed: true,
        leaseGeneration: 2,
        reconciliationRequired: true,
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 2,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 2,
      });

      const staleFailure = await instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", reclaimedAt + 1),
        leaseGeneration: 1,
        retryable: true,
        errorCode: "STALE_WORKER_FAILURE",
        now: reclaimedAt + 1,
      });
      expect(staleFailure).toMatchObject({
        failed: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      const staleCompletion = await instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", reclaimedAt + 2),
        leaseGeneration: 1,
        now: reclaimedAt + 2,
      });
      expect(staleCompletion).toMatchObject({
        completed: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 2,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 2,
      });
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation IN ('failOutbox','completeOutbox')",
        PUBLISHER_ID,
      ).one().count).toBe(0);

      const currentFailure = await instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", reclaimedAt + 3),
        leaseGeneration: 2,
        retryable: true,
        errorCode: "CURRENT_WORKER_FAILURE",
        now: reclaimedAt + 3,
      });
      expect(currentFailure).toMatchObject({
        failed: true,
        retryScheduled: true,
        deadLettered: false,
        event: {
          status: "PENDING",
          attempts: 2,
          retryState: "RETRY_WAIT",
          leaseWorkerId: null,
          leaseGeneration: 2,
        },
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'failOutbox'",
        PUBLISHER_ID,
      ).one().count).toBe(1);
    });
  });


  it("serializes concurrent expired-lease reclaimers to one generation winner", async () => {
    const ledger = ledgerFor("outbox-concurrent-expired-lease-reclaim");
    const taskId = "concurrent-reclaim-task";
    const eventId = "concurrent-reclaim-event";
    const createdAt = NOW + 1400;
    const firstClaimAt = createdAt + 10;
    const firstLeaseMs = 1_000;
    const reclaimedAt = firstClaimAt + firstLeaseMs + 1;
    // The signing policy deliberately permits only the fixed publisher
    // principal. Exercise two independently minted JTIs for that principal;
    // do not broaden the signer allowlist merely to create test identities.
    const contenders = [
      { workerId: PUBLISHER_ID },
      { workerId: PUBLISHER_ID },
    ];

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const assertions = await Promise.all(contenders.map(({ workerId }) =>
        assertionFor(workerId, "publisher", "claimOutbox", reclaimedAt),
      ));
      const assertionJtis = assertions.map(assertionJti);
      expect(new Set(assertionJtis).size).toBe(2);
      const outcomes = await Promise.all(contenders.map(({ workerId }, index) =>
        instance.claimOutbox({
          workerId,
          workerAssertion: assertions[index],
          leaseMs: 5_000,
          now: reclaimedAt,
        }),
      ));

      const winners = outcomes.filter(result => result.claimed === true);
      const losers = outcomes.filter(result => result.claimed !== true);
      expect(winners).toHaveLength(1);
      expect(winners[0]).toMatchObject({
        claimed: true,
        leaseGeneration: 2,
        reconciliationRequired: true,
      });
      expect(losers).toHaveLength(1);
      expect(losers[0]).toMatchObject({
        claimed: false,
        reason: "NO_OUTBOX_AVAILABLE",
      });

      const stored = storedOutbox(instance, eventId);
      expect(stored).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 2,
        lease_generation: 2,
        lease_worker_id: winners[0].workerId,
        lease_until: reclaimedAt + 5_000,
      });
      const consumedReclaimJtis = instance.ctx.storage.sql.exec(
        "SELECT jti FROM orchestrator_consumed_assertions WHERE operation = 'claimOutbox' AND subject = ?",
        PUBLISHER_ID,
      ).toArray().map(row => row.jti);
      expect(consumedReclaimJtis).toHaveLength(2); // Initial generation-1 claim plus one winning reclaim assertion.
      const winnerIndex = outcomes.findIndex(result => result.claimed === true);
      const loserIndex = outcomes.findIndex(result => result.claimed !== true);
      expect(consumedReclaimJtis).toContain(assertionJtis[winnerIndex]);
      expect(consumedReclaimJtis).not.toContain(assertionJtis[loserIndex]);
    });
  });

});


  it("does not consume an expired generation-1 consumer JTI when receipt settlement is fenced after generation-2 reclaim", async () => {
    const ledger = ledgerFor("outbox-expired-receipt-generation-fence");
    const taskId = "expired-receipt-fence-task";
    const eventId = "expired-receipt-fence-event";
    const createdAt = NOW + 1500;
    const firstClaimAt = createdAt + 10;
    const firstLeaseMs = 1_000;
    const expiredAt = firstClaimAt + firstLeaseMs;
    const reclaimedAt = expiredAt + 2;

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
      const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const reclaimed = await claimEvent(instance, event, reclaimedAt, 5_000);
      expect(reclaimed).toMatchObject({
        claimed: true,
        leaseGeneration: 2,
        reconciliationRequired: true,
      });

      const staleReceiptAssertion = await receiptAssertion(event, 1, reclaimedAt + 1);
      const staleJti = assertionJti(staleReceiptAssertion);
      const result = await recordReceipt(
        instance, event, 1, reclaimedAt + 1, staleReceiptAssertion,
      );

      expect(result).toMatchObject({
        recorded: false,
        blocked: true,
        reason: "OUTBOX_LEASE_FENCE_MISMATCH",
      });
      expect(storedOutbox(instance, eventId)).toMatchObject({
        status: "IN_PROGRESS",
        attempts: 2,
        lease_worker_id: PUBLISHER_ID,
        lease_generation: 2,
        lease_until: reclaimedAt + 5_000,
      });
      expect(receiptCount(instance, eventId)).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'recordOutboxReceipt'",
        staleJti,
      ).one().count).toBe(0);
    });
  });

it("serializes an expired generation-1 Receipt racing generation-2 reclaim without consuming the stale JTI", async () => {
  const ledger = ledgerFor("outbox-receipt-vs-reclaim-race");
  const taskId = "receipt-reclaim-race-task";
  const eventId = "receipt-reclaim-race-event";
  const createdAt = NOW + 1600;
  const firstClaimAt = createdAt + 10;
  const firstLeaseMs = 1_000;
  const raceAt = firstClaimAt + firstLeaseMs + 1;

  await runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
    const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
    const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
    expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

    const staleAssertion = await receiptAssertion(event, 1, raceAt);
    const staleJti = assertionJti(staleAssertion);
    const [reclaimed, staleReceipt] = await Promise.all([
      claimEvent(instance, event, raceAt, 5_000),
      recordReceipt(instance, event, 1, raceAt, staleAssertion),
    ]);

    expect(reclaimed).toMatchObject({
      claimed: true,
      leaseGeneration: 2,
      reconciliationRequired: true,
    });
    expect(staleReceipt).toMatchObject({
      recorded: false,
      blocked: true,
      reason: "OUTBOX_LEASE_FENCE_MISMATCH",
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "IN_PROGRESS",
      attempts: 2,
      lease_worker_id: PUBLISHER_ID,
      lease_generation: 2,
      lease_until: raceAt + 5_000,
    });
    expect(receiptCount(instance, eventId)).toBe(0);
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'recordOutboxReceipt'",
      staleJti,
    ).one().count).toBe(0);
  });
});

it("serializes an expired generation-1 failOutbox racing generation-2 reclaim without consuming the stale publisher JTI", async () => {
  const ledger = ledgerFor("outbox-fail-vs-reclaim-race");
  const taskId = "fail-reclaim-race-task";
  const eventId = "fail-reclaim-race-event";
  const createdAt = NOW + 1700;
  const firstClaimAt = createdAt + 10;
  const firstLeaseMs = 1_000;
  const raceAt = firstClaimAt + firstLeaseMs + 1;

  await runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
    const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
    const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
    expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

    const staleAssertion = await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", raceAt);
    const staleJti = assertionJti(staleAssertion);
    const [reclaimed, staleFailure] = await Promise.all([
      claimEvent(instance, event, raceAt, 5_000),
      instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: staleAssertion,
        leaseGeneration: 1,
        retryable: true,
        errorCode: "STALE_GENERATION_FAILURE",
        now: raceAt,
      }),
    ]);

    expect(reclaimed).toMatchObject({
      claimed: true,
      leaseGeneration: 2,
      reconciliationRequired: true,
    });
    expect(staleFailure).toMatchObject({
      failed: false,
      reason: "LEASE_FENCE_MISMATCH",
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "IN_PROGRESS",
      attempts: 2,
      lease_worker_id: PUBLISHER_ID,
      lease_generation: 2,
      lease_until: raceAt + 5_000,
    });
    expect(receiptCount(instance, eventId)).toBe(0);
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'failOutbox'",
      staleJti,
    ).one().count).toBe(0);

    const currentFailure = await instance.failOutbox({
      eventId,
      workerId: PUBLISHER_ID,
      workerAssertion: await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", raceAt + 1),
      leaseGeneration: 2,
      retryable: true,
      errorCode: "CURRENT_GENERATION_FAILURE",
      now: raceAt + 1,
    });
    expect(currentFailure).toMatchObject({
      failed: true,
      retryScheduled: true,
      deadLettered: false,
      event: {
        status: "PENDING",
        attempts: 2,
        retryState: "RETRY_WAIT",
        leaseWorkerId: null,
        leaseGeneration: 2,
      },
    });
  });
});


it("serializes an expired generation-1 completeOutbox racing generation-2 reclaim without consuming the stale publisher JTI", async () => {
  const ledger = ledgerFor("outbox-complete-vs-reclaim-race");
  const taskId = "complete-reclaim-race-task";
  const eventId = "complete-reclaim-race-event";
  const createdAt = NOW + 1800;
  const firstClaimAt = createdAt + 10;
  const firstLeaseMs = 1_000;
  const raceAt = firstClaimAt + firstLeaseMs + 1;

  await runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
    const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
    const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
    expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

    const staleAssertion = await assertionFor(PUBLISHER_ID, "publisher", "completeOutbox", raceAt);
    const staleJti = assertionJti(staleAssertion);
    const [reclaimed, staleCompletion] = await Promise.all([
      claimEvent(instance, event, raceAt, 5_000),
      instance.completeOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: staleAssertion,
        leaseGeneration: 1,
        now: raceAt,
      }),
    ]);

    expect(reclaimed).toMatchObject({
      claimed: true,
      leaseGeneration: 2,
      reconciliationRequired: true,
    });
    expect(staleCompletion).toMatchObject({
      completed: false,
      reason: "LEASE_FENCE_MISMATCH",
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "IN_PROGRESS",
      attempts: 2,
      lease_worker_id: PUBLISHER_ID,
      lease_generation: 2,
      lease_until: raceAt + 5_000,
    });
    expect(receiptCount(instance, eventId)).toBe(0);
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'completeOutbox'",
      staleJti,
    ).one().count).toBe(0);

    const receipt = await recordReceipt(
      instance,
      event,
      2,
      raceAt + 1,
      await receiptAssertion(event, 2, raceAt + 1),
    );
    expect(receipt).toMatchObject({
      recorded: true,
      completed: true,
      eventId,
      leaseGeneration: 2,
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "COMPLETED",
      attempts: 2,
      lease_worker_id: null,
      lease_generation: 2,
      lease_until: 0,
    });
    expect(receiptCount(instance, eventId)).toBe(1);

    const currentAssertion = await assertionFor(
      PUBLISHER_ID, "publisher", "completeOutbox", raceAt + 2,
    );
    const currentJti = assertionJti(currentAssertion);
    const replay = await instance.completeOutbox({
      eventId,
      workerId: PUBLISHER_ID,
      workerAssertion: currentAssertion,
      leaseGeneration: 2,
      now: raceAt + 2,
    });
    expect(replay).toMatchObject({
      completed: true,
      replay: true,
      eventId,
      leaseGeneration: 2,
    });
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'completeOutbox'",
      currentJti,
    ).one().count).toBe(1);
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'completeOutbox'",
      staleJti,
    ).one().count).toBe(0);
  });
});


it("serializes an expired generation-1 permanent failure racing generation-2 reclaim without dead-lettering or consuming the stale publisher JTI", async () => {
  const ledger = ledgerFor("outbox-deadletter-vs-reclaim-race");
  const taskId = "deadletter-reclaim-race-task";
  const eventId = "deadletter-reclaim-race-event";
  const createdAt = NOW + 1900;
  const firstClaimAt = createdAt + 10;
  const firstLeaseMs = 1_000;
  const raceAt = firstClaimAt + firstLeaseMs + 1;

  await runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
    const event = await insertTaskAndOutbox(instance, { taskId, eventId, createdAt });
    const first = await claimEvent(instance, event, firstClaimAt, firstLeaseMs);
    expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

    const staleAssertion = await assertionFor(PUBLISHER_ID, "publisher", "failOutbox", raceAt);
    const staleJti = assertionJti(staleAssertion);
    const [reclaimed, staleFailure] = await Promise.all([
      claimEvent(instance, event, raceAt, 5_000),
      instance.failOutbox({
        eventId,
        workerId: PUBLISHER_ID,
        workerAssertion: staleAssertion,
        leaseGeneration: 1,
        retryable: false,
        errorCode: "STALE_PERMANENT_FAILURE",
        now: raceAt,
      }),
    ]);

    expect(reclaimed).toMatchObject({
      claimed: true,
      leaseGeneration: 2,
      reconciliationRequired: true,
    });
    expect(staleFailure).toMatchObject({
      failed: false,
      reason: "LEASE_FENCE_MISMATCH",
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "IN_PROGRESS",
      attempts: 2,
      lease_worker_id: PUBLISHER_ID,
      lease_generation: 2,
      lease_until: raceAt + 5_000,
      retry_state: "IN_PROGRESS",
      last_error_code: null,
      dead_lettered_at: null,
    });
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'failOutbox'",
      staleJti,
    ).one().count).toBe(0);

    const currentAssertion = await assertionFor(
      PUBLISHER_ID, "publisher", "failOutbox", raceAt + 1,
    );
    const currentJti = assertionJti(currentAssertion);
    const currentFailure = await instance.failOutbox({
      eventId,
      workerId: PUBLISHER_ID,
      workerAssertion: currentAssertion,
      leaseGeneration: 2,
      retryable: false,
      errorCode: "CURRENT_PERMANENT_FAILURE",
      now: raceAt + 1,
    });
    expect(currentFailure).toMatchObject({
      failed: true,
      retryScheduled: false,
      deadLettered: true,
      nextAttemptAt: null,
      event: {
        eventId,
        status: "PENDING",
        attempts: 2,
        retryState: "DEAD_LETTER",
        leaseWorkerId: null,
        leaseGeneration: 2,
        leaseUntil: 0,
        lastErrorCode: "CURRENT_PERMANENT_FAILURE",
      },
    });
    expect(storedOutbox(instance, eventId)).toMatchObject({
      status: "PENDING",
      attempts: 2,
      lease_worker_id: null,
      lease_generation: 2,
      lease_until: 0,
      retry_state: "DEAD_LETTER",
      last_error_code: "CURRENT_PERMANENT_FAILURE",
      dead_lettered_at: raceAt + 1,
    });
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'failOutbox'",
      currentJti,
    ).one().count).toBe(1);
    expect(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ? AND operation = 'failOutbox'",
      staleJti,
    ).one().count).toBe(0);
  });
});
