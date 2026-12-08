import { env } from "cloudflare:workers";
import rootWorker from "../../worker.js";
import schedulerWorker from "../worker.js";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createPlatformAdmissionProofFixture } from "../../test/platform-admission-proof-fixture.js";
import {
  admissionTextDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../../orchestrator-admission.js";
import { createScheduledWorkerAssertion } from "../../orchestrator-worker-identity.js";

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

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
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
  it("Root MCP Task Submit durably persists through the real Scheduler and SQLite queue", async () => {
    const testMaterial = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    const bearer = "root-worker-test-bearer-0000000000000001";
    const tenantId = "tenant-root-scheduler-e2e";
    const projectId = "project-root-scheduler-e2e";
    const taskId = "task-root-scheduler-e2e-" + crypto.randomUUID();
    const replayTag = "idem-root-scheduler-e2e-" + crypto.randomUUID();

    const tenantDirectory = {
      idFromName: name => name,
      get: () => ({
        async getActiveMembership(input) {
          expect(input).toMatchObject({
            tenantId,
            principalId: PRINCIPAL,
          });
          return {
            tenantId,
            principalId: PRINCIPAL,
            membershipId: "membership-root-scheduler-e2e",
            role: "service-operator",
            status: "active",
            version: 1,
          };
        },
        async authorizeProjectAction(input) {
          expect(input).toMatchObject({
            tenantId,
            projectId,
            principalId: PRINCIPAL,
            action: "task.create",
            expectedMembershipVersion: 1,
          });
          return {
            ...input,
            membershipId: "membership-root-scheduler-e2e",
            membershipVersion: 1,
            policyScopeEpoch: 1,
            policyRuleVersion: 1,
            effect: "allow",
            decisionId: "decision-root-scheduler-e2e",
            policyVersion: "policy-root-scheduler-e2e-v1",
          };
        },
      }),
    };

    const schedulerBinding = {
      async fetch(request) {
        return schedulerWorker.fetch(request, {
          PLATFORM_ADMISSION_INTAKE_SECRET: testMaterial,
          ADMISSION_INTENT_QUEUE: env.ADMISSION_INTENT_QUEUE,
        });
      },
    };

    const rootEnv = {
      MCP_AUTH_TOKEN: bearer,
      MCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
      TENANT_DIRECTORY: tenantDirectory,
      PLATFORM_ADMISSION_INTAKE_SECRET: testMaterial,
      PLATFORM_ADMISSION_SCHEDULER: schedulerBinding,
    };

    const args = {
      tenant_id: tenantId,
      project_id: projectId,
      task_id: taskId,
      title: "Root to Scheduler to SQLite",
      description: "Persist an authenticated task intent without creating or executing a Task.",
      idempotency_key: replayTag,
    };
    const request = new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "203.0.113.42",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "task-submit-e2e",
        method: "tools/call",
        params: {
          name: "task_submit",
          arguments: args,
        },
      }),
    });

    const response = await rootWorker.fetch(request, rootEnv);
    expect(response.status).toBe(200);
    const rpc = await response.json();
    expect(rpc.result.isError).toBeUndefined();
    const result = JSON.parse(rpc.result.content[0].text);
    expect(result).toMatchObject({
      status: "intent_accepted",
      task_created: false,
      tenant_id: tenantId,
      project_id: projectId,
      task_id: taskId,
      idempotency_key: replayTag,
      lifecycle: "RECEIVED",
    });

    const retryRequest = new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "203.0.113.42",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "task-submit-e2e-retry",
        method: "tools/call",
        params: {
          name: "task_submit",
          arguments: args,
        },
      }),
    });
    const retryResponse = await rootWorker.fetch(retryRequest, rootEnv);
    expect(retryResponse.status).toBe(200);
    const retryRpc = await retryResponse.json();
    const retryResult = JSON.parse(retryRpc.result.content[0].text);
    expect(retryResult.replayed).toBe(true);
    expect(retryResult.intent_id).toBe(result.intent_id);
    expect(retryResult.task_created).toBe(false);

    const globalQueue = env.ADMISSION_INTENT_QUEUE.get(
      env.ADMISSION_INTENT_QUEUE.idFromName("platform-admission-intent-global-v1"),
    );
    const persisted = await runInDurableObject(globalQueue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, principal_id, tenant_id, project_id, task_id, idempotency_key, " +
        "input_hash, task_json FROM platform_admission_intents WHERE task_id=?",
        taskId,
      ).one(),
    );
    const persistedTask = JSON.parse(persisted.task_json);
    const rowCount = await runInDurableObject(globalQueue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM platform_admission_intents WHERE task_id=?",
        taskId,
      ).one().count,
    );
    expect(Number(rowCount)).toBe(1);
    expect(persisted).toMatchObject({
      status: "PENDING",
      principal_id: PRINCIPAL,
      tenant_id: tenantId,
      project_id: projectId,
      task_id: taskId,
      idempotency_key: replayTag,
    });
    expect(persisted.input_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(persistedTask).toMatchObject({
      taskId,
      tenantId,
      projectId,
      state: "RECEIVED",
      version: 1,
      executorId: "unassigned",
      agentRound: 0,
    });
  });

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
    const initialIntent = await intent();
    const accepted = await queue.enqueueIntent(initialIntent);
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
        "SELECT admission_id, scheduler_assertion, directory_receipt, expected_json, result_json, " +
        "idempotency_key, input_hash, task_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        second.intentId,
      ).one(),
    );
    expect(retained.admission_id).toBeNull();
    expect(retained.scheduler_assertion).toBeNull();
    expect(retained.directory_receipt).toBeNull();
    expect(retained.expected_json).toBeNull();
    expect(retained.idempotency_key).toBe("");
    expect(retained.input_hash).toBe("");
    expect(retained.task_json).toBe("{}");
    expect(JSON.parse(retained.result_json).taskId).toBe(second.taskId);

    const replay = await queue.enqueueIntent(initialIntent);
    expect(replay).toMatchObject({
      accepted: true,
      replayed: true,
      intentId: accepted.intentId,
      status: "COMPLETED",
    });
    const conflictingIntent = await intent(initialIntent.idempotencyKey, {
      ...initialIntent.task,
      title: "Changed after terminal completion",
    });
    expect(await queue.enqueueIntent(conflictingIntent)).toEqual({
      accepted: false,
      conflict: true,
      reason: "INTENT_IDEMPOTENCY_CONFLICT",
    });
  });

  it("rejects oversized completion metadata without losing the active lease", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent("scheduler-terminal-result-bound-001"));
    const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];

    await runInDurableObject(queue, instance => {
      expect(() => instance.complete(claim.intentId, claim.leaseToken, {
        detail: "x".repeat(4_096),
      })).toThrow("terminal metadata limit");
    });

    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, lease_token, result_json, task_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        claim.intentId,
      ).one(),
    );
    expect(row.status).toBe("PROCESSING");
    expect(row.lease_token).toBe(claim.leaseToken);
    expect(row.result_json).toBeNull();
    expect(JSON.parse(row.task_json).taskId).toBe(claim.taskId);
  });

  it("clears proof material and minimizes a terminal policy-denial tombstone", async () => {
    const queue = queueFor();
    const input = await intent();
    await queue.enqueueIntent(input);
    const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
    const proofState = {
      admissionId: "admission-terminal-denial-001",
      expected: { tenantId: TENANT, projectId: PROJECT },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    };
    expect(await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, proofState)).toBe(true);
    expect(await queue.storeGrant(
      claim.intentId, claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000,
    )).toBe(true);
    expect(await queue.release(claim.intentId, claim.leaseToken, {
      retryable: false,
      code: "PROJECT_ACCESS_DENIED",
      clearProofs: false,
    })).toBe(true);
    expect(await queue.claimBatch(Date.now() + 60_000, 10, 60_000)).toHaveLength(0);
    const row = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, last_error_code, scheduler_assertion, directory_receipt, grant_token, " +
        "expected_json, admission_id, grant_expires_at, idempotency_key, input_hash, task_json " +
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
      expected_json: null,
      admission_id: null,
      grant_expires_at: null,
      idempotency_key: "",
      input_hash: "",
      task_json: "{}",
    });
    expect(await queue.enqueueIntent(input)).toMatchObject({
      accepted: true,
      replayed: true,
      intentId: claim.intentId,
      status: "BLOCKED",
    });
  });

  it("retains an exhausted intent for read-only reconciliation after eight crash-recovery claims", async () => {
    const queue = queueFor();
    await queue.enqueueIntent(await intent("scheduler-crash-loop-001"));
    const baseTime = Date.now();
    let claim = (await queue.claimBatch(baseTime, 1, 5_000))[0];
    expect(claim.attempt).toBe(1);

    for (let attempt = 2; attempt <= 8; attempt += 1) {
      const nowMs = baseTime + (attempt - 1) * 5_001;
      await runInDurableObject(queue, instance => {
        instance.ctx.storage.sql.exec(
          "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
          nowMs - 1, claim.intentId, claim.leaseToken,
        );
      });
      const reclaimed = await queue.claimBatch(nowMs, 1, 5_000);
      expect(reclaimed).toHaveLength(1);
      claim = reclaimed[0];
      expect(claim.attempt).toBe(attempt);
    }

    const proofState = {
      admissionId: "admission-crash-exhaustion-001",
      expected: { tenantId: TENANT, projectId: PROJECT },
      schedulerAssertion: "psa1.scheduler.payload.signature",
      directoryReceipt: "pdr1.directory.payload.signature",
    };
    expect(await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, proofState)).toBe(true);
    expect(await queue.storeGrant(
      claim.intentId, claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000,
    )).toBe(true);

    const afterEighthCrash = baseTime + 8 * 5_001;
    await runInDurableObject(queue, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
        afterEighthCrash - 1, claim.intentId, claim.leaseToken,
      );
    });
    const reconciliationClaims = await queue.claimBatch(afterEighthCrash, 1, 5_000);
    expect(reconciliationClaims).toHaveLength(1);
    expect(reconciliationClaims[0]).toMatchObject({
      intentId: claim.intentId,
      attempt: 8,
      reconciliationOnly: true,
      idempotencyKey: "scheduler-crash-loop-001",
    });

    const blocked = await runInDurableObject(queue, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, attempt_count, lease_token, lease_until_ms, last_error_code, " +
        "scheduler_assertion, directory_receipt, expected_json, grant_token, grant_expires_at, " +
        "idempotency_key, input_hash, task_json " +
        "FROM platform_admission_intents WHERE intent_id=?",
        claim.intentId,
      ).one(),
    );
    expect(blocked).toMatchObject({
      status: "PROCESSING",
      attempt_count: 8,
      last_error_code: "SCHEDULER_ATTEMPTS_EXHAUSTED",
      scheduler_assertion: null,
      directory_receipt: null,
      expected_json: null,
      grant_token: null,
      grant_expires_at: null,
      idempotency_key: "scheduler-crash-loop-001",
    });
    expect(blocked.lease_token).toBe(reconciliationClaims[0].leaseToken);
    expect(blocked.lease_until_ms).toBeGreaterThan(afterEighthCrash);
    expect(blocked.input_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(blocked.task_json)).toMatchObject({ taskId: "task-scheduler-queue-001" });
  });

  it("backs off retryable failures and preserves exhausted intent identity for reconciliation", async () => {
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
    expect(blocked.status).toBe("RECONCILIATION_REQUIRED");
    expect(blocked.attempt_count).toBe(8);
    expect(blocked.last_error_code).toBe("SCHEDULER_DEPENDENCY_UNAVAILABLE");
    const reconciliationClaims = await queue.claimBatch(Date.now() + 86_400_000, 10, 60_000);
    expect(reconciliationClaims).toHaveLength(1);
    expect(reconciliationClaims[0]).toMatchObject({
      intentId: claim.intentId,
      attempt: 8,
      reconciliationOnly: true,
      idempotencyKey: "scheduler-bounded-retry-001",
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


  it("rejects every mutation from an expired lease before another claimant reclaims it", async () => {
    const operations = ["storeDirectoryProof", "storeGrant", "complete", "release"];
    for (const operation of operations) {
      const queue = queueFor("expired-without-reclaim-" + operation);
      const accepted = await queue.enqueueIntent(await intent(
        "scheduler-expired-without-reclaim-" + operation,
        task("task-expired-without-reclaim-" + operation),
      ));
      const claim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
      expect(accepted.accepted).toBe(true);
      expect(claim).toBeTruthy();

      const proofState = {
        admissionId: "admission-expired-lease-" + operation,
        expected: { tenantId: TENANT, projectId: PROJECT },
        schedulerAssertion: "psa1.scheduler.payload.signature",
        directoryReceipt: "pdr1.directory.payload.signature",
      };
      if (operation !== "storeDirectoryProof") {
        expect(await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, proofState)).toBe(true);
      }
      await runInDurableObject(queue, instance => {
        instance.ctx.storage.sql.exec(
          "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
          Date.now() - 1, claim.intentId, claim.leaseToken,
        );
      });

      let result;
      if (operation === "storeDirectoryProof") {
        result = await queue.storeDirectoryProof(claim.intentId, claim.leaseToken, proofState);
      } else if (operation === "storeGrant") {
        result = await queue.storeGrant(
          claim.intentId, claim.leaseToken, "ad1.platform.payload.signature", 1_900_000_000,
        );
      } else if (operation === "complete") {
        result = await queue.complete(claim.intentId, claim.leaseToken, { created: true });
      } else {
        result = await queue.release(claim.intentId, claim.leaseToken, {
          retryable: true,
          code: "SCHEDULER_RETRY",
        });
      }
      expect(result, operation).toBe(false);

      const row = await runInDurableObject(queue, instance =>
        instance.ctx.storage.sql.exec(
          "SELECT status, lease_token, lease_until_ms, grant_token, result_json " +
          "FROM platform_admission_intents WHERE intent_id=?",
          claim.intentId,
        ).one(),
      );
      expect(row.status, operation).toBe("PROCESSING");
      expect(row.lease_token, operation).toBe(claim.leaseToken);
      expect(row.lease_until_ms, operation).toBeLessThan(Date.now());
      if (operation === "storeGrant" || operation === "complete" || operation === "release") {
        expect(row.grant_token, operation).toBeNull();
      }
      if (operation === "complete") expect(row.result_json).toBeNull();
    }
  });

  it("reconciles a committed Task after Membership revocation, Grant expiry, and Scheduler attempt exhaustion", async () => {
    const taskValue = task("task-cross-do-policy-" + crypto.randomUUID());
    const idempotencyKey = "idem-cross-do-policy-" + crypto.randomUUID();
    const queuedIntent = await intent(idempotencyKey, taskValue);
    const now = Date.now();
    const taskDigest = await taskAdmissionDigest(taskValue);
    const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
    const resourceDigest = await digest(canonical({ taskId: taskValue.taskId, taskDigest, inputHash: queuedIntent.inputHash }));
    const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    delete privateJwk.alg; delete publicJwk.alg; delete publicJwk.d;
    const claims = {
      principalId: PRINCIPAL, tenantId: taskValue.tenantId, projectId: taskValue.projectId, taskId: taskValue.taskId,
      taskDigest, idempotencyKeyDigest, inputHash: queuedIntent.inputHash,
      membershipId: "membership-cross-do-policy", membershipVersion: 1, policyScopeEpoch: 1,
      policyRuleVersion: 1, policyRuleResourceDigest: "*", policyDecisionId: "decision-cross-do-policy",
      action: "task.create", resourceDigest, admissionId: "admission-cross-do-policy-" + crypto.randomUUID(),
      signerKeysetVersion: 1, jti: "admission-jti-cross-do-policy-" + crypto.randomUUID(),
      issuedAt: Math.floor(now / 1000), expiresAt: Math.floor(now / 1000) + 300,
    };
    const proofs = await createPlatformAdmissionProofFixture(claims, now);
    claims.requestDigest = proofs.requestDigest;
    claims.schedulerAssertionDigest = proofs.schedulerAssertionDigest;
    claims.directoryReceiptDigest = proofs.directoryReceiptDigest;
    const grant = await createTaskAdmissionGrant(JSON.stringify({ test: privateJwk }), "test", claims, proofs);
    // Use the TenantDirectory revocation protocol's tenant-scoped Ledger identity.
    const ledger = env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName("platform-task-admission-global-v1"));
    const queueName = "cross-do-policy-" + crypto.randomUUID();
    const queueBinding = {
      idFromName: () => env.ADMISSION_INTENT_QUEUE.idFromName("scheduler-intent-test-" + queueName),
      get: id => env.ADMISSION_INTENT_QUEUE.get(id),
    };
    const queue = queueBinding.get(queueBinding.idFromName());
    const workerKeys = JSON.stringify({ test: "f".repeat(64) });
    await runInDurableObject(ledger, instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = JSON.stringify({ test: publicJwk });
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = JSON.stringify({ test: { status: "active" } });
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "1";
    });
    const accepted = await queue.enqueueIntent(queuedIntent);
    expect(accepted).toMatchObject({ accepted: true, replayed: false, status: "PENDING" });
    const firstClaim = (await queue.claimBatch(Date.now(), 1, 60_000))[0];
    expect(firstClaim).toMatchObject({ intentId: accepted.intentId, attempt: 1 });
    expect(await queue.storeDirectoryProof(firstClaim.intentId, firstClaim.leaseToken, {
      admissionId: claims.admissionId, expected: { tenantId: taskValue.tenantId, projectId: taskValue.projectId },
      schedulerAssertion: "psa1.scheduler.payload.signature", directoryReceipt: "pdr1.directory.payload.signature",
    })).toBe(true);
    expect(await queue.storeGrant(firstClaim.intentId, firstClaim.leaseToken, grant, claims.expiresAt)).toBe(true);
    // Model an accepted 4-second backward wall-clock shift: Task Admission
    // has already advanced the issuer high-water mark within the 5-second
    // tolerance, so revocation must order its fence after that same marker.
    const simulatedAdmissionClock = Date.now() + 4_000;
    await runInDurableObject(ledger, instance => instance.ctx.storage.sql.exec(
      "INSERT INTO orchestrator_ledger_clock (clock_domain, last_seen_ms) VALUES (?, ?)",
      "worker:orchestrator-scheduler",
      simulatedAdmissionClock,
    ));
    const createAssertion = await createScheduledWorkerAssertion(workerKeys, "test", {
      subject: "orchestrator-scheduler", role: "system", operation: "createTask", nowMs: Date.now(),
    });
    const created = await runInDurableObject(ledger, instance => instance.createTask({
      task: taskValue, idempotencyKey, inputHash: queuedIntent.inputHash, now: Date.now(),
      workerId: "orchestrator-scheduler", workerAssertion: createAssertion, admissionGrant: grant,
    }));
    expect(created.created).toBe(true);
    const transitionKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const transitionPublicKey = encodeBase64Url(new Uint8Array(
      await crypto.subtle.exportKey("raw", transitionKeyPair.publicKey),
    ));
    const transitionNowSeconds = Math.floor(Date.now() / 1000);
    await runInDurableObject(ledger, instance => {
      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = JSON.stringify({
        "transition-key-1": {
          notAfter: transitionNowSeconds + 3600,
          notBefore: transitionNowSeconds - 60,
          publicKey: transitionPublicKey,
          purpose: "tenant-authorization-transition",
          status: "ACTIVE",
        },
      });
    });
    const transitionClaims = {
      aud: "orchestrator-ledger",
      exp: transitionNowSeconds + 45,
      iat: transitionNowSeconds,
      iss: "tenant-directory-authorization",
      jti: "revocation-transition-jti-" + crypto.randomUUID(),
      membershipId: claims.membershipId,
      nextAuthorizationEpoch: 1,
      nextMembershipVersion: 2,
      op: "revokeMembership",
      previousAuthorizationEpoch: 0,
      previousMembershipVersion: 1,
      principalId: PRINCIPAL,
      tenantId: taskValue.tenantId,
      transitionId: "revocation-transition-" + crypto.randomUUID(),
      v: 1,
    };
    const transitionPayload = encodeBase64Url(new TextEncoder().encode(canonical(transitionClaims)));
    const transitionSigningInput = "t1.transition-key-1." + transitionPayload;
    const transitionSignature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" },
      transitionKeyPair.privateKey,
      new TextEncoder().encode(transitionSigningInput),
    ));
    const transitionAssertion = transitionSigningInput + "." + encodeBase64Url(transitionSignature);
    const revocation = await runInDurableObject(ledger, instance =>
      instance.applyMembershipRevocationFence({ transitionAssertion, now: Date.now() }),
    );
    expect(revocation).toMatchObject({
      applied: true,
      replay: false,
      transitionId: transitionClaims.transitionId,
    });
    const persistedAdmissionEvidence = await runInDurableObject(ledger, instance => ({
      task: instance.ctx.storage.sql.exec(
        "SELECT task_id, tenant_id, project_id, input_hash FROM orchestrator_tasks WHERE task_id=?",
        taskValue.taskId,
      ).toArray(),
      receipt: instance.ctx.storage.sql.exec(
        "SELECT task_id, tenant_id, project_id, principal_id, task_digest, idempotency_key_digest, input_hash, created_at, grant_digest " +
        "FROM orchestrator_task_admission_receipts WHERE task_id=?",
        taskValue.taskId,
      ).toArray(),
      outbox: instance.ctx.storage.sql.exec(
        "SELECT event_id, task_id, event_type, idempotency_key, payload_json FROM orchestrator_outbox_events WHERE task_id=?",
        taskValue.taskId,
      ).toArray(),
    }));
    expect(persistedAdmissionEvidence.task).toEqual([{
      task_id: taskValue.taskId,
      tenant_id: taskValue.tenantId,
      project_id: taskValue.projectId,
      input_hash: queuedIntent.inputHash,
    }]);
    expect(persistedAdmissionEvidence.receipt).toHaveLength(1);
    expect(persistedAdmissionEvidence.outbox).toHaveLength(1);
    const persistedRevocationEvidence = await runInDurableObject(ledger, instance => ({
      receipt: instance.getMembershipRevocationReceipt({ transitionId: transitionClaims.transitionId }),
      fence: instance.ctx.storage.sql.exec(
        "SELECT updated_at FROM orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        taskValue.tenantId,
        claims.membershipId,
      ).one(),
    }));
    expect(persistedRevocationEvidence.receipt).toMatchObject({
      found: true,
      receipt: { committedAt: revocation.receipt.committedAt },
    });
    expect(revocation.receipt.committedAt).toBe(persistedRevocationEvidence.fence.updated_at);
    expect(revocation.receipt.committedAt).toBeGreaterThan(persistedAdmissionEvidence.receipt[0].created_at);
    const reconciliationIdentity = {
      taskId: taskValue.taskId,
      tenantId: taskValue.tenantId,
      projectId: taskValue.projectId,
      principalId: PRINCIPAL,
      idempotencyKeyDigest,
      inputHash: queuedIntent.inputHash,
      taskDigest,
    };
    const reconciliationRequestDigest = await digest(canonical(reconciliationIdentity));
    const directReconciliationAssertion = await createScheduledWorkerAssertion(workerKeys, "test", {
      subject: "orchestrator-scheduler",
      role: "system",
      operation: "reconcileTaskAdmission",
      requestDigest: reconciliationRequestDigest,
      nowMs: Date.now(),
    });
    const directReconciliation = await runInDurableObject(ledger, instance =>
      instance.reconcileTaskAdmission({
        ...reconciliationIdentity,
        workerId: "orchestrator-scheduler",
        workerAssertion: directReconciliationAssertion,
      }),
    );
    expect(directReconciliation).toMatchObject({
      found: true,
      taskId: taskValue.taskId,
      admissionId: claims.admissionId,
    });
    const deniedAssertion = await createScheduledWorkerAssertion(workerKeys, "test", {
      subject: "orchestrator-scheduler", role: "system", operation: "createTask", nowMs: Date.now(),
    });
    const deniedReplay = await runInDurableObject(ledger, instance => instance.createTask({
      task: taskValue, idempotencyKey, inputHash: queuedIntent.inputHash, now: Date.now(),
      workerId: "orchestrator-scheduler", workerAssertion: deniedAssertion, admissionGrant: grant,
    }));
    expect(deniedReplay).toEqual({ created: false, reason: "TASK_ADMISSION_MEMBERSHIP_REVOKED" });
    await runInDurableObject(queue, instance => instance.ctx.storage.sql.exec(
      "UPDATE platform_admission_intents SET attempt_count=8, grant_expires_at=?, lease_until_ms=? " +
      "WHERE intent_id=? AND status='PROCESSING' AND lease_token=?",
      Math.floor(Date.now() / 1000) - 1, Date.now() - 1, accepted.intentId, firstClaim.leaseToken,
    ));
    const schedulerEnv = {
      ADMISSION_INTENT_QUEUE: queueBinding, ORCHESTRATOR_LEDGER: env.ORCHESTRATOR_LEDGER,
      LEDGER_WORKER_ASSERTION_KEYS: workerKeys, LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    };
    await schedulerWorker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, schedulerEnv);
    const terminal = await runInDurableObject(queue, instance => instance.ctx.storage.sql.exec(
      "SELECT status, attempt_count, result_json, idempotency_key, input_hash, task_json " +
      "FROM platform_admission_intents WHERE intent_id=?", accepted.intentId,
    ).one());
    expect(terminal.status).toBe("COMPLETED");
    expect(terminal.attempt_count).toBe(8);
    expect(terminal.idempotency_key).toBe("");
    expect(terminal.input_hash).toBe("");
    expect(JSON.parse(terminal.task_json)).toEqual({});
    expect(JSON.parse(terminal.result_json)).toMatchObject({
      taskId: taskValue.taskId, tenantId: taskValue.tenantId, projectId: taskValue.projectId,
      created: false, replay: true, reconciled: true, admissionId: claims.admissionId,
    });
    const counts = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count),
      receipts: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count),
      outbox: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events").one().count),
      candidates: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_claim_candidates").one().count),
      assertions: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions").one().count),
    }));
    expect(counts).toEqual({ tasks: 1, receipts: 1, outbox: 1, candidates: 0, assertions: 1 });
    const mismatchIdentity = {
      taskId: taskValue.taskId, tenantId: taskValue.tenantId, projectId: taskValue.projectId, principalId: PRINCIPAL,
      idempotencyKeyDigest, inputHash: "0".repeat(64), taskDigest,
    };
    const mismatchRequestDigest = await digest(canonical(mismatchIdentity));
    const mismatchAssertion = await createScheduledWorkerAssertion(workerKeys, "test", {
      subject: "orchestrator-scheduler", role: "system", operation: "reconcileTaskAdmission",
      requestDigest: mismatchRequestDigest, nowMs: Date.now(),
    });
    const mismatch = await runInDurableObject(ledger, instance => instance.reconcileTaskAdmission({
      ...mismatchIdentity, workerId: "orchestrator-scheduler", workerAssertion: mismatchAssertion,
    }));
    expect(mismatch).toEqual({ found: false, conflict: true, reason: "TASK_ADMISSION_RECONCILIATION_IDENTITY_MISMATCH" });
  });

});
