import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { taskRegistryLinkageDigest } from "../orchestrator-admission.js";
import { createScheduledWorkerAssertion, verifyWorkerAssertion } from "../orchestrator-worker-identity.js";
import { makeAdmissionFixture } from "./task-admission-fixture.js";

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

function makeDirectoryHarness(candidate, options = {}, claimRequestId) {
  const {
    contextMode = "valid",
    claimResult = "success",
    receiptOverrides = {},
    reservationReadFailure = false,
  } = options;
  const outboxId = "td-registry-outbox-bridge";
  let claimCalls = 0;
  let contextCalls = 0;
  let context = null;
  let reservationCalls = 0;
  let reservationProof = null;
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
    getRegistryAdmissionReservation: async request => {
      reservationCalls += 1;
      expect(request).toEqual({
        admissionId: candidate.admissionId,
        tenantId: candidate.tenantId,
      });
      if (reservationReadFailure) throw new Error("simulated Directory reservation read failure");
      return reservationProof
        ? { ...reservationProof }
        : { found: false, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_NOT_FOUND" };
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
    setReservation(proof) {
      reservationProof = proof ? { ...proof } : null;
    },
    clearReservation() {
      reservationProof = null;
    },
    mutateReservation(patch) {
      if (!reservationProof) throw new Error("No Directory reservation proof is available to mutate.");
      reservationProof = { ...reservationProof, ...patch };
    },
    get claimCalls() { return claimCalls; },
    get contextCalls() { return contextCalls; },
    get reservationCalls() { return reservationCalls; },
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
  let registryRequestIndex = 0;
  const expectedRegistryLimits = options.expectedRegistryLimits ??
    [options.expectedRegistryLimit ?? 10];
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
          expect(request.limit).toBe(
            expectedRegistryLimits[registryRequestIndex] ?? expectedRegistryLimits.at(-1),
          );
          registryRequestIndex += 1;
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
          const admissions = options.emptyRegistry ? [] :
            (options.unfilteredRegistry || matchesScope ? [candidate] : []);
          return {
            found: true, environment: "staging",
            admissions: [...admissions, ...(options.extraCandidates ?? [])].map(item => ({
              ...item,
              createdAt: item.createdAt ?? 1700000000000,
            })),
            nextCursor: null,
          };
        },
        sealTaskScope: async request => {
          expect(request).toEqual({
            tenantId: candidate.tenantId,
            projectId: candidate.projectId,
            taskId: candidate.taskId,
          });
          const bound = !options.emptyRegistry &&
            (options.unfilteredRegistry || (
              candidate.tenantId === request.tenantId &&
              candidate.projectId === request.projectId &&
              candidate.taskId === request.taskId
            ));
          return {
            found: true,
            valid: true,
            tenantId: request.tenantId,
            environment: "staging",
            projectId: request.projectId,
            taskId: request.taskId,
            state: bound ? "REGISTRY_BOUND" : "UNBOUND_SEALED",
            operationId: bound ? candidate.operationId : null,
            requestDigest: bound ? candidate.requestDigest : null,
            replayed: false,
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

async function submitTaskAdmission(ledger, fixture) {
  const now = Date.now();
  const workerAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "workerA", {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
  return runInDurableObject(ledger, async instance => {
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(fixture.keyPolicy);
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

async function makeClaimBoundAdmissionFixture(ledger, harness, {
  createClaim = true, digestMode = "matching", expiresInSeconds = 60,
} = {}) {
  let registryLinkageDigest;
  if (createClaim) {
    const claim = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope: {
        tenantId: candidateBase.tenantId,
        projectId: candidateBase.projectId,
        taskId: candidateBase.taskId,
      },
    });
    expect(claim).toMatchObject({ found: true, claimed: 1, rejected: 0 });
    registryLinkageDigest = claim.admissions[0].registryLinkageDigest;
    const persistedClaim = await runInDurableObject(ledger, instance => {
      const row = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one();
      return {
        linkage: JSON.parse(row.linkage_json),
        claimEventId: row.claim_event_id,
        registryLinkageDigest: row.linkage_digest,
      };
    });
    const observedAt = Date.now();
    harness.setReservation({
      found: true,
      valid: true,
      ...persistedClaim.linkage,
      registryLinkageDigest: persistedClaim.registryLinkageDigest,
      claimEventId: persistedClaim.claimEventId,
      reservationAssertionJti: "reservation-jti-ledger-proof-001",
      reservationKeyId: "reservation-key-ledger-proof-001",
      reservationDigest: "d".repeat(64),
      reservedAt: Math.min(observedAt - 1000, persistedClaim.linkage.claimLeaseUntil - 1000),
    });
  }
  if (digestMode === "mismatch") registryLinkageDigest = "e".repeat(64);
  if (digestMode === "missing") registryLinkageDigest = "d".repeat(64);
  if (digestMode === "omit") registryLinkageDigest = undefined;
  return makeAdmissionFixture({
    suffix: "registry-claim-admission-" + crypto.randomUUID(),
    taskId: candidateBase.taskId,
    tenantId: candidateBase.tenantId,
    projectId: candidateBase.projectId,
    admissionId: candidateBase.admissionId,
    registryLinkageDigest,
    expiresInSeconds,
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
  it("returns an unbound Registry context when the task has no Ledger Claim", async () => {
    const { ledger } = await setupLedger("registry-context-unbound", candidateBase, {
      emptyRegistry: true, expectedRegistryLimit: 100,
    });
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({ found: false, valid: true, registryBound: false, taskScopeSealed: true });
  });

  it("fails closed when TenantRegistry is absent because no durable scope seal can be written", async () => {
    const { ledger } = await setupLedger("registry-context-disabled");
    await runInDurableObject(ledger, instance => {
      delete instance.env.TENANT_REGISTRY_ENVIRONMENT;
      delete instance.env.TENANT_REGISTRY;
    });
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({
      found: true,
      valid: false,
      registryBound: false,
      retryable: false,
      reason: "REGISTRY_NOT_CONFIGURED",
    });
  });

  it("fails closed when TenantRegistry configuration is only partially present", async () => {
    const { ledger } = await setupLedger("registry-context-partial-config");
    await runInDurableObject(ledger, instance => {
      delete instance.env.TENANT_REGISTRY;
    });
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({
      found: true,
      valid: false,
      registryBound: false,
      retryable: true,
      reason: "REGISTRY_DISCOVERY_UNAVAILABLE",
    });
  });

  it("returns only the verified canonical Admission ID and linkage digest for a Registry-bound task", async () => {
    const { ledger } = await setupLedger("registry-context-bound");
    const claim = await ledger.claimPendingRegistryAdmissions({
      limit: 10,
      leaseMs: 120000,
      taskScope: {
        tenantId: candidateBase.tenantId,
        projectId: candidateBase.projectId,
        taskId: candidateBase.taskId,
      },
    });
    expect(claim.claimed).toBe(1);
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({
      found: true,
      valid: true,
      registryBound: true,
      admissionId: candidateBase.admissionId,
      registryLinkageDigest: claim.admissions[0].registryLinkageDigest,
      registryReservation: {
        operationId: candidateBase.operationId,
        outboxId: "td-registry-outbox-bridge",
        attemptNumber: candidateBase.attemptNumber,
        requestDigest: candidateBase.requestDigest,
        registryAcceptanceReceiptDigest: candidateBase.acceptanceReceiptDigest,
        claimGeneration: claim.admissions[0].claimGeneration,
      },
    });
  });

  it("resolves a pending Registry root through the Ledger-owned Claim bridge before returning bound context", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-context-resolve-pending",
      candidateBase,
      { expectedRegistryLimits: [100, 10] },
    );
    const context = await ledger.resolveTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toMatchObject({
      found: true,
      valid: true,
      registryBound: true,
      admissionId: candidateBase.admissionId,
    });
    expect(context.registryLinkageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(harness.claimCalls).toBe(1);
  });

  it("does not invoke Registry Claim when the authoritative Registry index is empty", async () => {
    const { ledger, harness } = await setupLedger(
      "registry-context-resolve-unbound",
      candidateBase,
      { emptyRegistry: true, expectedRegistryLimit: 100 },
    );
    const context = await ledger.resolveTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({ found: false, valid: true, registryBound: false, taskScopeSealed: true });
    expect(harness.claimCalls).toBe(0);
  });

  it("does not treat a pending TenantRegistry root as a non-Registry task before Ledger Claim creation", async () => {
    const { ledger } = await setupLedger("registry-context-root-pending", candidateBase, {
      expectedRegistryLimit: 100,
    });
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({
      found: true,
      valid: false,
      registryBound: false,
      retryable: true,
      reason: "REGISTRY_CLAIM_PENDING",
    });
  });

  it("reports a retryable pending context when a Claim Intent exists without its durable receipt", async () => {
    const { ledger } = await setupLedger(
      "registry-context-pending",
      candidateBase,
      { contextMode: "substituted" },
    );
    const claim = await ledger.claimPendingRegistryAdmissions({ limit: 10, leaseMs: 120000 });
    expect(claim).toMatchObject({ found: true, claimed: 0, rejected: 1 });
    const context = await ledger.getTaskRegistryAdmissionContext({
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    });
    expect(context).toEqual({
      found: true,
      valid: false,
      registryBound: false,
      retryable: true,
      reason: "REGISTRY_CLAIM_PENDING",
    });
  });

  it("admits a Registry-bound Task only when its signed digest matches the immutable Ledger Claim receipt", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-task-admission-valid");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);
    const harnessEventId = "td-registry-claim-event-bridge";
    const result = await submitTaskAdmission(ledger, fixture);
    expect(harness.reservationCalls).toBe(1);
    expect(result, "Registry Task Admission rejected: " + JSON.stringify(result)).toMatchObject({
      created: true,
      admissionReceipt: { registryLinkageDigest: fixture.claims.registryLinkageDigest },
    });
    expect(harness.reservationCalls).toBe(1);
    const stored = await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      const receipt = sql.exec(
        "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        candidateBase.admissionId,
      ).one();
      const reservation = sql.exec(
        "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id = ?",
        candidateBase.admissionId,
      ).one();
      const outbox = sql.exec(
        "SELECT payload_json FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'task.admitted'",
        candidateBase.taskId,
      ).one();
      expect(reservation).toMatchObject({
        admission_id: candidateBase.admissionId,
        tenant_id: candidateBase.tenantId,
        project_id: candidateBase.projectId,
        task_id: candidateBase.taskId,
        registry_linkage_digest: fixture.claims.registryLinkageDigest,
        claim_event_id: harnessEventId,
        reservation_assertion_jti: "reservation-jti-ledger-proof-001",
        reservation_key_id: "reservation-key-ledger-proof-001",
        reservation_digest: "d".repeat(64),
      });
      expect(() => sql.exec(
        "UPDATE orchestrator_registry_reservation_receipts SET reservation_digest = ? WHERE admission_id = ?",
        "f".repeat(64), candidateBase.admissionId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_registry_reservation_receipts WHERE admission_id = ?",
        candidateBase.admissionId,
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET registry_linkage_digest = ? WHERE admission_id = ?",
        "f".repeat(64), candidateBase.admissionId,
      )).toThrow();
      return { receipt, reservation, payload: JSON.parse(outbox.payload_json) };
    });
    expect(stored.receipt.registry_linkage_digest).toBe(fixture.claims.registryLinkageDigest);
    expect(stored.payload.registryLinkageDigest).toBe(fixture.claims.registryLinkageDigest);
    expect(stored.reservation.claim_event_id).toBe(harnessEventId);
  });

  it("replays an already admitted Registry Task after the original Claim Lease expires without rereading Directory", async () => {
    const { ledger, harness } = await setupLedger("registry-reservation-proof-replay-after-lease-expiry");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness, { expiresInSeconds: 300 });
    const first = await submitTaskAdmission(ledger, fixture);
    expect(first).toMatchObject({ created: true });
    const claimLeaseUntil = await runInDurableObject(ledger, instance => Number(
      instance.ctx.storage.sql.exec(
        "SELECT claim_lease_until FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one().claim_lease_until,
    ));
    const persistedBefore = await runInDurableObject(ledger, instance => ({
      ...instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one(),
    }));

    const replayAt = claimLeaseUntil + 1000;
    expect(replayAt).toBeLessThan(fixture.claims.expiresAt * 1000);
    const originalDateNow = Date.now;
    let replay;
    try {
      Date.now = () => replayAt;
      replay = await submitTaskAdmission(ledger, fixture);
    } finally {
      Date.now = originalDateNow;
    }

    expect(replay).toMatchObject({ created: false, replay: true });
    expect(harness.reservationCalls).toBe(1);
    const persistedAfter = await runInDurableObject(ledger, instance => ({
      ...instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one(),
    }));
    expect(persistedAfter).toEqual(persistedBefore);
  });

  it("replays the exact immutable Registry Reservation Receipt without replacing its identity or observation time", async () => {
    const { ledger, harness } = await setupLedger("registry-reservation-proof-exact-replay");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);

    const first = await submitTaskAdmission(ledger, fixture);
    expect(first).toMatchObject({ created: true });
    const before = await runInDurableObject(ledger, instance => {
      const row = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=?",
        candidateBase.admissionId,
      ).one();
      return { ...row };
    });

    const replay = await submitTaskAdmission(ledger, fixture);
    expect(replay).toMatchObject({ created: false, replay: true });
    expect(harness.reservationCalls).toBe(2);

    const after = await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        row: { ...sql.exec(
          "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=?",
          candidateBase.admissionId,
        ).one() },
        tasks: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count),
        taskReceipts: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count),
        reservationReceipts: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_registry_reservation_receipts").one().count),
        outbox: Number(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND event_type='task.admitted'",
          candidateBase.taskId,
        ).one().count),
      };
    });
    expect(after.row).toEqual(before);
    expect(after).toMatchObject({
      tasks: 1,
      taskReceipts: 1,
      reservationReceipts: 1,
      outbox: 1,
    });
  });

  it("rolls back Task, Task Admission Receipt, Registry Reservation Receipt, Claim Candidate, Outbox and assertion consumption together", async () => {
    const { ledger, harness } = await setupLedger("registry-reservation-proof-atomic-rollback");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);
    await runInDurableObject(ledger, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER reject_registry_task_admitted_outbox BEFORE INSERT ON orchestrator_outbox_events " +
        "WHEN NEW.event_type='task.admitted' BEGIN SELECT RAISE(ABORT, 'TEST_REGISTRY_ADMISSION_OUTBOX_ABORT'); END",
      );
    });

    await expect(submitTaskAdmission(ledger, fixture)).rejects.toThrow();

    const state = await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        tasks: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count),
        taskReceipts: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count),
        reservationReceipts: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_registry_reservation_receipts").one().count),
        claimCandidates: Number(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_claim_candidates").one().count),
        admittedOutbox: Number(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND event_type='task.admitted'",
          candidateBase.taskId,
        ).one().count),
        consumedAssertions: Number(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject='orchestrator-scheduler' AND operation='createTask'",
        ).one().count),
        admissionHighWater: Number(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_admission_keyset_high_water",
        ).one().count),
      };
    });
    expect(state).toEqual({
      tasks: 0,
      taskReceipts: 0,
      reservationReceipts: 0,
      claimCandidates: 0,
      admittedOutbox: 0,
      consumedAssertions: 0,
      admissionHighWater: 1,
    });
  });

  it("rejects a Directory reservation whose signed scope or original Claim identity differs", async () => {
    const mutations = [
      ["tenantId", { tenantId: "tenant-foreign" }],
      ["projectId", { projectId: "project-foreign" }],
      ["taskId", { taskId: "task-foreign" }],
      ["admissionId", { admissionId: "admission-foreign" }],
      ["operationId", { operationId: "op-" + "9".repeat(64) }],
      ["outboxId", { outboxId: "outbox-foreign" }],
      ["attemptNumber", { attemptNumber: 2 }],
      ["claimGeneration", { claimGeneration: 2 }],
      ["claimAssertionJti", { claimAssertionJti: "claim-jti-foreign" }],
      ["claimEventId", { claimEventId: "claim-event-foreign" }],
      ["claimRequestId", { claimRequestId: "claim-request-foreign" }],
      ["claimLeaseUntil", { claimLeaseUntil: Date.now() - 1 }],
      ["registryOperationDigest", { registryOperationDigest: "e".repeat(64) }],
      ["registryAcceptanceReceiptDigest", { registryAcceptanceReceiptDigest: "e".repeat(64) }],
      ["registryLinkageDigest", { registryLinkageDigest: "e".repeat(64) }],
      ["reservationAssertionJti", { reservationAssertionJti: "" }],
      ["reservationKeyId", { reservationKeyId: "bad key id" }],
      ["reservationDigest", { reservationDigest: "not-hex" }],
    ];
    for (const [label, patch] of mutations) {
      const { ledger, harness } = await setupLedger("registry-reservation-proof-mismatch-" + label);
      const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);
      harness.mutateReservation(patch);

      const result = await submitTaskAdmission(ledger, fixture);
      expect(result, label).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(harness.reservationCalls, label).toBe(1);
      const counts = await runInDurableObject(ledger, instance => ({
        tasks: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count),
        taskReceipts: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count),
        reservationReceipts: Number(instance.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_registry_reservation_receipts",
        ).one().count),
        consumed: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions").one().count),
        keysetHighWater: Number(instance.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_admission_keyset_high_water",
        ).one().count),
      }));
      expect(counts, label).toEqual({
        tasks: 0, taskReceipts: 0, reservationReceipts: 0, consumed: 0, keysetHighWater: 0,
      });
    }
  });

  it("fails closed on Directory reservation RPC errors and missing TenantDirectory bindings", async () => {
    const failedRead = await setupLedger(
      "registry-reservation-proof-read-error", candidateBase, { reservationReadFailure: true },
    );
    const failedFixture = await makeClaimBoundAdmissionFixture(failedRead.ledger, failedRead.harness);
    const failedResult = await submitTaskAdmission(failedRead.ledger, failedFixture);
    expect(failedResult).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    expect(failedRead.harness.reservationCalls).toBe(1);

    const missingBinding = await setupLedger("registry-reservation-proof-binding-missing");
    const missingFixture = await makeClaimBoundAdmissionFixture(missingBinding.ledger, missingBinding.harness);
    await runInDurableObject(missingBinding.ledger, instance => {
      delete instance.env.TENANT_DIRECTORY;
    });
    const missingResult = await submitTaskAdmission(missingBinding.ledger, missingFixture);
    expect(missingResult).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    expect(missingBinding.harness.reservationCalls).toBe(0);
  });

  it("fails closed when the verified Directory Registry reservation is missing", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-task-admission-directory-reservation-missing");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);
    harness.clearReservation();

    const result = await submitTaskAdmission(ledger, fixture);
    expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    expect(harness.reservationCalls).toBe(1);
    const counts = await runInDurableObject(ledger, instance => ({
      tasks: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count),
      receipts: Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count),
      reservationReceipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_reservation_receipts",
      ).one().count),
    }));
    expect(counts).toEqual({ tasks: 0, receipts: 0, reservationReceipts: 0 });
  });

  it("rejects a Registry-bound Task when no Ledger Claim receipt exists", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-task-admission-missing");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness, { createClaim: false, digestMode: "missing" });
    const result = await submitTaskAdmission(ledger, fixture);
    expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    const counts = await runInDurableObject(ledger, instance => ({
      tasks: instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count,
      receipts: instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts").one().count,
    }));
    expect(counts).toEqual({ tasks: 0, receipts: 0 });
  });

  it.each([
    ["mismatched", "mismatch"],
    ["omitted", "omit"],
  ])("rejects a Task Admission Grant with a %s Registry linkage digest", async (_label, digestMode) => {
    const { ledger, harness } = await setupLedger("registry-claim-task-admission-" + digestMode);
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness, { digestMode });
    const result = await submitTaskAdmission(ledger, fixture);
    expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    const count = await runInDurableObject(ledger, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count);
    expect(count).toBe(0);
  });

  it("rejects a Registry-bound Task when the persisted Ledger Claim audit evidence is corrupted", async () => {
    const { ledger, harness } = await setupLedger("registry-claim-task-admission-audit-corrupt");
    const fixture = await makeClaimBoundAdmissionFixture(ledger, harness);
    await tamperPersistedEvidence(
      ledger,
      "orchestrator_registry_claim_receipts",
      "UPDATE orchestrator_registry_claim_receipts SET audit_event_hash = ? WHERE admission_id = ?",
      "0".repeat(64),
      candidateBase.admissionId,
    );
    const result = await submitTaskAdmission(ledger, fixture);
    expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
    const count = await runInDurableObject(ledger, instance =>
      instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM orchestrator_tasks").one().count);
    expect(count).toBe(0);
  });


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
    const taskScope = {
      tenantId: candidateBase.tenantId,
      projectId: candidateBase.projectId,
      taskId: candidateBase.taskId,
    };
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

  it.each([
    ["active lease owned by another request", "registry-claim-bridge-active-lease", { claimResult: "active" }],
    ["substituted claim request ID", "registry-claim-bridge-claim-id-substitution", { contextMode: "substituted" }],
  ])("does not persist a Registry Claim for %s", async (_label, namespace, overrides) => {
    const { ledger, harness } = await setupLedger(namespace, candidateBase, overrides);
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
