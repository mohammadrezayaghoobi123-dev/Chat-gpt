import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createPlatformAdmissionProofFixture } from "../test/platform-admission-proof-fixture.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import {
  admissionTextDigest,
  taskAdmissionGrantDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../orchestrator-admission.js";

const WORKER_KEYS = JSON.stringify({ test: "f".repeat(64) });

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function applyMembershipRevocation(instance, fixture, principalId = fixture.claims.principalId) {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const publicKey = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));
  instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = canonicalJson({
    "admission-revocation-test-key": {
      notAfter: nowSeconds + 3600,
      notBefore: nowSeconds - 60,
      publicKey,
      purpose: "tenant-authorization-transition",
      status: "ACTIVE",
    },
  });
  const transition = {
    aud: "orchestrator-ledger",
    exp: nowSeconds + 45,
    iat: nowSeconds,
    iss: "tenant-directory-authorization",
    jti: "admission-revocation-jti-" + crypto.randomUUID(),
    membershipId: fixture.claims.membershipId,
    nextAuthorizationEpoch: 1,
    nextMembershipVersion: fixture.claims.membershipVersion + 1,
    op: "revokeMembership",
    previousAuthorizationEpoch: 0,
    previousMembershipVersion: fixture.claims.membershipVersion,
    principalId,
    tenantId: fixture.task.tenantId,
    transitionId: "admission-revocation-" + crypto.randomUUID(),
    v: 1,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(transition)));
  const signedInput = `t1.admission-revocation-test-key.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(signedInput),
  ));
  const transitionAssertion = `${signedInput}.${encodeBase64Url(signature)}`;
  return instance.applyMembershipRevocationFence({ transitionAssertion, now: Date.now() });
}

let admissionKeyPairPromise;

async function getAdmissionKeyPair() {
  if (!admissionKeyPairPromise) {
    admissionKeyPairPromise = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      delete privateJwk.alg;
      delete publicJwk.alg;
      delete publicJwk.d;
      return { privateJwk, publicJwk };
    })();
  }
  return admissionKeyPairPromise;
}

async function makeAdmissionFixture({ suffix = crypto.randomUUID(), taskId, tenantId, projectId,
  idempotencyKey, inputHash, admissionId, jti, action = "task.create", resourceDigest,
  signerKeysetVersion = 1, task: taskOverride, principalId } = {}) {
  const now = Date.now();
  const issuedAt = Math.floor(now / 1000);
  const { privateJwk, publicJwk } = await getAdmissionKeyPair();
  const privateKeys = JSON.stringify({ test: privateJwk });
  const publicKeys = JSON.stringify({ test: publicJwk });
  const task = taskOverride ?? {
    taskId: taskId ?? "task-admission-" + suffix,
    tenantId: tenantId ?? "tenant-admission-" + suffix,
    projectId: projectId ?? "project-admission-" + suffix,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "worker-admission-" + suffix,
    agentRound: 0,
  };
  const idempotency = idempotencyKey ?? "idempotency-admission-" + suffix;
  const hash = inputHash ?? "a".repeat(64);
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKeyDigest = await admissionTextDigest(idempotency);
  const claims = {
    principalId: principalId ?? "principal-admission-" + suffix,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash: hash,
    membershipId: "membership-admission-" + suffix,
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-decision-" + suffix,
    ...(action ? { action, resourceDigest: resourceDigest ?? taskDigest } : {}),
    admissionId: admissionId ?? "admission-" + suffix,
    signerKeysetVersion,
    jti: jti ?? "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 60,
  };
  const admissionProofs = await createPlatformAdmissionProofFixture(claims, now);
  claims.requestDigest = admissionProofs.requestDigest;
  claims.schedulerAssertionDigest = admissionProofs.schedulerAssertionDigest;
  claims.directoryReceiptDigest = admissionProofs.directoryReceiptDigest;
  const grant = await createTaskAdmissionGrant(privateKeys, "test", claims, admissionProofs);
  return {
    now,
    task,
    idempotencyKey: idempotency,
    inputHash: hash,
    publicKeys,
    keyStatus: JSON.stringify({ test: { status: "active" } }),
    keysetVersion: "1",
    grant,
    claims,
    digest: await taskAdmissionGrantDigest(grant),
  };
}

async function addActiveAdmissionKey(fixture, testStatus) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const keys = JSON.parse(fixture.publicKeys);
  keys.active = publicJwk;
  return {
    publicKeys: JSON.stringify(keys),
    keyStatus: JSON.stringify({
      test: testStatus,
      active: { status: "active" },
    }),
  };
}

function configureAdmissionEnvironment(instance, fixture) {
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = fixture.keyStatus;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = fixture.keysetVersion;
}

async function workerAssertion(now) {
  return createScheduledWorkerAssertion(WORKER_KEYS, "test", {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
}

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function createTask(instance, fixture, overrides = {}) {
  const now = overrides.now ?? Date.now();
  return instance.createTask({
    task: overrides.task ?? fixture.task,
    idempotencyKey: overrides.idempotencyKey ?? fixture.idempotencyKey,
    inputHash: overrides.inputHash ?? fixture.inputHash,
    now,
    workerId: "orchestrator-scheduler",
    workerAssertion: overrides.workerAssertion ?? await workerAssertion(now),
    ...(overrides.withoutGrant ? {} : { admissionGrant: overrides.grant ?? fixture.grant }),
  });
}


function insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now }) {
  const task = {
    taskId, tenantId, projectId, state: "SCHEDULED", version: 1,
    createdAt: now, updatedAt: now, executorId: workerId, agentRound: 0,
  };
  const sql = instance.ctx.storage.sql;
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    taskId, "legacy-idempotency-" + taskId, "f".repeat(64), task.state, task.version,
    JSON.stringify(task), task.createdAt, task.updatedAt, tenantId, projectId,
  );
  sql.exec(
    "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?)",
    taskId, workerId, now, tenantId, projectId,
  );
  return task;
}

function tableCount(instance, table) {
  return Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM " + table).one().count);
}

describe("OrchestratorLedger atomic Task Admission boundary", () => {
  it("rejects legacy scheduler Task creation without an Admission Grant before consuming the assertion or writing state", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-required-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const before = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      };
      const result = await createTask(instance, fixture, { withoutGrant: true });
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_REQUIRED" });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      }).toEqual(before);
    });
  });


  it("fails closed when the Admission public-key ring is absent without consuming the Scheduler assertion", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-public-key-missing-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = "";
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = "";
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "1";
      const result = await createTask(instance, fixture);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("verifies the exact signed Task, tenant, project, idempotency, and input hashes before admission", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-substitution-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const mutations = [
        { task: { ...fixture.task, tenantId: "tenant-foreign" } },
        { task: { ...fixture.task, projectId: "project-foreign" } },
        { task: { ...fixture.task, taskId: "task-foreign" } },
        { inputHash: "b".repeat(64) },
        { idempotencyKey: "foreign-idempotency-key" },
      ];
      for (const mutation of mutations) {
        const result = await createTask(instance, fixture, mutation);
        expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
      }
      const parts = fixture.grant.split(".");
      parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
      expect(await createTask(instance, fixture, { grant: parts.join(".") }))
        .toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
    });
  });


  it("rejects a revoked Membership Grant before consuming the Scheduler assertion or writing Task state", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-revoked-membership-new-task-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const revoked = await applyMembershipRevocation(instance, fixture);
      expect(revoked).toMatchObject({ applied: true, replay: false });
      const before = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
        keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
      };
      const result = await createTask(instance, fixture);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_MEMBERSHIP_REVOKED" });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
        keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
      }).toEqual(before);
    });
  });

  it("rejects an Admission Grant replay after its Membership is revoked", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-revoked-membership-replay-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      expect((await createTask(instance, fixture)).created).toBe(true);
      const revoked = await applyMembershipRevocation(instance, fixture);
      expect(revoked.applied).toBe(true);
      const before = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
        keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
      };
      const replay = await createTask(instance, fixture);
      expect(replay).toEqual({ created: false, reason: "TASK_ADMISSION_MEMBERSHIP_REVOKED" });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
        keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
      }).toEqual(before);
    });
  });

  it("rejects a Membership Fence whose principal does not match the Admission Grant", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-membership-principal-mismatch-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const revoked = await applyMembershipRevocation(
        instance, fixture, "different-principal-" + crypto.randomUUID(),
      );
      expect(revoked.applied).toBe(true);
      const beforeAssertions = tableCount(instance, "orchestrator_consumed_assertions");
      const result = await createTask(instance, fixture);
      expect(result).toEqual({
        created: false,
        reason: "TASK_ADMISSION_MEMBERSHIP_SCOPE_MISMATCH",
      });
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(beforeAssertions);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
    });
  });

  it("stores an immutable one-time Admission Receipt with the Task and returns only a verified replay", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-valid-replay-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const first = await createTask(instance, fixture);
      expect(first).toMatchObject({
        created: true,
        admissionReceipt: {
          admissionId: fixture.claims.admissionId,
          jti: fixture.claims.jti,
          taskDigest: fixture.claims.taskDigest,
        },
      });
      expect(first.outbox).toMatchObject({
        enqueued: true,
        event: { eventType: "task.admitted" },
      });
      const replay = await createTask(instance, fixture, { now: Date.now() });
      expect(replay).toMatchObject({
        created: false,
        replay: true,
        admissionReceipt: {
          admissionId: fixture.claims.admissionId,
          jti: fixture.claims.jti,
        },
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(2);

      const receipt = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        fixture.claims.admissionId,
      ).toArray()[0];
      expect(receipt).toMatchObject({
        jti: fixture.claims.jti,
        tenant_id: fixture.task.tenantId,
        project_id: fixture.task.projectId,
        principal_id: fixture.claims.principalId,
        task_digest: fixture.claims.taskDigest,
        idempotency_key_digest: fixture.claims.idempotencyKeyDigest,
        input_hash: fixture.inputHash,
        grant_digest: fixture.digest,
      });
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET grant_digest = ? WHERE admission_id = ?",
        "0".repeat(64), fixture.claims.admissionId,
      )).toThrow();
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        fixture.claims.admissionId,
      )).toThrow();
    });
  });


  it("reconciles a committed Ledger Task after Scheduler lease expiry without creating a duplicate", async () => {
    const now = Date.now();
    const task = {
      taskId: "task-cross-do-reconcile-" + crypto.randomUUID(),
      tenantId: "tenant-cross-do-reconcile",
      projectId: "project-cross-do-reconcile",
      state: "RECEIVED",
      version: 1,
      createdAt: now,
      updatedAt: now,
      executorId: "unassigned",
      agentRound: 0,
      title: "Cross Durable Object reconciliation",
      description: "Prove idempotent Ledger replay after the queue loses its completion write",
    };
    const idempotencyKey = "idem-cross-do-reconcile-" + crypto.randomUUID();
    const inputHash = Array.from(new Uint8Array(await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(canonicalJson({
        version: 1,
        principalId: "service:shared-mcp-bearer",
        idempotencyKey,
        task: {
          taskId: task.taskId,
          tenantId: task.tenantId,
          projectId: task.projectId,
          state: task.state,
          version: task.version,
          executorId: task.executorId,
          agentRound: task.agentRound,
          title: task.title,
          description: task.description,
        },
      })),
    )), byte => byte.toString(16).padStart(2, "0")).join("");
    const fixture = await makeAdmissionFixture({
      task,
      principalId: "service:shared-mcp-bearer",
      idempotencyKey,
      inputHash,
    });
    const ledger = ledgerFor("admission-cross-do-reconcile-" + crypto.randomUUID());
    const queue = env.ADMISSION_INTENT_QUEUE.get(
      env.ADMISSION_INTENT_QUEUE.idFromName("admission-cross-do-reconcile-" + crypto.randomUUID()),
    );

    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const accepted = await queue.enqueueIntent({
        principalId: "service:shared-mcp-bearer",
        tenantId: task.tenantId,
        projectId: task.projectId,
        task,
        idempotencyKey,
        inputHash,
      });
      expect(accepted).toMatchObject({ accepted: true, replayed: false, status: "PENDING" });

      const firstClaim = (await queue.claimBatch(Date.now(), 1, 5_000))[0];
      expect(firstClaim).toMatchObject({ intentId: accepted.intentId, attempt: 1 });
      const proofState = {
        admissionId: fixture.claims.admissionId,
        expected: { tenantId: task.tenantId, projectId: task.projectId },
        schedulerAssertion: "psa1.scheduler.payload.signature",
        directoryReceipt: "pdr1.directory.payload.signature",
      };
      expect(await queue.storeDirectoryProof(firstClaim.intentId, firstClaim.leaseToken, proofState)).toBe(true);
      expect(await queue.storeGrant(
        firstClaim.intentId, firstClaim.leaseToken, fixture.grant, fixture.claims.expiresAt,
      )).toBe(true);

      const first = await createTask(instance, fixture);
      expect(first.created).toBe(true);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);

      await runInDurableObject(queue, queueInstance => {
        queueInstance.ctx.storage.sql.exec(
          "UPDATE platform_admission_intents SET lease_until_ms=? WHERE intent_id=? AND lease_token=?",
          Date.now() - 1, firstClaim.intentId, firstClaim.leaseToken,
        );
      });
      expect(await queue.complete(firstClaim.intentId, firstClaim.leaseToken, {
        taskId: task.taskId,
        created: true,
      })).toBe(false);

      const secondClaim = (await queue.claimBatch(Date.now() + 10, 1, 5_000))[0];
      expect(secondClaim).toMatchObject({
        intentId: accepted.intentId,
        attempt: 2,
        grant: fixture.grant,
      });
      const replay = await createTask(instance, fixture);
      expect(replay).toMatchObject({ created: false, replay: true });
      expect(await queue.complete(secondClaim.intentId, secondClaim.leaseToken, {
        taskId: task.taskId,
        created: false,
        replay: true,
      })).toBe(true);

      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(2);
      const queueState = await runInDurableObject(queue, queueInstance =>
        queueInstance.ctx.storage.sql.exec(
          "SELECT status, result_json FROM platform_admission_intents WHERE intent_id=?",
          accepted.intentId,
        ).one(),
      );
      expect(queueState.status).toBe("COMPLETED");
      expect(JSON.parse(queueState.result_json)).toMatchObject({
        taskId: task.taskId,
        created: false,
        replay: true,
      });
    });
  });

  it("binds the Admission Receipt to the exact project action and resource digest", async () => {
    const fixture = await makeAdmissionFixture({ action: "task.create" });
    const ledger = ledgerFor("admission-policy-scope-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);

      const result = await createTask(instance, fixture);
      expect(result).toMatchObject({
        created: true,
        admissionReceipt: {
          action: "task.create",
          resourceDigest: fixture.claims.resourceDigest,
        },
      });
      const stored = instance.ctx.storage.sql.exec(
        "SELECT action, resource_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).toArray()[0];
      expect(stored).toEqual({
        action: "task.create",
        resource_digest: fixture.claims.resourceDigest,
      });
    });
  });

  it("rejects a grant that expires between signature verification and the transaction commit", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-expiry-fence-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const proof = await workerAssertion(fixture.now);
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce((fixture.claims.expiresAt - 1) * 1000)
        .mockReturnValueOnce(fixture.claims.expiresAt * 1000);
      let result;
      try {
        result = await createTask(instance, fixture, {
          now: fixture.now,
          workerAssertion: proof,
        });
      } finally {
        clock.mockRestore();
      }
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_EXPIRED" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("rolls back Task, Receipt, Outbox, Claim Candidate, and one-time assertion together on persistence failure", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-atomic-rollback-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      instance.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          task_digest TEXT NOT NULL,
          idempotency_key_digest TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL,
          policy_scope_epoch INTEGER NOT NULL,
          policy_rule_version INTEGER NOT NULL,
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER reject_admission_receipt BEFORE INSERT ON orchestrator_task_admission_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_ADMISSION_RECEIPT_ABORT'); END",
      );
      const proof = await workerAssertion(fixture.now);
      await expect(createTask(instance, fixture, {
        now: fixture.now,
        workerAssertion: proof,
      })).rejects.toThrow();
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      instance.ctx.storage.sql.exec("DROP TRIGGER reject_admission_receipt");
    });
  });

  it("rejects a revoked Signer key before consuming the Scheduler assertion or mutating Ledger state", async () => {
    const fixture = await makeAdmissionFixture();
    const rotated = await addActiveAdmissionKey(fixture, { status: "revoked", revokedAt: Date.now() });
    const ledger = ledgerFor("admission-revoked-key-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = rotated.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = rotated.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "2";
      const before = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      };
      const result = await createTask(instance, fixture);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      }).toEqual(before);
    });
  });

  it("accepts a verify-only Grant key only within its explicit grace deadline", async () => {
    const fixture = await makeAdmissionFixture();
    const rotated = await addActiveAdmissionKey(fixture, {
      status: "verify_only",
      verifyOnlyUntil: Date.now() + 60_000,
    });
    const ledger = ledgerFor("admission-verify-only-key-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = rotated.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = rotated.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "2";
      const result = await createTask(instance, fixture);
      expect(result.created).toBe(true);
      expect(result.admissionReceipt.signerKeysetVersion).toBe(1);
    });
  });

  it("rejects a verify-only Grant key after its grace deadline without partial state", async () => {
    const fixture = await makeAdmissionFixture();
    const rotated = await addActiveAdmissionKey(fixture, {
      status: "verify_only",
      verifyOnlyUntil: Date.now() - 1,
    });
    const ledger = ledgerFor("admission-expired-verify-only-key-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = rotated.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = rotated.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "2";
      const result = await createTask(instance, fixture);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("rejects a verify-only Grant whose grace expires during asynchronous signature verification", async () => {
    const fixture = await makeAdmissionFixture();
    const rotated = await addActiveAdmissionKey(fixture, {
      status: "verify_only",
      verifyOnlyUntil: Date.now() + 60_000,
    });
    const graceDeadline = Date.now() + 750;
    const statusSet = JSON.parse(rotated.keyStatus);
    statusSet.test.verifyOnlyUntil = graceDeadline;
    rotated.keyStatus = JSON.stringify(statusSet);
    const signaturePart = fixture.grant.split(".")[3];
    const normalizedSignature = signaturePart.replace(/-/g, "+").replace(/_/g, "/");
    const signatureBinary = atob(
      normalizedSignature + "=".repeat((4 - normalizedSignature.length % 4) % 4),
    );
    const targetSignature = Uint8Array.from(
      signatureBinary,
      character => character.charCodeAt(0),
    );
    const originalVerify = crypto.subtle.verify.bind(crypto.subtle);
    let delayed = false;
    const verify = vi.spyOn(crypto.subtle, "verify").mockImplementation(async (
      algorithm, key, signature, data,
    ) => {
      const isAdmissionGrantSignature = signature instanceof Uint8Array &&
        signature.length === targetSignature.length &&
        signature.every((byte, index) => byte === targetSignature[index]);
      const valid = await originalVerify(algorithm, key, signature, data);
      if (isAdmissionGrantSignature && !delayed) {
        delayed = true;
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
      return valid;
    });
    const ledger = ledgerFor("admission-verify-only-commit-expiry-" + crypto.randomUUID());

    try {
      await runInDurableObject(ledger, async instance => {
        configureAdmissionEnvironment(instance, {
          ...fixture,
          publicKeys: rotated.publicKeys,
          keyStatus: rotated.keyStatus,
          keysetVersion: "2",
        });

        const result = await createTask(instance, fixture);
        expect(delayed).toBe(true);
        expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
        expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
        expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
        expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
        expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
        expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
        expect(tableCount(instance, "orchestrator_admission_keyset_state")).toBe(0);
      });
    } finally {
      verify.mockRestore();
    }
  });

  it("rechecks verify-only key grace after transactional writes and rolls back before commit", async () => {
    const fixture = await makeAdmissionFixture();
    const rotated = await addActiveAdmissionKey(fixture, {
      status: "verify_only",
      verifyOnlyUntil: Date.now() + 60_000,
    });
    const graceDeadline = Date.now() + 2_500;
    const statusSet = JSON.parse(rotated.keyStatus);
    statusSet.test.verifyOnlyUntil = graceDeadline;
    rotated.keyStatus = JSON.stringify(statusSet);
    const ledger = ledgerFor("admission-verify-only-final-commit-expiry-" + crypto.randomUUID());

    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, {
        ...fixture,
        publicKeys: rotated.publicKeys,
        keyStatus: rotated.keyStatus,
        keysetVersion: "2",
      });

      const sql = instance.ctx.storage.sql;
      const originalExec = sql.exec.bind(sql);
      let delayed = false;
      let clock;
      const exec = vi.spyOn(sql, "exec").mockImplementation((statement, ...bindings) => {
        if (!delayed && typeof statement === "string" &&
            /^\s*INSERT INTO orchestrator_tasks\b/i.test(statement)) {
          delayed = true;
          // Advance the clock only after entering the synchronous SQL write
          // path. The spy is restored after createTask returns; no async work
          // or unrelated cryptographic verification observes the new time.
          clock = vi.spyOn(Date, "now").mockReturnValue(graceDeadline + 1);
        }
        return originalExec(statement, ...bindings);
      });

      let result;
      try {
        result = await createTask(instance, fixture);
      } finally {
        exec.mockRestore();
        clock?.mockRestore();
      }

      expect(delayed).toBe(true);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      expect(tableCount(instance, "orchestrator_admission_keyset_state")).toBe(0);
      expect(tableCount(instance, "orchestrator_ledger_clock")).toBe(0);
    });
  });

  it("rejects a grant signed under a keyset version newer than the Ledger trust configuration", async () => {
    const fixture = await makeAdmissionFixture({ signerKeysetVersion: 2 });
    const ledger = ledgerFor("admission-newer-grant-version-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = fixture.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "1";
      const result = await createTask(instance, fixture);
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
    });
  });

  it("rejects Ledger keyset version rollback and same-version fingerprint substitution atomically", async () => {
    const first = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-anti-rollback-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = first.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = first.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "2";
      expect((await createTask(instance, first)).created).toBe(true);

      const second = await makeAdmissionFixture();
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = second.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = second.keyStatus;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "1";
      const beforeRollback = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
      };
      expect(await createTask(instance, second)).toEqual({
        created: false,
        reason: "TASK_ADMISSION_KEYSET_ROLLBACK",
      });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
      }).toEqual(beforeRollback);

      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "2";
      const changed = await addActiveAdmissionKey(first, {
        status: "verify_only",
        verifyOnlyUntil: Date.now() + 60_000,
      });
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = changed.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = changed.keyStatus;
      expect(await createTask(instance, first)).toEqual({
        created: false,
        reason: "TASK_ADMISSION_KEYSET_VERSION_REUSE",
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(beforeRollback.tasks);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(beforeRollback.receipts);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(beforeRollback.outbox);
    });
  });

  it("keeps the immutable Admission Receipt internal and stores no bearer Grant material", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-receipt-internal-projection-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      const sql = instance.ctx.storage.sql;
      const readReceipt = () => sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND principal_id = ? AND task_digest = ? AND idempotency_key_digest = ? AND input_hash = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        fixture.claims.principalId,
        fixture.claims.taskDigest,
        fixture.claims.idempotencyKeyDigest,
        fixture.inputHash,
      ).toArray()[0] ?? null;

      expect(readReceipt()).toBeNull();
      expect((await createTask(instance, fixture)).created).toBe(true);
      const receipt = readReceipt();
      expect(receipt).toMatchObject({
        admission_id: fixture.claims.admissionId,
        jti: fixture.claims.jti,
        task_id: fixture.task.taskId,
        tenant_id: fixture.task.tenantId,
        project_id: fixture.task.projectId,
        principal_id: fixture.claims.principalId,
        task_digest: fixture.claims.taskDigest,
        idempotency_key_digest: fixture.claims.idempotencyKeyDigest,
        input_hash: fixture.inputHash,
        grant_digest: fixture.digest,
      });
      expect(JSON.stringify(receipt)).not.toContain(fixture.grant);
      expect(Object.keys(receipt)).not.toContain("grant");
      expect(typeof instance.getTaskAdmissionReceipt).toBe("undefined");
      expect(sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND principal_id = ? AND task_digest = ? AND idempotency_key_digest = ? AND input_hash = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        fixture.claims.principalId,
        fixture.claims.taskDigest,
        fixture.claims.idempotencyKeyDigest,
        "b".repeat(64),
      ).toArray()).toHaveLength(0);
    });
  });
  it("rejects direct and queue-based claims for legacy Tasks without an Admission Receipt", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-claim-" + suffix;
    const projectId = "project-legacy-claim-" + suffix;
    const workerId = "worker-legacy-claim-" + suffix;
    const taskId = "task-legacy-claim-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("legacy-unadmitted-claim-" + suffix);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);

      const directClaimOperationId = "claim-legacy-direct-" + taskId;
      const directAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation: "claimTask", tenantId, projectId, taskId,
        claimOperationId: directClaimOperationId, nowMs: now,
      });
      const direct = await instance.claimTask({
        tenantId, projectId, workerId, workerAssertion: directAssertion,
        claimOperationId: directClaimOperationId, leaseMs: 30_000, now, taskId,
      });
      expect(direct).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const queueClaimOperationId = "claim-legacy-queue-" + taskId;
      const queueAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation: "claimTask", tenantId, projectId,
        claimOperationId: queueClaimOperationId, nowMs: now,
      });
      const queued = await instance.claimTask({
        tenantId, projectId, workerId, workerAssertion: queueAssertion,
        claimOperationId: queueClaimOperationId, leaseMs: 30_000, now,
      });
      expect(queued).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      expect(tableCount(instance, "orchestrator_execution_leases")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      // A refused legacy candidate may be removed from the claim index, but
      // the Task and lack of an Admission Receipt remain unchanged.
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
    });
  });


  it("rejects all Task-scoped writes for a legacy Task without an Admission Receipt", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-writes-" + suffix;
    const projectId = "project-legacy-writes-" + suffix;
    const workerId = "worker-legacy-writes-" + suffix;
    const taskId = "task-legacy-writes-" + suffix;
    const now = Date.now();
    const leaseGeneration = 5;
    const ledger = ledgerFor("legacy-unadmitted-writes-" + suffix);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, leaseGeneration, now + 60_000, now, tenantId, projectId,
      );
      const assertion = operation => createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation, tenantId, projectId, taskId, nowMs: Date.now(),
      });

      const transition = await instance.transitionTask({
        taskId, tenantId, projectId, expectedVersion: 1, expectedState: "SCHEDULED",
        nextState: "RUNNING", actor: { id: workerId, role: "agent" }, evidence: {},
        now, workerId, workerAssertion: await assertion("transitionTask"), leaseGeneration,
      });
      expect(transition).toEqual({ updated: false, reason: "TASK_ADMISSION_REQUIRED" });

      const message = await instance.recordMessage({
        messageId: "message-legacy-" + suffix, taskId, tenantId, projectId,
        inputHash: "a".repeat(64), envelope: {}, now, workerId,
        workerAssertion: await assertion("recordMessage"),
      });
      expect(message).toEqual({ accepted: false, reason: "TASK_ADMISSION_REQUIRED" });

      const round = await instance.advanceAgentRound({
        taskId, tenantId, projectId, expectedVersion: 1, expectedRound: 0, nextRound: 1,
        workerId, workerAssertion: await assertion("advanceAgentRound"), leaseGeneration, now,
      });
      expect(round).toEqual({ advanced: false, reason: "TASK_ADMISSION_REQUIRED" });

      const renewed = await instance.renewLease({
        taskId, tenantId, projectId, workerId, workerAssertion: await assertion("renewLease"),
        leaseGeneration, leaseMs: 30_000, now,
      });
      expect(renewed).toEqual({ renewed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const released = await instance.releaseLease({
        taskId, tenantId, projectId, workerId, workerAssertion: await assertion("releaseLease"),
        leaseGeneration, now,
      });
      expect(released).toEqual({ released: false, reason: "TASK_ADMISSION_REQUIRED" });

      const outbox = await instance.enqueueOutbox({
        eventId: "event-legacy-" + suffix,
        idempotencyKey: "outbox-legacy-" + suffix,
        taskId, tenantId, projectId, eventType: "task.transitioned",
        payload: { version: 2 }, now, workerId,
        workerAssertion: await assertion("enqueueOutbox"),
      });
      expect(outbox).toEqual({ enqueued: false, reason: "TASK_ADMISSION_REQUIRED" });

      const persistedTask = instance.getTask({ taskId, tenantId, projectId });
      expect(persistedTask).toMatchObject({ taskId, state: "SCHEDULED", version: 1 });
      const persistedLease = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      expect(persistedLease).toEqual({
        worker_id: workerId, lease_generation: leaseGeneration, lease_until: now + 60_000,
      });
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_processed_messages")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("quarantines pre-v15 Claim Candidates without fabricating Admission Receipts during schema migration", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-migration-" + suffix;
    const projectId = "project-legacy-migration-" + suffix;
    const workerId = "worker-legacy-migration-" + suffix;
    const taskId = "task-legacy-migration-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("legacy-unadmitted-migration-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      const oldLeaseGeneration = 7;
      sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, oldLeaseGeneration, now + 60_000, now, tenantId, projectId,
      );
      const oldEventId = "event-legacy-migration-" + suffix;
      sql.exec(
        "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'task.transitioned', ?, 'IN_PROGRESS', 1, ?, 9, ?, ?, ?, ?, ?)",
        oldEventId, "idem-legacy-migration-" + suffix, taskId, JSON.stringify({ version: 1 }),
        "publisher-old", now + 60_000, now, now, tenantId, projectId,
      );

      // Simulate a pre-v15 instance at the exact migration boundary: its old Task
      // and Candidate exist, while the v15 migration marker has not been committed.
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 15");
      instance.ensureSchema();

      expect(tableCount(instance, "orchestrator_schema_migrations")).toBeGreaterThan(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15").one().count).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(instance.getTask({ taskId, tenantId, projectId })).toMatchObject({ taskId, tenantId, projectId });
      const fencedLease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      expect(fencedLease).toEqual({ worker_id: null, lease_generation: oldLeaseGeneration + 1, lease_until: 0 });
      const quarantinedOutbox = sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until " +
          "FROM orchestrator_outbox_events WHERE event_id = ?",
        oldEventId,
      ).one();
      expect(quarantinedOutbox).toEqual({
        status: "PENDING",
        retry_state: "DEAD_LETTER",
        last_error_code: "TASK_ADMISSION_REQUIRED",
        lease_worker_id: null,
        lease_generation: 10,
        lease_until: 0,
      });
      const publisherAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "test", {
        subject: "orchestrator-outbox-publisher", role: "publisher",
        operation: "claimOutbox", nowMs: Date.now(),
      });
      const claim = await instance.claimOutbox({
        workerId: "orchestrator-outbox-publisher",
        workerAssertion: publisherAssertion,
        leaseMs: 30_000,
        now: Date.now(),
      });
      expect(claim).toEqual({ claimed: false, reason: "NO_OUTBOX_AVAILABLE" });
    });
  });


  it("does not repeat the one-time v15 quarantine after the migration marker is committed", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-post-v15-" + suffix;
    const projectId = "project-post-v15-" + suffix;
    const workerId = "worker-post-v15-" + suffix;
    const taskId = "task-post-v15-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("post-v15-migration-idempotency-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, 11, now + 60_000, now, tenantId, projectId,
      );
      const eventId = "event-post-v15-" + suffix;
      sql.exec(
        "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'task.transitioned', ?, 'IN_PROGRESS', 1, ?, 13, ?, ?, ?, ?, ?)",
        eventId, "idem-post-v15-" + suffix, taskId, JSON.stringify({ version: 1 }),
        "publisher-post-v15", now + 60_000, now, now, tenantId, projectId,
      );

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15",
      ).one().count).toBe(1);
      const leaseBefore = sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      const outboxBefore = sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until, updated_at FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).one();
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);

      // Re-entering ensureSchema after v15 is committed must not replay the
      // destructive migration cleanup. Runtime queries still exclude the
      // unadmitted Task and its Outbox event.
      instance.ensureSchema();

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15",
      ).one().count).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual(leaseBefore);
      expect(sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until, updated_at FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).one()).toEqual(outboxBefore);

      const claimNow = Date.now();
      const claimOperationId = "claim-legacy-write-" + taskId;
      const claimAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "claimTask",
        tenantId,
        projectId,
        taskId,
        claimOperationId,
        nowMs: claimNow,
      });
      const directClaim = await instance.claimTask({
        taskId,
        tenantId,
        projectId,
        workerId,
        workerAssertion: claimAssertion,
        claimOperationId,
        leaseMs: 30_000,
        now: claimNow,
      });
      expect(directClaim).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const publisherNow = Date.now();
      const publisherAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "test", {
        subject: "orchestrator-outbox-publisher",
        role: "publisher",
        operation: "claimOutbox",
        nowMs: publisherNow,
      });
      const outboxClaim = await instance.claimOutbox({
        workerId: "orchestrator-outbox-publisher",
        workerAssertion: publisherAssertion,
        leaseMs: 30_000,
        now: publisherNow,
      });
      expect(outboxClaim).toEqual({ claimed: false, reason: "NO_OUTBOX_AVAILABLE" });
    });
  });

  it("adds action/resource columns to legacy v15 receipts without fabricating policy scope", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-v15-receipt-" + suffix;
    const projectId = "project-v15-receipt-" + suffix;
    const taskId = "task-v15-receipt-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("admission-v15-row-preservation-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const task = {
        taskId, tenantId, projectId, state: "SCHEDULED", version: 1,
        createdAt: now, updatedAt: now, executorId: "worker-v15-" + suffix, agentRound: 0,
      };
      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, "v15-client-idem-" + suffix, "a".repeat(64), task.state, task.version,
        JSON.stringify(task), now, now, tenantId, projectId,
      );

      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_delete");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN action");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN resource_digest");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 16");

      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "admission_id, jti, task_id, tenant_id, project_id, principal_id, task_digest, " +
          "idempotency_key_digest, input_hash, membership_id, membership_version, " +
          "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "issued_at, expires_at, key_id, grant_digest, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "admission-v15-" + suffix, "jti-v15-" + suffix, taskId, tenantId, projectId,
        "principal-v15-" + suffix, "b".repeat(64), "c".repeat(64), "a".repeat(64),
        "membership-v15-" + suffix, 1, 1, 1, "*", "decision-v15-" + suffix,
        Math.floor(now / 1000), Math.floor(now / 1000) + 60, "legacy-key",
        "d".repeat(64), now,
      );

      expect(sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
        .toArray().some(column => column.name === "action")).toBe(false);
      instance.ensureSchema();

      const migrated = sql.exec(
        "SELECT action, resource_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        taskId,
      ).one();
      expect(migrated).toEqual({ action: "", resource_digest: "" });
      expect(instance.ping().schemaVersion).toBe(27);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 16",
      ).one().count).toBe(1);
    });
  });


  it("rejects Task admission when Membership revocation commits after Grant verification but before the Ledger transaction", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-revocation-verification-interleave-" + crypto.randomUUID());
    const signaturePart = fixture.grant.split(".")[3];
    const normalizedSignature = signaturePart.replace(/-/g, "+").replace(/_/g, "/");
    const signatureBinary = atob(
      normalizedSignature + "=".repeat((4 - normalizedSignature.length % 4) % 4),
    );
    const targetSignature = Uint8Array.from(
      signatureBinary,
      character => character.charCodeAt(0),
    );
    const originalVerify = crypto.subtle.verify.bind(crypto.subtle);
    let signalVerificationReached;
    let releaseVerification;
    const verificationReached = new Promise(resolve => {
      signalVerificationReached = resolve;
    });
    const verificationRelease = new Promise(resolve => {
      releaseVerification = resolve;
    });
    let delayed = false;
    const verify = vi.spyOn(crypto.subtle, "verify").mockImplementation(async (
      algorithm, key, signature, data,
    ) => {
      const isAdmissionGrantSignature = signature instanceof Uint8Array &&
        signature.length === targetSignature.length &&
        signature.every((byte, index) => byte === targetSignature[index]);
      const valid = await originalVerify(algorithm, key, signature, data);
      if (isAdmissionGrantSignature && !delayed) {
        delayed = true;
        signalVerificationReached();
        await verificationRelease;
      }
      return valid;
    });

    try {
      await runInDurableObject(ledger, async instance => {
        configureAdmissionEnvironment(instance, fixture);
        const pendingAdmission = createTask(instance, fixture);

        // Hold the real, successful Grant verification before createTask can
        // enter its synchronous Ledger transaction.
        await verificationReached;
        const revoked = await applyMembershipRevocation(instance, fixture);
        expect(revoked).toMatchObject({ applied: true, replay: false });

        // The transaction must observe the already-committed durable Fence.
        releaseVerification();
        const result = await pendingAdmission;
        expect(delayed).toBe(true);
        expect(result).toEqual({
          created: false,
          reason: "TASK_ADMISSION_MEMBERSHIP_REVOKED",
        });
        expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
        expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
        expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
        expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
        expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
        expect(tableCount(instance, "orchestrator_admission_keyset_state")).toBe(0);
      });
    } finally {
      releaseVerification();
      verify.mockRestore();
    }
  });


  it("rejects a stale Admission keyset when a newer keyset commits while Grant verification is suspended", async () => {
    const olderFixture = await makeAdmissionFixture({ signerKeysetVersion: 1 });
    const newerFixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-concurrent-rollback-" + crypto.randomUUID());
    const signaturePart = olderFixture.grant.split(".")[3];
    const normalizedSignature = signaturePart.replace(/-/g, "+").replace(/_/g, "/");
    const signatureBinary = atob(
      normalizedSignature + "=".repeat((4 - normalizedSignature.length % 4) % 4),
    );
    const targetSignature = Uint8Array.from(
      signatureBinary,
      character => character.charCodeAt(0),
    );
    const originalVerify = crypto.subtle.verify.bind(crypto.subtle);
    let signalVerificationReached;
    let releaseVerification;
    const verificationReached = new Promise(resolve => {
      signalVerificationReached = resolve;
    });
    const verificationRelease = new Promise(resolve => {
      releaseVerification = resolve;
    });
    let delayed = false;
    const verify = vi.spyOn(crypto.subtle, "verify").mockImplementation(async (
      algorithm, key, signature, data,
    ) => {
      const isOlderGrantSignature = signature instanceof Uint8Array &&
        signature.length === targetSignature.length &&
        signature.every((byte, index) => byte === targetSignature[index]);
      const valid = await originalVerify(algorithm, key, signature, data);
      if (isOlderGrantSignature && !delayed) {
        delayed = true;
        signalVerificationReached();
        await verificationRelease;
      }
      return valid;
    });

    try {
      await runInDurableObject(ledger, async instance => {
        configureAdmissionEnvironment(instance, olderFixture);
        const pendingOlderAdmission = createTask(instance, olderFixture);

        // The v1 Grant signature is valid, but its transaction has not begun.
        await verificationReached;

        // A second request advances the durable Ledger keyset state to v2.
        configureAdmissionEnvironment(instance, { ...newerFixture, keysetVersion: "2" });
        const newerResult = await createTask(instance, newerFixture);
        expect(newerResult.created).toBe(true);
        expect(newerResult.admissionReceipt.signerKeysetVersion).toBe(1);

        const committedState = {
          tasks: tableCount(instance, "orchestrator_tasks"),
          receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
          outbox: tableCount(instance, "orchestrator_outbox_events"),
          assertions: tableCount(instance, "orchestrator_consumed_assertions"),
          candidates: tableCount(instance, "orchestrator_claim_candidates"),
          keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
        };

        // Resume the stale v1 request after v2 is durably committed.
        releaseVerification();
        const olderResult = await pendingOlderAdmission;
        expect(delayed).toBe(true);
        expect(olderResult).toEqual({
          created: false,
          reason: "TASK_ADMISSION_KEYSET_ROLLBACK",
        });
        expect({
          tasks: tableCount(instance, "orchestrator_tasks"),
          receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
          outbox: tableCount(instance, "orchestrator_outbox_events"),
          assertions: tableCount(instance, "orchestrator_consumed_assertions"),
          candidates: tableCount(instance, "orchestrator_claim_candidates"),
          keyset: tableCount(instance, "orchestrator_admission_keyset_state"),
        }).toEqual(committedState);
      });
    } finally {
      releaseVerification();
      verify.mockRestore();
    }
  });


  it("rolls back Task, Receipt, Claim Candidate, Outbox, assertion, and clock when keyset persistence fails late", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-late-persistence-failure-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      configureAdmissionEnvironment(instance, fixture);
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER reject_admission_keyset_state BEFORE INSERT ON orchestrator_admission_keyset_state " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_ADMISSION_KEYSET_PERSISTENCE_ABORT'); END",
      );

      await expect(createTask(instance, fixture)).rejects.toThrow();

      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      expect(tableCount(instance, "orchestrator_admission_keyset_state")).toBe(0);
      expect(tableCount(instance, "orchestrator_ledger_clock")).toBe(0);

      instance.ctx.storage.sql.exec("DROP TRIGGER reject_admission_keyset_state");
    });
  });

});
