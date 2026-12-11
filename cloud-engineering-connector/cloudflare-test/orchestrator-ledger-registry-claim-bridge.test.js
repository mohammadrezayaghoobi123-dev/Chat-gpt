import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Canonical } from "../orchestrator-protocol.js";
import {
  admissionTextDigest, createTaskAdmissionGrant, taskAdmissionDigest, taskRegistryLinkageDigest,
} from "../orchestrator-admission.js";
import { createScheduledWorkerAssertion, verifyWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";

const WORKER_KEYS = JSON.stringify({ workerA: "a".repeat(64) });
const candidateBase = {
  tenantId: "tenant-registry-bridge",
  environment: "staging",
  operationId: "op-" + "1".repeat(64),
  operationType: "execution_start",
  projectId: "project-registry-bridge",
  taskId: "task-registry-bridge",
  schedulerNamespace: "scheduler-registry-bridge",
  scheduledWindow: "window-registry-bridge",
  attemptNumber: 1,
  permitJti: "permit-jti-registry-bridge",
  requestDigest: "b".repeat(64),
  admissionId: "pa-" + "1".repeat(64),
  acceptanceReceiptDigest: "c".repeat(64),
};

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function makeDirectoryHarness(candidate, { contextMode = "valid", claimResult = "success", receiptOverrides = {} } = {}, claimRequestId) {
  const outboxId = "td-registry-outbox-bridge";
  let claimCalls = 0;
  let contextCalls = 0;
  let context = null;
  const receipt = {
    found: true, valid: true, terminal: false,
    tenantId: candidate.tenantId, environment: candidate.environment,
    operationId: candidate.operationId, requestDigest: candidate.requestDigest,
    projectId: candidate.projectId, taskId: candidate.taskId,
    operationType: candidate.operationType, schedulerNamespace: candidate.schedulerNamespace,
    scheduledWindow: candidate.scheduledWindow, outboxId,
    attemptNumber: candidate.attemptNumber, outboxState: "READY",
    ...receiptOverrides,
  };
  const directoryStub = {
    getRegistryOperationReceipt: async request => {
      expect(request).toEqual({
        operationId: candidate.operationId,
        tenantId: candidate.tenantId,
        environment: candidate.environment,
        requestDigest: candidate.requestDigest,
      });
      return receipt;
    },
    claimRegistryOperationOutbox: async request => {
      claimCalls += 1;
      const verified = await verifyWorkerAssertion(WORKER_KEYS, request.assertion, {
        subject: "orchestrator-ledger",
        role: "agent",
        operation: "claimRegistryOperationOutbox",
        tenantId: candidate.tenantId,
        projectId: candidate.projectId,
        taskId: candidate.taskId,
        operationId: candidate.operationId,
        outboxId,
        attemptNumber: candidate.attemptNumber,
        environment: candidate.environment,
        claimRequestId,
        requestDigest: candidate.requestDigest,
        leaseMs: 120000,
        nowMs: Date.now(),
      });
      expect(verified.subject).toBe("orchestrator-ledger");
      if (claimResult === "active") {
        return { claimed: false, reason: "REGISTRY_OUTBOX_LEASE_ACTIVE" };
      }
      context = {
        found: true, valid: true,
        tenantId: candidate.tenantId, environment: candidate.environment,
        operationId: candidate.operationId, operationType: candidate.operationType,
        projectId: candidate.projectId, taskId: candidate.taskId,
        schedulerNamespace: candidate.schedulerNamespace,
        scheduledWindow: candidate.scheduledWindow,
        outboxId, attemptNumber: candidate.attemptNumber,
        registryOperationDigest: candidate.requestDigest,
        claimRequestId, claimPrincipal: "orchestrator-ledger",
        claimGeneration: 1, claimAssertionJti: verified.jti,
        claimLeaseUntil: Date.now() + 120000,
        claimEventId: "td-registry-claim-event-bridge",
      };
      if (claimResult === "commit_then_throw") {
        throw new Error("simulated response loss after Directory committed the Claim");
      }
      return { claimed: true, replay: false, claimRequestId, outboxId };
    },
    getRegistryAdmissionReservationContext: async request => {
      contextCalls += 1;
      expect(request).toEqual({
        tenantId: candidate.tenantId,
        environment: candidate.environment,
        operationId: candidate.operationId,
        outboxId,
        attemptNumber: candidate.attemptNumber,
        requestDigest: candidate.requestDigest,
      });
      if (contextMode === "recover" && contextCalls <= 2) {
        return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID" };
      }
      if (contextMode === "expired" && context) {
        return { ...context, valid: false, reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID", claimLeaseUntil: Date.now() - 1 };
      }
      if (contextMode === "substituted" && context) {
        return { ...context, claimRequestId: "tdrc-" + "9".repeat(64) };
      }
      return context ?? { found: true, valid: false, reason: "DIRECTORY_REGISTRY_CLAIM_NOT_FOUND" };
    },
  };
  return {
    outboxId, claimRequestId, receipt, directoryStub,
    expireContext() {
      if (context) context = { ...context, valid: false, claimLeaseUntil: Date.now() - 1 };
    },
    get claimCalls() { return claimCalls; },
    get contextCalls() { return contextCalls; },
  };
}

async function setupLedger(name, candidate = candidateBase, options = {}) {
  const ledger = ledgerFor(name);
  const outboxId = "td-registry-outbox-bridge";
  const claimRequestId = "tdrc-" + await sha256Canonical({
    version: 1, admissionId: candidate.admissionId, tenantId: candidate.tenantId,
    environment: candidate.environment, operationId: candidate.operationId, outboxId,
    attemptNumber: candidate.attemptNumber, projectId: candidate.projectId,
    taskId: candidate.taskId, requestDigest: candidate.requestDigest,
    acceptanceReceiptDigest: candidate.acceptanceReceiptDigest, leaseMs: 120000,
  });
  const harness = makeDirectoryHarness(candidate, options, claimRequestId);
  await runInDurableObject(ledger, instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
    instance.env.LEDGER_WORKER_ASSERTION_ACTIVE_KID = "workerA";
    instance.env.TENANT_REGISTRY_ENVIRONMENT = "staging";
    instance.env.TENANT_REGISTRY = {
      idFromName: key => {
        expect(key).toBe("staging");
        return key;
      },
      get: () => ({
        listPendingPermitAdmissions: async request => {
          expect(request.limit).toBe(10);
          if (request.taskScope !== undefined) {
            expect(request.taskScope).toEqual(options.expectedTaskScope ?? {
              tenantId: candidate.tenantId,
              projectId: candidate.projectId,
              taskId: candidate.taskId,
            });
          } else {
            expect(request).toEqual({ limit: 10 });
          }
          const matchesScope = !request.taskScope ||
            (candidate.tenantId === request.taskScope.tenantId &&
             candidate.projectId === request.taskScope.projectId &&
             candidate.taskId === request.taskScope.taskId);
          const admissions = options.unfilteredRegistry || matchesScope ? [candidate] : [];
          return {
            found: true, environment: "staging",
            admissions: [...admissions, ...(options.extraCandidates ?? [])],
            nextCursor: null,
          };
        },
      }),
    };
    instance.env.TENANT_DIRECTORY = {
      idFromName: tenantId => tenantId,
      get: tenantId => {
        expect(tenantId).toBe(candidate.tenantId);
        return harness.directoryStub;
      },
    };
  });
  return { ledger, harness };
}

function registryTaskScope() {
  return {
    tenantId: candidateBase.tenantId,
    projectId: candidateBase.projectId,
    taskId: candidateBase.taskId,
  };
}

function makeRegistryTask(now = Date.now()) {
  return {
    taskId: candidateBase.taskId,
    tenantId: candidateBase.tenantId,
    projectId: candidateBase.projectId,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "worker-registry-task-admission",
    agentRound: 0,
  };
}

async function makeRegistryTaskAdmissionFixture(task, linkage, registryLinkageDigest, keyMaterial = null) {
  const now = Date.now();
  const issuedAt = Math.floor(now / 1000);
  let privateKeys = keyMaterial?.privateKeys;
  let publicKeys = keyMaterial?.publicKeys;
  if (typeof privateKeys !== "string" || typeof publicKeys !== "string") {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    delete privateJwk.alg;
    delete publicJwk.alg;
    delete publicJwk.d;
    privateKeys = JSON.stringify({ test: privateJwk });
    publicKeys = JSON.stringify({ test: publicJwk });
  }
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKey = "registry-task-idempotency-" + task.taskId;
  const inputHash = "d".repeat(64);
  const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
  const claims = {
    principalId: "principal-registry-task-admission",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash,
    membershipId: "membership-registry-task-admission",
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-decision-registry-task-admission",
    action: "task.create",
    resourceDigest: taskDigest,
    admissionId: linkage.admissionId,
    ...(registryLinkageDigest !== undefined ? { registryLinkageDigest } : {}),
    signerKeysetVersion: 1,
    jti: "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 120,
  };
  const proofs = await createPlatformAdmissionProofFixture(claims, now);
  const grant = await createTaskAdmissionGrant(privateKeys, "test", claims, proofs);
  return {
    task,
    idempotencyKey,
    inputHash,
    claims,
    proofs,
    grant,
    privateKeys,
    publicKeys,
    keyPolicy: { keysetVersion: 1, keyStatusSet: { test: { status: "active" } } },
  };
}

async function callRegistryTaskAdmission(ledger, fixture) {
  return runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(fixture.keyPolicy);
    const now = Date.now();
    const workerAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "workerA", {
      subject: "orchestrator-scheduler",
      role: "system",
      operation: "createTask",
      nowMs: now,
    });
    return instance.createTask({
      task: fixture.task,
      idempotencyKey: fixture.idempotencyKey,
      inputHash: fixture.inputHash,
      now,
      workerId: "orchestrator-scheduler",
      workerAssertion,
      schedulerAssertion: fixture.proofs.schedulerAssertion,
      directoryReceipt: fixture.proofs.directoryReceipt,
      admissionGrant: fixture.grant,
    });
  });
}

async function tamperPersistedEvidence(ledger, tableName, updateSql, ...params) {
  await runInDurableObject(ledger, instance => {
    const sql = instance.ctx.storage.sql;
    const triggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
      tableName,
    ).toArray();
    for (const trigger of triggers) {
      const safeName = String(trigger.name).replace(/"/g, '""');
      sql.exec('DROP TRIGGER IF EXISTS "' + safeName + '"');
    }
    sql.exec(updateSql, ...params);
  });
}

describe("OrchestratorLedger Registry Claim bridge", () => {
  it("acquires the Directory Outbox Claim under Ledger authority and persists the exact linkage", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-bridge-success");
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result.rejectedAdmissions).toEqual([]);
    expect(result).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(result.admissions).toHaveLength(1);
    const linked = result.admissions[0];
    expect(linked).toMatchObject({
      admissionId: candidateBase.admissionId,
      tenantId: candidateBase.tenantId,
      operationId: candidateBase.operationId,
      outboxId: harness.outboxId,
      claimRequestId: harness.claimRequestId,
      claimPrincipal: "orchestrator-ledger",
      claimGeneration: 1,
      environment: "staging",
    });
    expect(linked.registryLinkageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(linked.registryLinkageDigest).toBe(await taskRegistryLinkageDigest({
      admissionId: candidateBase.admissionId,
      attemptNumber: 1,
      claimAssertionJti: linked.claimAssertionJti,
      claimGeneration: 1,
      claimLeaseUntil: linked.claimLeaseUntil,
      claimPrincipal: "orchestrator-ledger",
      claimRequestId: harness.claimRequestId,
      environment: "staging",
      linkageVersion: 1,
      operationId: candidateBase.operationId,
      outboxId: harness.outboxId,
      projectId: candidateBase.projectId,
      registryAcceptanceReceiptDigest: candidateBase.acceptanceReceiptDigest,
      registryOperationDigest: candidateBase.requestDigest,
      taskId: candidateBase.taskId,
      tenantId: candidateBase.tenantId,
    }));
    expect(harness.claimCalls).toBe(1);
    const auditState = await runInDurableObject(ledger, instance => {
      const receipt = instance.ctx.storage.sql.exec(
        "SELECT audit_event_id,audit_event_hash FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one();
      const audit = instance.ctx.storage.sql.exec(
        "SELECT event_id,task_id,actor_id,actor_role,event_type,details_json,previous_hash,event_hash,created_at " +
        "FROM orchestrator_audit_events WHERE event_id=?",
        receipt.audit_event_id,
      ).one();
      return {
        receipt,
        audit,
        auditCount: Number(instance.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
          candidateBase.tenantId, candidateBase.projectId,
        ).one().count),
      };
    });
    expect(auditState.audit).toMatchObject({
      event_id: auditState.receipt.audit_event_id,
      task_id: candidateBase.taskId,
      actor_id: "orchestrator-ledger",
      actor_role: "agent",
      event_type: "REGISTRY_OUTBOX_CLAIMED",
      event_hash: auditState.receipt.audit_event_hash,
    });
    const auditDetails = JSON.parse(auditState.audit.details_json);
    expect(auditDetails).toMatchObject({
      admissionId: candidateBase.admissionId,
      operationId: candidateBase.operationId,
      outboxId: harness.outboxId,
      registryLinkageDigest: linked.registryLinkageDigest,
    });
    expect(auditState.audit.event_hash).toBe(await sha256Canonical({
      eventId: auditState.audit.event_id,
      taskId: auditState.audit.task_id,
      actorId: auditState.audit.actor_id,
      actorRole: auditState.audit.actor_role,
      eventType: auditState.audit.event_type,
      details: auditDetails,
      occurredAt: auditState.audit.created_at,
      previousHash: auditState.audit.previous_hash,
    }));

    const replay = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(replay).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(harness.claimCalls).toBe(1);
    const auditCountAfterReplay = await runInDurableObject(ledger, instance =>
      Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        candidateBase.tenantId, candidateBase.projectId,
      ).one().count),
    );
    expect(auditCountAfterReplay).toBe(auditState.auditCount);

    const changedLease = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 180000 });
    expect(changedLease).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(changedLease.rejectedAdmissions[0].reason).toBe("LEDGER_REGISTRY_CLAIM_INTENT_CONFLICT");
    expect(harness.claimCalls).toBe(1);
  });

  it("recovers a Directory-committed Claim after the first context read is ambiguous without claiming twice", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-recovery",
      candidateBase,
      { contextMode: "recover" },
    );
    const first = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(first).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(harness.claimCalls).toBe(1);

    const second = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(second.rejectedAdmissions).toEqual([]);
    expect(second).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(harness.claimCalls).toBe(1);
  });

  it("fails closed on an expired Directory Claim and does not persist a linkage receipt", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-expired",
      candidateBase,
      { contextMode: "expired" },
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    const count = await runInDurableObject(ledger, instance =>
      Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
    );
    expect(count).toBe(0);
    expect(harness.claimCalls).toBe(1);
  });

  it("claims and persists Registry linkage before any Task or Task Admission Receipt exists", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-pre-task-admission",
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(result.admissions[0].admissionId).toBe(candidateBase.admissionId);
    expect(result.admissions[0].registryLinkageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(harness.claimCalls).toBe(1);
    const taskState = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id=?",
        candidateBase.taskId,
      ).one().count),
      taskAdmissionReceipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE task_id=?",
        candidateBase.taskId,
      ).one().count),
    }));
    expect(taskState).toEqual({ tasks: 0, taskAdmissionReceipts: 0 });
  });

  it("replays the immutable Ledger linkage after the Directory Claim lease expires", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-expired-replay",
      candidateBase,
    );
    const first = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(first).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(harness.claimCalls).toBe(1);
    const contextReadsBeforeReplay = harness.contextCalls;

    harness.expireContext();
    const replay = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(replay).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(replay.rejectedAdmissions).toEqual([]);
    expect(replay.admissions[0].registryLinkageDigest).toBe(first.admissions[0].registryLinkageDigest);
    expect(harness.claimCalls).toBe(1);
    expect(harness.contextCalls).toBe(contextReadsBeforeReplay);
    const persisted = await runInDurableObject(ledger, instance => ({
      claims: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
      audits: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        candidateBase.tenantId, candidateBase.projectId,
      ).one().count),
    }));
    expect(persisted).toEqual({ claims: 1, audits: 1 });
  });

  it("claims only the Registry admission selected by exact Scheduler task scope", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-bridge-task-scope");
    const result = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope: {
        tenantId: candidateBase.tenantId,
        projectId: candidateBase.projectId,
        taskId: candidateBase.taskId,
      },
    });
    expect(result).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(result.admissions).toHaveLength(1);
    expect(result.admissions[0].taskId).toBe(candidateBase.taskId);
    expect(harness.claimCalls).toBe(1);
  });

  it("does not claim a different task when the Scheduler task selector does not match", async () => {
    const taskScope = {
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: "task-not-the-candidate",
    };
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-task-scope-mismatch",
      candidateBase,
      { expectedTaskScope: taskScope },
    );
    const result = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope,
    });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 0, admissions: [] });
    expect(harness.claimCalls).toBe(0);
  });

  it("rejects an out-of-scope Registry candidate returned despite the exact task selector", async () => {
    const taskScope = {
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: "task-not-the-candidate",
    };
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-scope-guard",
      candidateBase,
      { expectedTaskScope: taskScope, unfilteredRegistry: true },
    );
    const result = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope,
    });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(result.rejectedAdmissions).toEqual([
      { admissionId: candidateBase.admissionId, reason: "REGISTRY_CANDIDATE_INVALID" },
    ]);
    expect(harness.claimCalls).toBe(0);
  });

  it("fails closed when a task selector matches multiple unresolved Registry admissions", async () => {
    const taskScope = registryTaskScope();
    const duplicate = {
      ...candidateBase,
      operationId: "op-" + "e".repeat(64),
      admissionId: "pa-" + "e".repeat(64),
    };
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-task-scope-ambiguous",
      candidateBase,
      { expectedTaskScope: taskScope, extraCandidates: [duplicate] },
    );
    const result = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope,
    });
    expect(result).toMatchObject({ found: false, reason: "REGISTRY_TASK_SCOPE_AMBIGUOUS" });
    expect(harness.claimCalls).toBe(0);
  });

  it("rejects malformed input before contacting either external boundary", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-bridge-invalid-input");
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 101, leaseMs: 120000 });
    expect(result).toMatchObject({ found: false, reason: "INVALID_REGISTRY_CLAIM_REQUEST" });
    const invalidScope = await ledger.claimPendingRegistryAdmissions({
      limit: 10, leaseMs: 120000,
      taskScope: { tenantId: candidateBase.tenantId, projectId: candidateBase.projectId },
    });
    expect(invalidScope).toMatchObject({ found: false, reason: "INVALID_REGISTRY_CLAIM_REQUEST" });
    const oversizedScope = await ledger.claimPendingRegistryAdmissions({
      limit: 10, leaseMs: 120000,
      taskScope: { tenantId: candidateBase.tenantId, projectId: candidateBase.projectId, taskId: "t".repeat(129) },
    });
    expect(oversizedScope).toMatchObject({ found: false, reason: "INVALID_REGISTRY_CLAIM_REQUEST" });
    expect(harness.claimCalls).toBe(0);
  });
  it("rejects a Directory receipt with substituted project scope before acquiring a Claim", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-directory-scope-substitution",
      candidateBase,
      { receiptOverrides: { projectId: "project-attacker" } },
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(harness.claimCalls).toBe(0);
  });

  it("does not create a second Claim when the Directory reports an active lease owned by another request", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-active-lease",
      candidateBase,
      { claimResult: "active" },
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(harness.claimCalls).toBe(1);
    const count = await runInDurableObject(ledger, instance =>
      Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
    );
    expect(count).toBe(0);
  });

  it("rejects a Directory Claim context whose request ID was substituted", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-claim-id-substitution",
      candidateBase,
      { contextMode: "substituted" },
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(harness.claimCalls).toBe(1);
    const count = await runInDurableObject(ledger, instance =>
      Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
    );
    expect(count).toBe(0);
  });

  it("recovers when the Directory Claim RPC commits but its response is lost", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-claim-bridge-lost-claim-response",
      candidateBase,
      { claimResult: "commit_then_throw" },
    );
    const result = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(result).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(result.rejectedAdmissions).toEqual([]);
    expect(harness.claimCalls).toBe(1);
    const persisted = await runInDurableObject(ledger, instance => ({
      claims: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
      audit: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        candidateBase.tenantId, candidateBase.projectId,
      ).one().count),
    }));
    expect(persisted).toEqual({ claims: 1, audit: 1 });

    const retry = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(retry).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    expect(harness.claimCalls).toBe(1);
    const countsAfterRetry = await runInDurableObject(ledger, instance => ({
      claims: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_claim_receipts",
      ).one().count),
      audit: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        candidateBase.tenantId, candidateBase.projectId,
      ).one().count),
    }));
    expect(countsAfterRetry).toEqual(persisted);
  });

  it("persists the signed Registry linkage atomically with the Task Admission receipt and replays it immutably", async () => {
    const { ledger } = await setupLedger("registry-task-admission-linked");
    const taskScope = registryTaskScope();
    const claim = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000, taskScope });
    expect(claim).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    const { registryLinkageDigest, ...linkage } = claim.admissions[0];
    expect(registryLinkageDigest).toBe(await taskRegistryLinkageDigest(linkage));

    const now = Date.now();
    const task = makeRegistryTask(now);
    const fixture = await makeRegistryTaskAdmissionFixture(task, linkage, registryLinkageDigest);
    const created = await callRegistryTaskAdmission(ledger, fixture);
    expect(created).toMatchObject({
      created: true,
      admissionReceipt: { registryLinkageDigest },
      registryLinkage: linkage,
    });

    const persisted = await runInDurableObject(ledger, instance => ({
      linkage: instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_task_registry_linkages WHERE admission_id=? AND task_id=?",
        candidateBase.admissionId, candidateBase.taskId,
      ).toArray()[0],
      tasks: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id=?",
        candidateBase.taskId,
      ).one().count),
      receipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one().count),
      receiptDigest: instance.ctx.storage.sql.exec(
        "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one().registry_linkage_digest,
    }));
    expect(persisted.linkage.registry_linkage_digest).toBe(registryLinkageDigest);
    expect(JSON.parse(persisted.linkage.linkage_json)).toEqual(linkage);
    expect(persisted).toMatchObject({ tasks: 1, receipts: 1, receiptDigest: registryLinkageDigest });

    const replay = await callRegistryTaskAdmission(ledger, fixture);
    expect(replay).toMatchObject({
      created: false,
      replay: true,
      admissionReceipt: { registryLinkageDigest },
      registryLinkage: linkage,
    });
    const linkageCount = await runInDurableObject(ledger, instance =>
      Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_registry_linkages WHERE admission_id=?",
        candidateBase.admissionId,
      ).one().count),
    );
    expect(linkageCount).toBe(1);

    const unlinkedFixture = await makeRegistryTaskAdmissionFixture(
      task, { admissionId: candidateBase.admissionId }, undefined, fixture,
    );
    const unlinkedReplay = await callRegistryTaskAdmission(ledger, unlinkedFixture);
    expect(unlinkedReplay).toEqual({
      created: false,
      conflict: true,
      reason: "TASK_REGISTRY_LINKAGE_MISMATCH",
    });
    const afterUnlinkedReplay = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id=?",
        candidateBase.taskId,
      ).one().count),
      receipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one().count),
    }));
    expect(afterUnlinkedReplay).toEqual({ tasks: 1, receipts: 1 });

    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      expect(() => sql.exec(
        "UPDATE orchestrator_task_registry_linkages SET created_at=created_at WHERE admission_id=?",
        candidateBase.admissionId,
      )).toThrow(/TASK_REGISTRY_LINKAGE_IMMUTABLE/);
      expect(() => sql.exec(
        "DELETE FROM orchestrator_task_registry_linkages WHERE admission_id=?",
        candidateBase.admissionId,
      )).toThrow(/TASK_REGISTRY_LINKAGE_IMMUTABLE/);
      expect(() => sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET registry_linkage_digest=? WHERE admission_id=?",
        "f".repeat(64), candidateBase.admissionId,
      )).toThrow(/TASK_ADMISSION_RECEIPT_IMMUTABLE/);
      expect(() => sql.exec(
        "INSERT INTO orchestrator_task_registry_linkages (" +
          "admission_id,task_id,tenant_id,project_id,operation_id,outbox_id,attempt_number," +
          "claim_generation,claim_assertion_jti,registry_linkage_digest,linkage_json,created_at" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        candidateBase.admissionId, candidateBase.taskId, candidateBase.tenantId, candidateBase.projectId,
        linkage.operationId, linkage.outboxId, linkage.attemptNumber, linkage.claimGeneration,
        linkage.claimAssertionJti, "f".repeat(64), JSON.stringify(linkage), now,
      )).toThrow(/TASK_REGISTRY_LINKAGE_REQUIRES_MATCHING_CLAIM_AND_ADMISSION/);
    });
  });

  it("rejects a Registry-bound Task Grant when no prior Ledger Claim receipt exists", async () => {
    const { ledger } = await setupLedger("registry-task-admission-missing-claim");
    const now = Date.now();
    const task = makeRegistryTask(now);
    const linkage = {
      admissionId: candidateBase.admissionId,
      attemptNumber: candidateBase.attemptNumber,
      claimAssertionJti: "claim-assertion-missing",
      claimGeneration: 1,
      claimLeaseUntil: now + 120000,
      claimPrincipal: "orchestrator-ledger",
      claimRequestId: "claim-request-missing",
      environment: "staging",
      linkageVersion: 1,
      operationId: candidateBase.operationId,
      outboxId: "td-registry-outbox-bridge",
      projectId: candidateBase.projectId,
      registryAcceptanceReceiptDigest: candidateBase.acceptanceReceiptDigest,
      registryOperationDigest: candidateBase.requestDigest,
      taskId: candidateBase.taskId,
      tenantId: candidateBase.tenantId,
    };
    const digest = await taskRegistryLinkageDigest(linkage);
    const fixture = await makeRegistryTaskAdmissionFixture(task, linkage, digest);
    const rejected = await callRegistryTaskAdmission(ledger, fixture);
    expect(rejected).toEqual({ created: false, reason: "TASK_REGISTRY_LINKAGE_INVALID" });
    const counts = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id=?", candidateBase.taskId).one().count),
      receipts: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE admission_id=?", candidateBase.admissionId).one().count),
    }));
    expect(counts).toEqual({ tasks: 0, receipts: 0 });
  });

  it("rejects a Registry-bound Task Grant when persisted Ledger Claim linkage is tampered", async () => {
    const { ledger } = await setupLedger("registry-task-admission-tampered-claim");
    const taskScope = registryTaskScope();
    const claim = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000, taskScope });
    expect(claim).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    const { registryLinkageDigest, ...linkage } = claim.admissions[0];
    await tamperPersistedEvidence(
      ledger,
      "orchestrator_registry_claim_receipts",
      "UPDATE orchestrator_registry_claim_receipts SET linkage_json=? WHERE admission_id=?",
      "{}", candidateBase.admissionId,
    );
    const now = Date.now();
    const task = makeRegistryTask(now);
    const fixture = await makeRegistryTaskAdmissionFixture(task, linkage, registryLinkageDigest);
    const rejected = await callRegistryTaskAdmission(ledger, fixture);
    expect(rejected).toEqual({ created: false, reason: "TASK_REGISTRY_LINKAGE_INVALID" });
    const counts = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id=?", candidateBase.taskId).one().count),
      receipts: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts WHERE admission_id=?", candidateBase.admissionId).one().count),
    }));
    expect(counts).toEqual({ tasks: 0, receipts: 0 });
  });

  it.each([
    [
      "linkage JSON",
      "orchestrator_registry_claim_receipts",
      "UPDATE orchestrator_registry_claim_receipts SET linkage_json=? WHERE admission_id=?",
      ["{}", candidateBase.admissionId],
      "SELECT linkage_json FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
      [candidateBase.admissionId],
      "linkage_json",
      "{}",
    ],
    [
      "Audit event hash",
      "orchestrator_audit_events",
      "UPDATE orchestrator_audit_events SET event_hash=? WHERE event_id=(SELECT audit_event_id FROM orchestrator_registry_claim_receipts WHERE admission_id=?)",
      ["0".repeat(64), candidateBase.admissionId],
      "SELECT a.event_hash FROM orchestrator_audit_events a INNER JOIN orchestrator_registry_claim_receipts r ON r.audit_event_id=a.event_id WHERE r.admission_id=?",
      [candidateBase.admissionId],
      "event_hash",
      "0".repeat(64),
    ],
    [
      "Audit details",
      "orchestrator_audit_events",
      "UPDATE orchestrator_audit_events SET details_json=? WHERE event_id=(SELECT audit_event_id FROM orchestrator_registry_claim_receipts WHERE admission_id=?)",
      ["{}", candidateBase.admissionId],
      "SELECT a.details_json FROM orchestrator_audit_events a INNER JOIN orchestrator_registry_claim_receipts r ON r.audit_event_id=a.event_id WHERE r.admission_id=?",
      [candidateBase.admissionId],
      "details_json",
      "{}",
    ],
  ])("fails closed when persisted %s is tampered after commit", async (
    label, tableName, updateSql, updateParams, readSql, readParams, readColumn, expectedStored,
  ) => {
    const { ledger, harness } = await setupLedger("registry-claim-bridge-tampered-" + label.toLowerCase().replaceAll(" ", "-"));
    const first = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(first).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    await tamperPersistedEvidence(ledger, tableName, updateSql, ...updateParams);
    const stored = await runInDurableObject(ledger, instance =>
      instance.ctx.storage.sql.exec(readSql, ...readParams).one()[readColumn],
    );
    expect(stored).toBe(expectedStored);
    const contextReads = harness.contextCalls;
    const replay = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(replay).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    expect(replay.rejectedAdmissions).toEqual([
      { admissionId: candidateBase.admissionId, reason: "LEDGER_REGISTRY_CLAIM_RECEIPT_CONFLICT" },
    ]);
    expect(harness.claimCalls).toBe(1);
    expect(harness.contextCalls).toBe(contextReads);
  });
});
