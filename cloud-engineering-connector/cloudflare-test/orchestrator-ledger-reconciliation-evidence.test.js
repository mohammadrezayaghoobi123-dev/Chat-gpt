import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createAgentWorkerAssertion,
  createScheduledWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import { validateReconciliationEvidenceConfig } from "../orchestrator-reconciliation-evidence.js";

const NOW = 1_800_000_000_000;
const TENANT_ID = "tenant-reconciliation";
const PROJECT_ID = "project-reconciliation";
const WORKER_ID = "worker-reconciliation";
const WORKER_KEYS = JSON.stringify({ worker: "a".repeat(64) });
const EVIDENCE_SECRET = "b".repeat(64);
const FOREIGN_SECRET = "c".repeat(64);
const SIGNING_SECRETS = { evidence: EVIDENCE_SECRET, foreign: FOREIGN_SECRET };
const EVIDENCE_KEYS = JSON.stringify({
  evidence: { issuer: "trusted-reconciliation-authority", secret: EVIDENCE_SECRET },
  foreign: { issuer: "other-approved-authority", secret: FOREIGN_SECRET },
});
const ALLOWED_ISSUERS = JSON.stringify(["trusted-reconciliation-authority", "other-approved-authority"]);

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function decodeHex(value) {
  return Uint8Array.from(value.match(/.{2}/g), pair => Number.parseInt(pair, 16));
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
  issuedAt,
  expiresAt = issuedAt + 60_000,
  kid = "evidence",
}) {
  const claims = {
    taskId,
    priorGeneration,
    evidenceId,
    issuer,
    issuedAt,
    expiresAt,
  };
  const signedClaims = { v: 1, ...claims };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
  const signingInput = "v1." + kid + "." + payload;
  const signerSecret = SIGNING_SECRETS[kid];
  if (!signerSecret) throw new TypeError("Unknown test reconciliation KID.");
  const key = await crypto.subtle.importKey(
    "raw",
    decodeHex(signerSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput),
  ));
  return {
    ...claims,
    signature: "v1." + kid + "." + encodeBase64Url(signature),
  };
}

async function workerAssertion(operation, nowMs, taskId) {
  return createAgentWorkerAssertion(WORKER_KEYS, "worker", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    nowMs,
  });
}

async function createScheduledTask(instance, taskId) {
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
  instance.env.LEDGER_RECONCILIATION_EVIDENCE_KEYS = EVIDENCE_KEYS;
  instance.env.LEDGER_RECONCILIATION_EVIDENCE_ISSUERS = ALLOWED_ISSUERS;
  const assertion = await createScheduledWorkerAssertion(WORKER_KEYS, "worker", {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: NOW,
  });
  const result = await instance.createTask({
    task: {
      taskId,
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      executorId: WORKER_ID,
      state: "SCHEDULED",
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
      agentRound: 0,
    },
    idempotencyKey: "create-" + taskId,
    inputHash: "c".repeat(64),
    now: NOW,
    workerId: "orchestrator-scheduler",
    workerAssertion: assertion,
  });
  expect(result).toMatchObject({ created: true });
}

async function claim(instance, taskId, nowMs, options = {}) {
  return instance.claimTask({
    workerId: WORKER_ID,
    workerAssertion: await workerAssertion("claimTask", nowMs, taskId),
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

describe("OrchestratorLedger trusted reconciliation evidence", () => {
  it("requires a strict KID-to-issuer mapping and an allowed issuer for every configured key", () => {
    expect(validateReconciliationEvidenceConfig(EVIDENCE_KEYS, ALLOWED_ISSUERS)).toBe(true);
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify({ evidence: EVIDENCE_SECRET }),
      ALLOWED_ISSUERS,
    )).toBe(false);
    expect(validateReconciliationEvidenceConfig(
      EVIDENCE_KEYS,
      JSON.stringify(["trusted-reconciliation-authority"]),
    )).toBe(false);
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify({
        evidence: { issuer: "trusted-reconciliation-authority", secret: EVIDENCE_SECRET },
        foreign: { issuer: "other-approved-authority", secret: EVIDENCE_SECRET },
      }),
      ALLOWED_ISSUERS,
    )).toBe(false);
  });

  it("accepts a verifier-only Ed25519 public-key set and rejects symmetric secret material", async () => {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const publicKey = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const publicKeySet = JSON.stringify({
      evidence: { issuer: "trusted-reconciliation-authority", publicKey },
    });

    expect(validateReconciliationEvidenceConfig(publicKeySet, ALLOWED_ISSUERS)).toBe(true);
    expect(validateReconciliationEvidenceConfig(
      JSON.stringify({
        evidence: { issuer: "trusted-reconciliation-authority", secret: "d".repeat(64) },
      }),
      ALLOWED_ISSUERS,
    )).toBe(false);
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
    ["tampered MAC", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-tampered-mac-0001",
        issuedAt: at,
      });
      const separator = evidence.signature.lastIndexOf(".") + 1;
      const mac = evidence.signature.slice(separator);
      const replacement = mac[0] === "A" ? "B" : "A";
      return {
        ...evidence,
        signature: evidence.signature.slice(0, separator) + replacement + mac.slice(1),
      };
    }],
    ["non-canonical MAC pad bits", async ({ taskId, at }) => {
      const evidence = await makeEvidence({
        taskId, priorGeneration: 1, evidenceId: "evidence-noncanonical-mac-0001",
        issuedAt: at,
      });
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const separator = evidence.signature.lastIndexOf(".") + 1;
      const mac = evidence.signature.slice(separator);
      const lastValue = alphabet.indexOf(mac.at(-1));
      const alternateLast = alphabet[(lastValue & 0b111100) | ((lastValue + 1) & 0b11)];
      return {
        ...evidence,
        signature: evidence.signature.slice(0, -1) + alternateLast,
      };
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
});
