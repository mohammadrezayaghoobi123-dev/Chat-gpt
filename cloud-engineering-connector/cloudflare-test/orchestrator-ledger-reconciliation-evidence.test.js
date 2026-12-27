import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import { validateReconciliationEvidenceConfig } from "../orchestrator-reconciliation-evidence.js";

let NOW;
beforeEach(() => { NOW = Date.now(); });
const TENANT_ID = "tenant-reconciliation";
const PROJECT_ID = "project-reconciliation";
const WORKER_ID = "worker-reconciliation";
const WORKER_KEYS = JSON.stringify({ worker: "a".repeat(64) });
const ALLOWED_ISSUERS = JSON.stringify(["trusted-reconciliation-authority", "other-approved-authority"]);
let evidenceKeyMaterialPromise;

async function evidenceKeyMaterial() {
  if (!evidenceKeyMaterialPromise) {
    evidenceKeyMaterialPromise = (async () => {
      const definitions = [
        ["evidence", "trusted-reconciliation-authority"],
        ["foreign", "other-approved-authority"],
      ];
      const publicEntries = {};
      const signingKeys = {};
      for (const [kid, issuer] of definitions) {
        const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
        const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
        publicEntries[kid] = { issuer, publicKey: encodeBase64Url(rawPublicKey) };
        signingKeys[kid] = pair.privateKey;
      }
      return { keySet: JSON.stringify(publicEntries), signingKeys };
    })();
  }
  return evidenceKeyMaterialPromise;
}

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function makeEvidence({
  taskId,
  priorGeneration,
  evidenceId,
  issuer = "trusted-reconciliation-authority",
  tenantId = TENANT_ID,
  projectId = PROJECT_ID,
  previousOwnerId = WORKER_ID,
  audience = "orchestrator-ledger",
  operation = "reconcileExpiredLease",
  issuedAt,
  expiresAt = issuedAt + 60_000,
  kid = "evidence",
}) {
  const { signingKeys } = await evidenceKeyMaterial();
  const claims = {
    audience, taskId, tenantId, projectId, operation, previousOwnerId, priorGeneration,
    evidenceId, issuer, issuedAt, expiresAt,
  };
  const signedClaims = { v: 2, ...claims };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
  const signingInput = "v2." + kid + "." + payload;
  const privateKey = signingKeys[kid];
  if (!privateKey) throw new TypeError("Unknown test reconciliation KID.");
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    new TextEncoder().encode(signingInput),
  ));
  return {
    ...claims,
    signature: "v2." + kid + "." + encodeBase64Url(signature),
  };
}

async function workerAssertion(operation, nowMs, taskId, claimOperationId = "claim-" + (taskId ?? "candidate") + "-" + nowMs) {
  return createAgentWorkerAssertion(WORKER_KEYS, "worker", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    ...(operation === "claimTask" ? { claimOperationId } : {}),
    nowMs,
  });
}

async function createScheduledTask(instance, taskId) {
  const { keySet } = await evidenceKeyMaterial();
  instance.env.LEDGER_RECONCILIATION_EVIDENCE_KEYS = keySet;
  instance.env.LEDGER_RECONCILIATION_EVIDENCE_ISSUERS = ALLOWED_ISSUERS;
  const task = {
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    executorId: WORKER_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    agentRound: 0,
  };
  const result = await createTaskWithAdmission(instance, {
    task,
    idempotencyKey: "create-" + taskId,
    inputHash: "c".repeat(64),
    now: NOW,
    workerKeySet: WORKER_KEYS,
    workerKid: "worker",
    provisionExecutionStart: true,
  });
  expect(result).toMatchObject({ created: true });
}

async function invokeClaim(instance, taskId, nowMs, options = {}) {
  const claimOperationId = options.claimOperationId ?? "claim-" + (taskId ?? "candidate") + "-" + nowMs;
  return instance.claimTask({
    workerId: WORKER_ID,
    workerAssertion: await workerAssertion("claimTask", nowMs, taskId, claimOperationId),
    claimOperationId,
    leaseMs: options.leaseMs ?? 100,
    now: nowMs,
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    ...(options.reconciliationEvidence
      ? { reconciliationEvidence: options.reconciliationEvidence }
      : {}),
  });
}

async function claim(instance, taskId, nowMs, options = {}) {
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
  try {
    return await invokeClaim(instance, taskId, nowMs, options);
  } finally {
    wallClock.mockRestore();
  }
}

async function claimAcrossWallClockAdvance(instance, taskId, nowMs, options, commitNowMs) {
  let wallClockMs = nowMs;
  let signalVerificationStarted;
  let releaseVerification;
  const verificationStarted = new Promise(resolve => {
    signalVerificationStarted = resolve;
  });
  const verificationGate = new Promise(resolve => {
    releaseVerification = resolve;
  });
  const originalVerify = crypto.subtle.verify.bind(crypto.subtle);
  const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wallClockMs);
  const verification = vi.spyOn(crypto.subtle, "verify").mockImplementation(
    async (algorithm, key, signature, data) => {
      const valid = await originalVerify(algorithm, key, signature, data);
      const algorithmName = typeof algorithm === "string" ? algorithm : algorithm.name;
      if (algorithmName === "Ed25519") {
        signalVerificationStarted();
        await verificationGate;
      }
      return valid;
    },
  );

  try {
    const pendingClaim = invokeClaim(instance, taskId, nowMs, options);
    await verificationStarted;
    wallClockMs = commitNowMs;
    releaseVerification();
    return await pendingClaim;
  } finally {
    releaseVerification();
    verification.mockRestore();
    wallClock.mockRestore();
  }
}
describe("OrchestratorLedger trusted reconciliation evidence", () => {
  it("requires issuer-bound, unique Ed25519 public keys and an approved issuer policy", async () => {
    const { keySet } = await evidenceKeyMaterial();
    expect(validateReconciliationEvidenceConfig(keySet, ALLOWED_ISSUERS)).toBe(true);
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify({ evidence: "b".repeat(64) }),
      ALLOWED_ISSUERS,
    )).toBe(false);
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify({
        evidence: { issuer: "trusted-reconciliation-authority", secret: "b".repeat(64) },
      }),
      ALLOWED_ISSUERS,
    )).toBe(false);
    expect(validateReconciliationEvidenceConfig(
      keySet,
      JSON.stringify(["trusted-reconciliation-authority"]),
    )).toBe(false);

    const duplicatePublicKeySet = JSON.parse(keySet);
    duplicatePublicKeySet.foreign.publicKey = duplicatePublicKeySet.evidence.publicKey;
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify(duplicatePublicKeySet),
      ALLOWED_ISSUERS,
    )).toBe(false);

    // Duplicate raw JSON member names must be rejected before JSON.parse can
    // collapse the duplicate KID and hide the ambiguity.
    const parsedKeys = JSON.parse(keySet);
    const duplicateKidEntry = JSON.stringify(parsedKeys.evidence);
    const duplicateKidSet = `{"evidence":${duplicateKidEntry},"evidence":${duplicateKidEntry}}`;
    expect(validateReconciliationEvidenceConfig(
      duplicateKidSet,
      ALLOWED_ISSUERS,
    )).toBe(false);

    const formattedKeySet = JSON.stringify(JSON.parse(keySet), null, "\t");
    expect(validateReconciliationEvidenceConfig(
      formattedKeySet,
      ALLOWED_ISSUERS,
    )).toBe(true);

    // Escaped JSON names decode to the same member name and must not bypass the duplicate check.
    const escapedDuplicateNestedIssuerSet =
      `{"evidence":{"issuer":"trusted-reconciliation-authority","\\u0069ssuer":"trusted-reconciliation-authority","publicKey":${JSON.stringify(parsedKeys.evidence.publicKey)}}}`;
    expect(validateReconciliationEvidenceConfig(
      escapedDuplicateNestedIssuerSet,
      ALLOWED_ISSUERS,
    )).toBe(false);

    const duplicateNestedIssuerSet =
      `{"evidence":{"issuer":"trusted-reconciliation-authority","issuer":"trusted-reconciliation-authority","publicKey":${JSON.stringify(parsedKeys.evidence.publicKey)}}}`;
    expect(validateReconciliationEvidenceConfig(
      duplicateNestedIssuerSet,
      ALLOWED_ISSUERS,
    )).toBe(false);
  });

  it("does not let a caller-supplied future timestamp advance the Ledger clock", async () => {
    const taskId = "task-reconciliation-caller-clock-injection";
    const ledger = ledgerFor("trusted-reconciliation-caller-clock-injection");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_ledger_clock (clock_domain, last_seen_ms) VALUES (?, ?)",
        "worker:" + WORKER_ID,
        NOW,
      );
      const wallClock = vi.spyOn(Date, "now").mockReturnValue(NOW);
      try {
        const futureNow = NOW + 60_000;
        const futureClaim = await invokeClaim(instance, taskId, futureNow, { leaseMs: 100 });
        expect(futureClaim).toEqual({
          claimed: false,
          reason: "AUTHENTICATED_WORKER_REQUIRED",
        });
        const clockBefore = [];
        const clockAfter = instance.ctx.storage.sql.exec(
          "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
          "worker:" + WORKER_ID,
        ).toArray();
        expect(clockAfter).toEqual([{ last_seen_ms: NOW }]);

        const validClaim = await invokeClaim(instance, taskId, NOW, { leaseMs: 100 });
        expect(validClaim).toMatchObject({
          claimed: true,
          workerId: WORKER_ID,
          leaseGeneration: 1,
        });

        const directory = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID));
        const reservations = await runInDurableObject(directory, directoryInstance => (
          directoryInstance.ctx.storage.sql.exec(
            "SELECT start_reservation_id FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
            TENANT_ID, PROJECT_ID, taskId,
          ).toArray()
        ));
        expect(reservations).toHaveLength(1);
      } finally {
        wallClock.mockRestore();
      }
    });
  });

  it("atomically consumes valid evidence once, increments the lease generation, and preserves stale-worker fencing", async () => {
    const taskId = "task-reconciliation-positive";
    const ledger = ledgerFor("trusted-reconciliation-positive");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);

      const initial = await claim(instance, taskId, NOW, { leaseMs: 100 });
      expect(initial).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        reconciliationRequired: false,
      });

      const recoveryAt = NOW + 101;
      const evidence = await makeEvidence({
        taskId,
        priorGeneration: 1,
        evidenceId: "evidence-positive-00000001",
        issuedAt: recoveryAt,
      });
      const recovered = await claim(instance, taskId, recoveryAt, {
        leaseMs: 5_000,
        reconciliationEvidence: evidence,
      });
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        reconciliationRequired: true,
      });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 2,
        lease_until: recoveryAt + 5_000,
        updated_at: recoveryAt,
      });
      expect(sql.exec(
        "SELECT evidence_id, evidence_hash, task_id, prior_generation, issuer, issued_at, expires_at, consumed_at, tenant_id, project_id FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        evidence.evidenceId,
      ).one()).toMatchObject({
        evidence_id: evidence.evidenceId,
        task_id: taskId,
        prior_generation: 1,
        issuer: "trusted-reconciliation-authority",
        issued_at: recoveryAt,
        expires_at: recoveryAt + 60_000,
        consumed_at: recoveryAt,
        tenant_id: TENANT_ID,
        project_id: PROJECT_ID,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE task_id = ?",
        taskId,
      ).one().count).toBe(1);

      const staleRenewal = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: await workerAssertion("renewLease", recoveryAt, taskId),
        leaseGeneration: initial.leaseGeneration,
        leaseMs: 5_000,
        now: recoveryAt,
      });
      expect(staleRenewal).toEqual({ renewed: false, reason: "LEASE_FENCE_MISMATCH" });

      const replayAt = recoveryAt + 5_001;
      const replayedEvidence = await makeEvidence({
        taskId,
        priorGeneration: 2,
        evidenceId: evidence.evidenceId,
        issuedAt: replayAt,
      });
      const replay = await claim(instance, taskId, replayAt, {
        leaseMs: 5_000,
        reconciliationEvidence: replayedEvidence,
      });
      expect(replay).toEqual({ claimed: false, reason: "RECONCILIATION_REQUIRED" });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 2,
        lease_until: recoveryAt + 5_000,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE task_id = ?",
        taskId,
      ).one().count).toBe(1);
    });
  });

  it("rejects reconciliation evidence that expires during asynchronous verification without changing lease state", async () => {
    const taskId = "task-reconciliation-evidence-expiry-race";
    const ledger = ledgerFor("trusted-reconciliation-evidence-expiry-race");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);
      const initial = await claim(instance, taskId, NOW, { leaseMs: 100 });
      expect(initial).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const recoveryAt = NOW + 101;
      const evidence = await makeEvidence({
        taskId,
        priorGeneration: 1,
        evidenceId: "evidence-expiry-race-00000001",
        issuedAt: recoveryAt,
        expiresAt: recoveryAt + 2_000,
      });
      const rejected = await claimAcrossWallClockAdvance(
        instance,
        taskId,
        recoveryAt,
        { leaseMs: 5_000, reconciliationEvidence: evidence },
        recoveryAt + 2_001,
      );
      expect(rejected).toEqual({ claimed: false, reason: "RECONCILIATION_REQUIRED" });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 1,
        lease_until: NOW + 100,
        updated_at: NOW,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        evidence.evidenceId,
      ).one().count).toBe(0);
    });
  });

  it("observes a lease that expires during asynchronous reconciliation verification", async () => {
    const taskId = "task-reconciliation-lease-expiry-race";
    const ledger = ledgerFor("trusted-reconciliation-lease-expiry-race");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);
      const initial = await claim(instance, taskId, NOW, { leaseMs: 500 });
      expect(initial).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const recoveryAt = NOW + 400;
      const commitAt = NOW + 501;
      const evidence = await makeEvidence({
        taskId,
        priorGeneration: 1,
        evidenceId: "evidence-lease-race-00000001",
        issuedAt: recoveryAt,
      });
      const recovered = await claimAcrossWallClockAdvance(
        instance,
        taskId,
        recoveryAt,
        { leaseMs: 5_000, reconciliationEvidence: evidence },
        commitAt,
      );
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        reconciliationRequired: true,
        leaseUntil: commitAt + 5_000,
      });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 2,
        lease_until: commitAt + 5_000,
        updated_at: commitAt,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        evidence.evidenceId,
      ).one().count).toBe(1);
    });
  });

  it("rejects a claim that uses one issuer's key while naming another approved issuer", async () => {
    const taskId = "task-reconciliation-cross-issuer";
    const ledger = ledgerFor("trusted-reconciliation-cross-issuer");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);
      const initial = await claim(instance, taskId, NOW, { leaseMs: 100 });
      expect(initial).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const recoveryAt = NOW + 101;
      // This envelope is signed by KID "evidence", but claims a different,
      // otherwise-approved issuer. The verifier must bind each KID to one issuer.
      const evidence = await makeEvidence({
        taskId,
        priorGeneration: 1,
        evidenceId: "evidence-cross-issuer-0001",
        issuer: "other-approved-authority",
        issuedAt: recoveryAt,
        kid: "evidence",
      });
      const rejected = await claim(instance, taskId, recoveryAt, {
        leaseMs: 5_000,
        reconciliationEvidence: evidence,
      });
      expect(rejected).toEqual({ claimed: false, reason: "RECONCILIATION_REQUIRED" });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 1,
        lease_until: NOW + 100,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);

      // The matching key/issuer pair remains valid after rejecting the substitution.
      const validEvidence = await makeEvidence({
        taskId,
        priorGeneration: 1,
        evidenceId: "evidence-cross-issuer-valid-0001",
        issuer: "other-approved-authority",
        issuedAt: recoveryAt,
        kid: "foreign",
      });
      const accepted = await claim(instance, taskId, recoveryAt, {
        leaseMs: 5_000,
        reconciliationEvidence: validEvidence,
      });
      expect(accepted).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        reconciliationRequired: true,
      });
    });
  });

  it.each([
    ["unauthorized issuer", async ({ taskId, at }) => makeEvidence({
      taskId, priorGeneration: 1, evidenceId: "evidence-wrong-issuer-0001",
      issuer: "unapproved-reconciliation-issuer", issuedAt: at,
    })],
    ["altered signed generation", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-altered-generation-0001",
        issuedAt: at,
      });
      return { ...evidence, priorGeneration: 2 };
    }],
    ["tampered Ed25519 signature", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-tampered-signature-001",
        issuedAt: at,
      });
      const separator = evidence.signature.lastIndexOf(".") + 1;
      const encodedSignature = evidence.signature.slice(separator);
      const replacement = encodedSignature[0] === "A" ? "B" : "A";
      return {
        ...evidence,
        signature: evidence.signature.slice(0, separator) + replacement + encodedSignature.slice(1),
      };
    }],
    ["non-canonical signature pad bits", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-noncanonical-signature-01",
        issuedAt: at,
      });
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const separator = evidence.signature.lastIndexOf(".") + 1;
      const encodedSignature = evidence.signature.slice(separator);
      const lastValue = alphabet.indexOf(encodedSignature.at(-1));
      const alternateLast = alphabet[(lastValue & 0b110000) | ((lastValue + 1) & 0b1111)];
      return {
        ...evidence,
        signature: evidence.signature.slice(0, -1) + alternateLast,
      };
    }],
    ["wrong tenant scope", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-wrong-tenant-0001", issuedAt: at,
      });
      return { ...evidence, tenantId: "tenant-foreign" };
    }],
    ["wrong project scope", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-wrong-project-0001", issuedAt: at,
      });
      return { ...evidence, projectId: "project-foreign" };
    }],
    ["wrong previous lease owner", async ({ taskId, at }) => makeEvidence({
      taskId, priorGeneration: 1, evidenceId: "evidence-wrong-owner-00001", issuedAt: at,
      previousOwnerId: "worker-foreign",
    })],
    ["wrong audience", async ({ taskId, at }) => makeEvidence({
      taskId, priorGeneration: 1, evidenceId: "evidence-wrong-audience-001", issuedAt: at,
      audience: "different-ledger",
    })],
    ["wrong operation", async ({ taskId, at }) => makeEvidence({
      taskId, priorGeneration: 1, evidenceId: "evidence-wrong-operation-01", issuedAt: at,
      operation: "claimTask",
    })],
    ["legacy v1 signature format", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-legacy-v1-0001", issuedAt: at,
      });
      return { ...evidence, signature: "v1." + evidence.signature.slice(3) };
    }],
    ["expired evidence", async ({ taskId, at }) => makeEvidence({
      taskId, priorGeneration: 1, evidenceId: "evidence-expired-00000001",
      issuedAt: at - 60_001, expiresAt: at - 1,
    })],
  ])("rejects %s without changing the existing lease or consuming evidence", async (label, buildEvidence) => {
    const taskId = "task-reconciliation-negative-" + label.replace(/[^a-z]+/gi, "-").toLowerCase();
    const ledger = ledgerFor("trusted-reconciliation-negative-" + label.replace(/[^a-z]+/gi, "-").toLowerCase());
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);
      const initial = await claim(instance, taskId, NOW, { leaseMs: 100 });
      expect(initial).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const recoveryAt = NOW + 101;
      const evidence = await buildEvidence({ taskId, at: recoveryAt });
      const rejected = await claim(instance, taskId, recoveryAt, {
        leaseMs: 5_000,
        reconciliationEvidence: evidence,
      });
      expect(rejected).toEqual({ claimed: false, reason: "RECONCILIATION_REQUIRED" });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        worker_id: WORKER_ID,
        lease_generation: 1,
        lease_until: NOW + 100,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_reconciliation_evidence WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);
    });
  });


function assertionJti(token) {
  const payload = token.split(".")[2];
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return JSON.parse(binary).jti;
}

function claimOperationIdFromAssertion(token) {
  const payload = token.split(".")[2];
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return JSON.parse(binary).claimOperationId;
}

async function claimWithAssertion(instance, taskId, nowMs, assertion, options = {}) {
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
  try {
    return await instance.claimTask({
      workerId: WORKER_ID,
      workerAssertion: assertion,
      claimOperationId: options.claimOperationId ?? claimOperationIdFromAssertion(assertion),
      leaseMs: options.leaseMs ?? 100,
      now: nowMs,
      taskId,
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      ...(options.reconciliationEvidence
        ? { reconciliationEvidence: options.reconciliationEvidence }
        : {}),
    });
  } finally {
    wallClock.mockRestore();
  }
}


  it("keeps an expired lease fenced when reconciliation evidence is caller-controlled", async () => {
    const taskId = "task-reconciliation-caller-evidence-not-authority";
    const ledger = ledgerFor("trusted-reconciliation-caller-evidence-not-authority");
    await runInDurableObject(ledger, async instance => {
      await createScheduledTask(instance, taskId);

      const initialAssertion = await workerAssertion("claimTask", NOW, taskId);
      const initialJti = assertionJti(initialAssertion);
      const first = await claimWithAssertion(instance, taskId, NOW, initialAssertion, { leaseMs: 100 });
      expect(first).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        leaseUntil: NOW + 100,
      });

      const sql = instance.ctx.storage.sql;
      const initialLease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();
      const initialTask = sql.exec(
        "SELECT state, version, updated_at FROM orchestrator_tasks WHERE task_id = ?",
        taskId,
      ).one();
      const outboxBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events",
      ).one().count;

      const expiredAt = NOW + 101;
      const noEvidenceAssertion = await workerAssertion("claimTask", expiredAt, taskId);
      const noEvidenceJti = assertionJti(noEvidenceAssertion);
      await expect(claimWithAssertion(
        instance, taskId, expiredAt, noEvidenceAssertion, { leaseMs: 100 },
      )).resolves.toEqual({
        claimed: false,
        reason: "RECONCILIATION_REQUIRED",
      });

      const forgedAssertion = await workerAssertion("claimTask", expiredAt, taskId);
      const forgedJti = assertionJti(forgedAssertion);
      await expect(claimWithAssertion(
        instance,
        taskId,
        expiredAt,
        forgedAssertion,
        {
          leaseMs: 100,
          reconciliationEvidence: {
            checked: true,
            priorGeneration: first.leaseGeneration,
            evidenceRef: "github://caller-controlled/reference",
          },
        },
      )).resolves.toEqual({
        claimed: false,
        reason: "RECONCILIATION_REQUIRED",
      });

      const renewalAssertion = await workerAssertion("renewLease", expiredAt, taskId);
      const renewalJti = assertionJti(renewalAssertion);
      await expect(instance.renewLease({
        taskId,
        workerId: WORKER_ID,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerAssertion: renewalAssertion,
        leaseGeneration: first.leaseGeneration,
        leaseMs: 30_000,
        now: expiredAt,
      })).resolves.toEqual({
        renewed: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      const releaseAssertion = await workerAssertion("releaseLease", expiredAt, taskId);
      const releaseJti = assertionJti(releaseAssertion);
      await expect(instance.releaseLease({
        taskId,
        workerId: WORKER_ID,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerAssertion: releaseAssertion,
        leaseGeneration: first.leaseGeneration,
        now: expiredAt,
      })).resolves.toEqual({
        released: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      const transitionAssertion = await workerAssertion("transitionTask", expiredAt, taskId);
      const transitionJti = assertionJti(transitionAssertion);
      await expect(instance.transitionTask({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: 1,
        expectedState: "SCHEDULED",
        nextState: "RUNNING",
        actor: { id: WORKER_ID, role: "agent" },
        evidence: { type: "caller-asserted-not-authority" },
        now: expiredAt,
        workerId: WORKER_ID,
        workerAssertion: transitionAssertion,
        leaseGeneration: first.leaseGeneration,
      })).resolves.toEqual({
        updated: false,
        reason: "LEASE_FENCE_MISMATCH",
      });

      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one()).toEqual(initialLease);
      expect(sql.exec(
        "SELECT state, version, updated_at FROM orchestrator_tasks WHERE task_id = ?",
        taskId,
      ).one()).toEqual(initialTask);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks",
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events",
      ).one().count).toBe(outboxBefore);

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        initialJti,
      ).one().count).toBe(1);
      for (const jti of [
        noEvidenceJti,
        forgedJti,
        renewalJti,
        releaseJti,
        transitionJti,
      ]) {
        expect(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
          jti,
        ).one().count).toBe(0);
      }

      // Fail-closed operations may advance the trusted Worker clock, but cannot
      // mutate lease/task state or consume the rejected operation assertions.
      const workerClockHighWater = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + WORKER_ID,
      ).one().last_seen_ms;
      expect(Number.isSafeInteger(workerClockHighWater)).toBe(true);
      expect(workerClockHighWater).toBeGreaterThanOrEqual(expiredAt);
    });
  });
});
