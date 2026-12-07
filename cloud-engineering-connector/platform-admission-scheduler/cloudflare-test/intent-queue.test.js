import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const PRINCIPAL = "service:shared-mcp-bearer";
const TENANT = "tenant-scheduler-queue";
const PROJECT = "project-scheduler-queue";

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + canonical(value[key]),
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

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
    inputHash: await digest(canonical({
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
    expect(await queue.storeGrant(first.intentId, first.leaseToken, "ad1.platform.payload.signature", 1_900_000_000)).toBe(false);
    expect(await queue.storeGrant(second.intentId, second.leaseToken, "ad1.platform.payload.signature", 1_900_000_000)).toBe(true);
    expect(await queue.complete(first.intentId, first.leaseToken, { created: true })).toBe(false);
    expect(await queue.complete(second.intentId, second.leaseToken, { created: true, taskId: second.taskId })).toBe(true);
    const status = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, lease_token, grant_token FROM platform_admission_intents WHERE intent_id=?",
        second.intentId,
      ).one(),
    );
    expect(status.status).toBe("COMPLETED");
    expect(status.lease_token).toBeNull();
    expect(status.grant_token).toBeNull();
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

  it("rejects processing and reconciliation writes after lease expiry even before replacement", async () => {
    const seedProcessing = async suffix => {
      const queue = queueFor("expired-processing-" + suffix);
      const input = await intent("expired-processing-" + suffix);
      await queue.enqueueIntent(input);
      const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
      expect(claim).toBeTruthy();
      return { queue, input, claim };
    };
    const expire = async (queue, claim) => {
      await runInDurableObject(queue, instance => {
        instance.ctx.storage.sql.exec(
          "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
          Date.now() - 1, claim.intentId, claim.leaseToken,
        );
      });
    };
    const proofFor = (claim, suffix) => ({
      admissionId: "admission-expired-" + suffix,
      expected: { tenantId: TENANT, projectId: PROJECT, taskId: claim.taskId },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    });

    const proofCase = await seedProcessing("proof");
    expect(await proofCase.queue.storeDirectoryProof(
      proofCase.claim.intentId, proofCase.claim.leaseToken, proofFor(proofCase.claim, "proof"),
    )).toBe(true);
    await expire(proofCase.queue, proofCase.claim);
    expect(await proofCase.queue.storeDirectoryProof(
      proofCase.claim.intentId, proofCase.claim.leaseToken, proofFor(proofCase.claim, "proof-late"),
    )).toBe(false);

    const grantCase = await seedProcessing("grant");
    expect(await grantCase.queue.storeDirectoryProof(
      grantCase.claim.intentId, grantCase.claim.leaseToken, proofFor(grantCase.claim, "grant"),
    )).toBe(true);
    await expire(grantCase.queue, grantCase.claim);
    expect(await grantCase.queue.storeGrant(
      grantCase.claim.intentId, grantCase.claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000,
    )).toBe(false);

    const completeCase = await seedProcessing("complete");
    await expire(completeCase.queue, completeCase.claim);
    expect(await completeCase.queue.complete(
      completeCase.claim.intentId, completeCase.claim.leaseToken, { created: true },
    )).toBe(false);

    const unknownCase = await seedProcessing("unknown");
    await expire(unknownCase.queue, unknownCase.claim);
    expect(await unknownCase.queue.markUnknown(
      unknownCase.claim.intentId, unknownCase.claim.leaseToken, "LEDGER_OUTCOME_UNCERTAIN",
    )).toBe(false);

    const releaseCase = await seedProcessing("release");
    await expire(releaseCase.queue, releaseCase.claim);
    expect(await releaseCase.queue.release(releaseCase.claim.intentId, releaseCase.claim.leaseToken, {
      retryable: true,
      code: "SCHEDULER_DEPENDENCY_UNAVAILABLE",
    })).toBe(false);

    const seedReconciliation = async suffix => {
      const queue = queueFor("expired-reconciliation-" + suffix);
      const input = await intent("expired-reconciliation-" + suffix);
      await queue.enqueueIntent(input);
      const processing = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
      expect(await queue.markUnknown(
        processing.intentId, processing.leaseToken, "LEDGER_OUTCOME_UNCERTAIN",
      )).toBe(true);
      const claim = (await queue.claimUnknownBatch(Date.now(), 1, 5_000))[0];
      expect(claim).toBeTruthy();
      await expire(queue, claim);
      return { queue, input, claim };
    };

    const resolveCase = await seedReconciliation("resolve");
    const evidence = {
      outcome: "COMMITTED",
      task: { taskId: resolveCase.input.task.taskId, tenantId: TENANT, projectId: PROJECT },
      receipt: {
        taskId: resolveCase.input.task.taskId,
        tenantId: TENANT,
        projectId: PROJECT,
        idempotencyKeyDigest: await digest(resolveCase.input.idempotencyKey),
        inputHash: resolveCase.input.inputHash,
        grantDigest: "a".repeat(64),
      },
      outboxEventId: "task-admitted-test",
    };
    expect(await resolveCase.queue.resolveUnknownCommitted(
      resolveCase.claim.intentId, resolveCase.claim.leaseToken, evidence,
    )).toBe(false);

    const releaseUnknownCase = await seedReconciliation("release");
    expect(await releaseUnknownCase.queue.releaseUnknownReconciliation(
      releaseUnknownCase.claim.intentId, releaseUnknownCase.claim.leaseToken,
      "LEDGER_RECONCILIATION_UNAVAILABLE",
    )).toBe(false);
  });

  it("quarantines an expired processing intent with a persisted Grant before reclaim", async () => {
    const queue = queueFor("expired-processing-grant-quarantine");
    const input = await intent("expired-processing-grant-quarantine");
    await queue.enqueueIntent(input);
    const firstClaim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    expect(firstClaim).toBeTruthy();

    expect(await queue.storeDirectoryProof(firstClaim.intentId, firstClaim.leaseToken, {
      admissionId: "admission-expired-processing-grant",
      expected: { tenantId: TENANT, projectId: PROJECT, taskId: input.task.taskId },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    })).toBe(true);
    expect(await queue.storeGrant(
      firstClaim.intentId, firstClaim.leaseToken,
      "ad1.platform.payload.signature", 1_900_000_000,
    )).toBe(true);

    await runInDurableObject(queue, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
        Date.now() - 1, firstClaim.intentId, firstClaim.leaseToken,
      );
    });

    const normalClaims = await queue.claimBatch(Date.now(), 1, 5_000);
    expect(normalClaims).toHaveLength(0);

    const unknownClaims = await queue.claimUnknownBatch(Date.now(), 1, 5_000);
    expect(unknownClaims).toHaveLength(1);
    expect(unknownClaims[0]).toMatchObject({
      intentId: firstClaim.intentId,
      tenantId: TENANT,
      projectId: PROJECT,
      taskId: input.task.taskId,
      idempotencyKey: input.idempotencyKey,
      inputHash: input.inputHash,
    });

    const row = await runInDurableObject(queue, instance => instance.ctx.storage.sql.exec(
      "SELECT status, lease_token, grant_token, grant_expires_at, last_error_code FROM platform_admission_intents WHERE intent_id = ?",
      firstClaim.intentId,
    ).toArray()[0]);
    expect(row).toMatchObject({
      status: "UNKNOWN",
      lease_token: unknownClaims[0].leaseToken,
      grant_token: null,
      grant_expires_at: null,
      last_error_code: "EXPIRED_PROCESSING_GRANT_OUTCOME_UNCERTAIN",
    });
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


  it("fails closed when a project reaches its active-intent quota without deleting retained rows", async () => {
    const queue = queueFor();
    await runInDurableObject(queue, instance => {
      const sql = instance.ctx.storage.sql;
      for (let index = 0; index < 200; index += 1) {
        sql.exec(
          "INSERT INTO platform_admission_intents (" +
          "intent_id, tenant_id, project_id, task_id, principal_id, idempotency_digest, " +
          "idempotency_key, input_hash, payload_digest, task_json, status, attempt_count, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)",
          "seed-project-" + index, TENANT, PROJECT, "seed-task-" + index, PRINCIPAL,
          "seed-digest-" + index, "seed-key-" + index, "a".repeat(64), "b".repeat(64),
          "{}", Date.now(), Date.now(),
        );
      }
    });
    const before = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    const rejected = await queue.enqueueIntent(await intent(
      "project-quota-overflow",
      task("project-quota-overflow-task"),
    ));
    const after = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(rejected).toEqual({
      accepted: false,
      busy: true,
      reason: "INTENT_PROJECT_CAPACITY_REACHED",
    });
    expect(Number(after)).toBe(Number(before));
  });


  it("quarantines uncertain outcomes as UNKNOWN while preserving replay identity and reconciliation evidence", async () => {
    const queue = queueFor();
    const input = await intent("scheduler-unknown-outcome-001");
    const accepted = await queue.enqueueIntent(input);
    const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    expect(accepted.accepted).toBe(true);
    expect(await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, {
      admissionId: "admission-unknown-001",
      expected: { tenantId: TENANT, projectId: PROJECT, taskId: claim.taskId },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    })).toBe(true);
    expect(await queue.storeGrant(
      claim.intentId, claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000,
    )).toBe(true);
    expect(await queue.markUnknown(
      claim.intentId, claim.leaseToken, "LEDGER_OUTCOME_UNCERTAIN",
    )).toBe(true);
    expect(await queue.claimBatch(Date.now() + 86_400_000, 10, 60_000)).toHaveLength(0);
    expect(await queue.enqueueIntent(input)).toMatchObject({
      accepted: true,
      replayed: true,
      intentId: accepted.intentId,
      status: "UNKNOWN",
    });
    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, lease_token, lease_until_ms, grant_token, grant_expires_at, " +
        "scheduler_assertion, directory_receipt, expected_json, result_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        accepted.intentId,
      ).one(),
    );
    expect(row.status).toBe("UNKNOWN");
    expect(row.lease_token).toBeNull();
    expect(row.lease_until_ms).toBeNull();
    expect(row.grant_token).toBeNull();
    expect(row.grant_expires_at).toBeNull();
    expect(row.scheduler_assertion).toBe("psa1.scheduler.payload.signature");
    expect(row.directory_receipt).toBe("pdr1.directory.payload.signature");
    expect(JSON.parse(row.expected_json).taskId).toBe(claim.taskId);
    expect(JSON.parse(row.result_json)).toMatchObject({
      outcome: "UNKNOWN",
      code: "LEDGER_OUTCOME_UNCERTAIN",
    });
  });


  it("enforces the tenant active quota across multiple projects", async () => {
    const queue = queueFor();
    await runInDurableObject(queue, instance => {
      const sql = instance.ctx.storage.sql;
      for (let index = 0; index < 500; index += 1) {
        const projectId = index % 3 === 0 ? PROJECT
          : index % 3 === 1 ? "project-tenant-quota-a" : "project-tenant-quota-b";
        sql.exec(
          "INSERT INTO platform_admission_intents (" +
          "intent_id, tenant_id, project_id, task_id, principal_id, idempotency_digest, " +
          "idempotency_key, input_hash, payload_digest, task_json, status, attempt_count, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)",
          "seed-tenant-" + index, TENANT, projectId, "seed-tenant-task-" + index, PRINCIPAL,
          "seed-tenant-digest-" + index, "seed-tenant-key-" + index, "a".repeat(64), "b".repeat(64),
          "{}", Date.now(), Date.now(),
        );
      }
    });
    const rejected = await queue.enqueueIntent(await intent(
      "tenant-quota-overflow",
      task("tenant-quota-overflow-task"),
    ));
    expect(rejected).toEqual({
      accepted: false,
      busy: true,
      reason: "INTENT_TENANT_CAPACITY_REACHED",
    });
  });

  it("fails closed at the retained-record limit without deleting terminal history", async () => {
    const queue = queueFor();
    await runInDurableObject(queue, instance => {
      const sql = instance.ctx.storage.sql;
      for (let batch = 0; batch < 25; batch += 1) {
        sql.exec(
          "WITH RECURSIVE seq(x) AS (" +
          "SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 1000" +
          ") INSERT INTO platform_admission_intents (" +
          "intent_id, tenant_id, project_id, task_id, principal_id, idempotency_digest, " +
          "idempotency_key, input_hash, payload_digest, task_json, status, attempt_count, created_at, updated_at" +
          ") SELECT printf('retained-%d-%d', ?, x), ?, ?, printf('retained-task-%d-%d', ?, x), ?, " +
          "printf('retained-digest-%d-%d', ?, x), printf('retained-key-%d-%d', ?, x), ?, ?, '{}', " +
          "'COMPLETED', 1, ?, ? FROM seq",
          batch, TENANT, PROJECT, batch, PRINCIPAL, batch, batch,
          "a".repeat(64), "b".repeat(64), Date.now(), Date.now(),
        );
      }
    });
    const rejected = await queue.enqueueIntent(await intent(
      "retained-capacity-overflow",
      task("retained-capacity-overflow-task"),
    ));
    const retained = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(rejected).toEqual({
      accepted: false,
      busy: true,
      reason: "INTENT_QUEUE_STORAGE_CAPACITY_REACHED",
    });
    expect(Number(retained)).toBe(25_000);
  });


  it("serializes concurrent admissions at the final project-capacity slot", async () => {
    const queue = queueFor();
    await runInDurableObject(queue, instance => {
      const sql = instance.ctx.storage.sql;
      for (let index = 0; index < 199; index += 1) {
        sql.exec(
          "INSERT INTO platform_admission_intents (" +
          "intent_id, tenant_id, project_id, task_id, principal_id, idempotency_digest, " +
          "idempotency_key, input_hash, payload_digest, task_json, status, attempt_count, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)",
          "seed-race-" + index, TENANT, PROJECT, "seed-race-task-" + index, PRINCIPAL,
          "seed-race-digest-" + index, "seed-race-key-" + index, "a".repeat(64), "b".repeat(64),
          "{}", Date.now(), Date.now(),
        );
      }
    });
    const [left, right] = await Promise.all([
      intent("project-race-left", task("project-race-left-task")),
      intent("project-race-right", task("project-race-right-task")),
    ].map(input => input));
    const results = await Promise.all([
      queue.enqueueIntent(left),
      queue.enqueueIntent(right),
    ]);
    expect(results.filter(result => result.accepted)).toHaveLength(1);
    expect(results.filter(result => result.reason === "INTENT_PROJECT_CAPACITY_REACHED")).toHaveLength(1);
    const count = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM platform_admission_intents").one().count,
    );
    expect(Number(count)).toBe(200);
  });


  it("reconciles UNKNOWN only with lease-fenced, identity-matched positive Ledger evidence", async () => {
    const queue = queueFor();
    const input = await intent("scheduler-unknown-reconcile-001");
    const accepted = await queue.enqueueIntent(input);
    const processing = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    expect(await queue.markUnknown(
      processing.intentId, processing.leaseToken, "LEDGER_OUTCOME_UNCERTAIN",
    )).toBe(true);

    const claimed = (await queue.claimUnknownBatch(Date.now(), 1, 5_000))[0];
    expect(claimed).toMatchObject({
      intentId: accepted.intentId,
      tenantId: TENANT,
      projectId: PROJECT,
      taskId: input.task.taskId,
      idempotencyKey: input.idempotencyKey,
      inputHash: input.inputHash,
    });
    const invalidEvidence = {
      outcome: "COMMITTED",
      task: { taskId: input.task.taskId, tenantId: TENANT, projectId: PROJECT },
      receipt: {
        taskId: input.task.taskId,
        tenantId: TENANT,
        projectId: PROJECT,
        idempotencyKeyDigest: "0".repeat(64),
        inputHash: input.inputHash,
        grantDigest: "a".repeat(64),
      },
      outboxEventId: "task-admitted-test",
    };
    expect(await queue.resolveUnknownCommitted(
      accepted.intentId, claimed.leaseToken, invalidEvidence,
    )).toBe(false);
    expect(await queue.releaseUnknownReconciliation(
      accepted.intentId, claimed.leaseToken, "LEDGER_RECONCILIATION_CONFLICT",
    )).toBe(true);

    const secondClaim = (await queue.claimUnknownBatch(Date.now(), 1, 5_000))[0];
    const validEvidence = {
      ...invalidEvidence,
      receipt: {
        ...invalidEvidence.receipt,
        idempotencyKeyDigest: await digest(input.idempotencyKey),
      },
    };
    expect(await queue.resolveUnknownCommitted(
      accepted.intentId, claimed.leaseToken, validEvidence,
    )).toBe(false);
    expect(await queue.resolveUnknownCommitted(
      accepted.intentId, secondClaim.leaseToken, validEvidence,
    )).toBe(true);
    expect(await queue.claimBatch(Date.now() + 86_400_000, 10, 60_000)).toHaveLength(0);
    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, lease_token, grant_token, scheduler_assertion, directory_receipt, result_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        accepted.intentId,
      ).one(),
    );
    expect(row.status).toBe("COMPLETED");
    expect(row.lease_token).toBeNull();
    expect(row.grant_token).toBeNull();
    expect(row.scheduler_assertion).toBeNull();
    expect(row.directory_receipt).toBeNull();
    expect(JSON.parse(row.result_json)).toMatchObject({
      outcome: "COMMITTED",
      taskId: input.task.taskId,
      outboxEventId: "task-admitted-test",
    });
  });

});
