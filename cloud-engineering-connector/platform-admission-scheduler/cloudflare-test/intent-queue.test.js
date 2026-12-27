import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { validateAdmissionCompletionEvidence } from "../worker.js";
import { canonicalJson } from "../../orchestrator-protocol.js";

const PRINCIPAL = "service:shared-mcp-bearer";
const TENANT = "tenant-scheduler-queue";
const PROJECT = "project-scheduler-queue";

async function digest(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
}

function task(taskId = "task-scheduler-queue-001", overrides = {}) {
  const now = Date.now();
  return {
    taskId,
    tenantId: TENANT,
    projectId: PROJECT,
    state: "RECEIVED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "unassigned",
    agentRound: 0,
    title: "Queue admission test",
    description: "Test a durable Scheduler intent before any Task is claimable",
    ...overrides,
  };
}

async function intent(idempotencyKey = "scheduler-queue-idem-001", taskValue = task()) {
  const input = {
    principalId: PRINCIPAL,
    tenantId: TENANT,
    projectId: PROJECT,
    task: taskValue,
    idempotencyKey,
  };
  return {
    ...input,
    inputHash: await digest(canonicalJson({
      version: 1,
      principalId: input.principalId,
      idempotencyKey: input.idempotencyKey,
      task: {
        taskId: input.task.taskId,
        tenantId: input.task.tenantId,
        projectId: input.task.projectId,
        state: input.task.state,
        version: input.task.version,
        executorId: input.task.executorId,
        agentRound: input.task.agentRound,
        title: input.task.title,
        description: input.task.description,
      },
    })),
  };
}

function queueFor(name = crypto.randomUUID()) {
  return env.ADMISSION_INTENT_QUEUE.get(
    env.ADMISSION_INTENT_QUEUE.idFromName("scheduler-intent-test-" + name),
  );
}

describe("Platform Admission durable intent queue", () => {
  it("persists one intent and returns the same intent for an exact retry", async () => {
    const queue = queueFor();
    const input = await intent();
    const first = await queue.enqueueIntent(input);
    const retry = await queue.enqueueIntent(input);
    expect(first.accepted).toBe(true);
    expect(first.replayed).toBe(false);
    expect(retry).toMatchObject({
      accepted: true,
      replayed: true,
      intentId: first.intentId,
      status: "PENDING",
    });
    const count = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(Number(count)).toBe(1);
  });

  it("replays the same client intent when server-generated Task timestamps differ", async () => {
    const queue = queueFor();
    const firstTask = task();
    const first = await intent("scheduler-queue-stable-retry", firstTask);
    const accepted = await queue.enqueueIntent(first);
    expect(accepted.accepted).toBe(true);

    const retriedTask = {
      ...firstTask,
      createdAt: firstTask.createdAt + 1_000,
      updatedAt: firstTask.updatedAt + 1_000,
    };
    const retry = await intent("scheduler-queue-stable-retry", retriedTask);
    const replay = await queue.enqueueIntent(retry);

    expect(replay).toMatchObject({
      accepted: true,
      replayed: true,
      intentId: accepted.intentId,
      status: "PENDING",
    });
    const persisted = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT task_json FROM platform_admission_intents WHERE intent_id = ?",
        accepted.intentId,
      ).one().task_json,
    );
    expect(JSON.parse(persisted)).toEqual(firstTask);
  });

  it("rejects a conflicting payload under the same tenant/project idempotency key", async () => {
    const queue = queueFor();
    const first = await intent();
    const changedTask = task(first.task.taskId, { title: "Mutated payload" });
    const changed = await intent(first.idempotencyKey, changedTask);
    expect((await queue.enqueueIntent(first)).accepted).toBe(true);
    expect(await queue.enqueueIntent(changed)).toEqual({
      accepted: false,
      conflict: true,
      reason: "INTENT_IDEMPOTENCY_CONFLICT",
    });
    const count = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(Number(count)).toBe(1);
  });

  it("rejects an input hash that does not match the canonical intent before persistence", async () => {
    const queue = queueFor();
    const input = await intent();
    input.inputHash = "f".repeat(64);
    await expect(queue.enqueueIntent(input)).resolves.toMatchObject({
      accepted: false,
      conflict: true,
      reason: "INTENT_INPUT_DIGEST_MISMATCH",
    });
    const count = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(Number(count)).toBe(0);
  });

  it("linearizes concurrent claims so one valid lease owns each intent", async () => {
    const queue = queueFor();
    const input = await intent();
    await queue.enqueueIntent(input);
    const now = Date.now();
    const [left, right] = await Promise.all([
      queue.claimBatch(now, 10, 60_000),
      queue.claimBatch(now, 10, 60_000),
    ]);
    const claims = [...left, ...right];
    expect(claims).toHaveLength(1);
    expect(claims[0].intentId).toBeTruthy();
    expect(claims[0].attempt).toBe(1);
    expect(claims[0].leaseToken).toBeTruthy();
  });

  it("reclaims an expired lease and fences every write from the old lease token", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent());
    const first = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    const second = (await queue.claimBatch(Date.now() + 5_001, 1, 5_000))[0];
    expect(second.intentId).toBe(first.intentId);
    expect(second.attempt).toBe(2);
    expect(second.leaseToken).not.toBe(first.leaseToken);

    const proofState = {
      admissionId: "admission-scheduler-queue-001",
      expected: { tenantId: TENANT, projectId: PROJECT },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    };
    expect(await queue.storeDirectoryProof(first.intentId, first.leaseToken, proofState)).toBe(false);
    expect(await queue.storeDirectoryProof(second.intentId, second.leaseToken, proofState)).toBe(true);
    // Simulate an in-flight proof-only intent created before the marker column existed.
    await runInDurableObject(queue, instance => instance.ctx.storage.sql.exec(
      "UPDATE platform_admission_intents SET grant_issue_request_digest=NULL WHERE intent_id=?",
      second.intentId,
    ));
    const issueDigest = "c".repeat(64);
    expect(await queue.markGrantIssueStarted(first.intentId, first.leaseToken, issueDigest)).toBe(false);
    expect(await queue.markGrantIssueStarted(second.intentId, second.leaseToken, issueDigest)).toBe(true);
    expect(await queue.markGrantIssueStarted(second.intentId, second.leaseToken, "d".repeat(64))).toBe(false);
    expect(await queue.storeGrant(first.intentId, first.leaseToken, "ad1.platform.payload.signature", 1_900_000_000, issueDigest)).toBe(false);
    expect(await queue.storeGrant(second.intentId, second.leaseToken, "ad1.platform.payload.signature", 1_900_000_000, issueDigest)).toBe(true);
    const completion = {
      taskId: second.taskId, tenantId: second.tenantId, projectId: second.projectId,
      admissionId: "admission-scheduler-queue-001", created: true, replay: false,
      evidenceVersion: 1, admissionReceiptDigest: "a".repeat(64), outboxEventDigest: "b".repeat(64),
    };
    expect(() => validateAdmissionCompletionEvidence({ created: true })).toThrow(/immutable Ledger evidence/);
    await runInDurableObject(queue, instance => {
      expect(() => instance.complete(second.intentId, second.leaseToken, { created: true }))
        .toThrow(/immutable Ledger evidence/);
    });
    expect(await queue.complete(first.intentId, first.leaseToken, completion)).toBe(false);
    expect(await queue.complete(second.intentId, second.leaseToken, completion)).toBe(true);
    const status = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, lease_token, grant_token, admission_receipt_digest, outbox_event_digest FROM platform_admission_intents WHERE intent_id=?",
        second.intentId,
      ).one(),
    );
    expect(status.status).toBe("COMPLETED");
    expect(status.lease_token).toBeNull();
    expect(status.grant_token).toBeNull();
    expect(status.admission_receipt_digest).toBe("a".repeat(64));
    expect(status.outbox_event_digest).toBe("b".repeat(64));
    await runInDurableObject(queue, instance => {
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE platform_admission_intents SET admission_receipt_digest=? WHERE intent_id=?",
        "c".repeat(64), second.intentId,
      )).toThrow(/EVIDENCE_IMMUTABLE/);
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM platform_admission_intents WHERE intent_id=?", second.intentId,
      )).toThrow(/EVIDENCE_IMMUTABLE/);
    });
    const retained = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT scheduler_assertion, directory_receipt, expected_json, result_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        second.intentId,
      ).one(),
    );
    expect(retained.scheduler_assertion).toBeNull();
    expect(retained.directory_receipt).toBeNull();
    expect(retained.expected_json).toBeNull();
    expect(JSON.parse(retained.result_json).taskId).toBe(second.taskId);
  });

  it("does not allow a released terminal policy denial to be claimed again", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent());
    const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    expect(await queue.release(claim.intentId, claim.leaseToken, {
      retryable: false,
      code: "PROJECT_ACCESS_DENIED",
      clearProofs: true,
    })).toBe(true);
    expect(await queue.claimBatch(Date.now() + 60_000, 10, 60_000)).toHaveLength(0);
    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, last_error_code, scheduler_assertion, directory_receipt, grant_token " +
        "FROM platform_admission_intents WHERE intent_id=?",
        claim.intentId,
      ).one(),
    );
    expect(row).toEqual({
      status: "BLOCKED",
      last_error_code: "PROJECT_ACCESS_DENIED",
      scheduler_assertion: null,
      directory_receipt: null,
      grant_token: null,
    });
  });

  it("backs off retryable failures and blocks an intent after the bounded attempt budget", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent("scheduler-bounded-retry-001"));
    let claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    expect(claim.attempt).toBe(1);
    expect(await queue.release(claim.intentId, claim.leaseToken, {
      retryable: true,
      code: "SCHEDULER_DEPENDENCY_UNAVAILABLE",
    })).toBe(true);
    expect(await queue.claimBatch(Date.now() + 500, 1, 5_000)).toHaveLength(0);

    for (let attempt = 2; attempt <= 8; attempt += 1) {
      const row = await runInDurableObject(queue, instance =>
        instance.ctx.storage.sql.exec(
          "SELECT next_attempt_ms FROM platform_admission_intents WHERE intent_id=?",
          claim.intentId,
        ).one(),
      );
      claim = (await queue.claimBatch(Number(row.next_attempt_ms), 1, 5_000))[0];
      expect(claim.attempt).toBe(attempt);
      expect(await queue.release(claim.intentId, claim.leaseToken, {
        retryable: true,
        code: "SCHEDULER_DEPENDENCY_UNAVAILABLE",
      })).toBe(true);
    }
    const blocked = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, attempt_count, last_error_code FROM platform_admission_intents WHERE intent_id=?",
        claim.intentId,
      ).one(),
    );
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.attempt_count).toBe(8);
    expect(blocked.last_error_code).toBe("SCHEDULER_DEPENDENCY_UNAVAILABLE");
    expect(await queue.claimBatch(Date.now() + 86_400_000, 10, 60_000)).toHaveLength(0);
  });


  it("blocks an expired lease at the attempt budget and clears stale admission proofs", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent("scheduler-expired-lease-budget-001"));
    let now = Date.now();
    let claim = (await queue.claimBatch(now, 1, 5_000))[0];
    expect(claim.attempt).toBe(1);

    for (let attempt = 2; attempt <= 8; attempt += 1) {
      now += 5_001;
      claim = (await queue.claimBatch(now, 1, 5_000))[0];
      expect(claim).toBeDefined();
      expect(claim.attempt).toBe(attempt);
    }

    const proofState = {
      admissionId: "admission-expired-lease-budget-001",
      expected: { tenantId: TENANT, projectId: PROJECT },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    };
    expect(await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, proofState)).toBe(true);
    const issueDigest = "e".repeat(64);
    expect(await queue.markGrantIssueStarted(claim.intentId, claim.leaseToken, issueDigest)).toBe(true);
    expect(await queue.storeGrant(
      claim.intentId, claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000, issueDigest,
    )).toBe(true);

    now += 5_001;
    expect(await queue.claimBatch(now, 1, 5_000)).toHaveLength(0);
    expect(await queue.claimBatch(now + 86_400_000, 1, 5_000)).toHaveLength(0);

    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, attempt_count, last_error_code, lease_token, lease_until_ms, admission_id, " +
        "expected_json, scheduler_assertion, directory_receipt, grant_token, grant_expires_at " +
        "FROM platform_admission_intents WHERE intent_id=?",
        claim.intentId,
      ).one(),
    );
    expect(row).toEqual({
      status: "BLOCKED",
      attempt_count: 8,
      last_error_code: "SCHEDULER_ATTEMPTS_EXHAUSTED",
      lease_token: null,
      lease_until_ms: null,
      admission_id: null,
      expected_json: null,
      scheduler_assertion: null,
      directory_receipt: null,
      grant_token: null,
      grant_expires_at: null,
    });
  });

  it("rejects a second intent that reuses a Task ID with another idempotency key", async () => {
    const queue = queueFor();
    const first = await intent("scheduler-task-id-first-001");
    const second = await intent("scheduler-task-id-second-001", task(first.task.taskId, {
      title: "Different idempotency identity",
    }));
    expect((await queue.enqueueIntent(first)).accepted).toBe(true);
    expect(await queue.enqueueIntent(second)).toEqual({
      accepted: false,
      conflict: true,
      reason: "INTENT_TASK_ID_ALREADY_EXISTS",
    });
    const count = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(Number(count)).toBe(1);
  });

});
