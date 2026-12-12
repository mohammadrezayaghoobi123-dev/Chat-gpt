import { beforeAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import {
  validateRegistryAckEvidenceConfig,
  verifyRegistryAckEvidence,
} from "../registry-ack-evidence.js";

const TENANT_ID = "tenant-registry-ack";
const PROJECT_ID = "project-registry-ack";
const TASK_ID = "task-registry-ack";
const OPERATION_ID = "operation-registry-ack";
const OUTBOX_ID = "outbox-registry-ack";
const ISSUER = "independent-registry-ack-authority";
const KID = "registry-ack-2026-01";
const NOW = 1_800_000_000_000;
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const DIGEST_E = "e".repeat(64);

let keyPair;
let keySet;
let issuerPolicy;

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
}

beforeAll(async () => {
  keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  keySet = JSON.stringify({
    [KID]: { issuer: ISSUER, publicKey: encodeBase64Url(publicKey) },
  });
  issuerPolicy = JSON.stringify([ISSUER]);
});

function expectedContext(overrides = {}) {
  return {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    operationId: OPERATION_ID,
    outboxId: OUTBOX_ID,
    attemptNumber: 2,
    registryLinkageDigest: DIGEST_A,
    terminalReceiptDigest: DIGEST_B,
    claimRequestId: "claim-request-registry-ack",
    claimGeneration: 4,
    claimAssertionJti: "claim-assertion-jti-0004",
    claimAssertionDigest: DIGEST_C,
    reservationId: "reservation-registry-ack",
    reservationDigest: DIGEST_D,
    reservationKeyId: "directory-key-2026-01",
    ...overrides,
  };
}

async function makeEvidence(overrides = {}) {
  const context = expectedContext();
  const claims = {
    audience: "orchestrator-ledger",
    tenantId: context.tenantId,
    projectId: context.projectId,
    taskId: context.taskId,
    operation: "authorizeRegistryAck",
    operationId: context.operationId,
    outboxId: context.outboxId,
    attemptNumber: context.attemptNumber,
    registryLinkageDigest: context.registryLinkageDigest,
    terminalReceiptDigest: context.terminalReceiptDigest,
    claimRequestId: context.claimRequestId,
    claimGeneration: context.claimGeneration,
    claimAssertionJti: context.claimAssertionJti,
    claimAssertionDigest: context.claimAssertionDigest,
    reservationId: context.reservationId,
    reservationDigest: context.reservationDigest,
    reservationKeyId: context.reservationKeyId,
    jti: "registry-ack-evidence-jti-00000001",
    issuer: ISSUER,
    issuedAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
  const signedClaims = { v: 1, ...claims };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
  const signingInput = "v1." + KID + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  ));
  return {
    ...claims,
    signature: signingInput + "." + encodeBase64Url(signature),
  };
}

describe("independent Registry ACK evidence contract", () => {
  it("accepts only a bounded issuer-bound Ed25519 key configuration", () => {
    expect(validateRegistryAckEvidenceConfig(keySet, issuerPolicy)).toBe(true);
    expect(validateRegistryAckEvidenceConfig("", issuerPolicy)).toBe(false);
    expect(validateRegistryAckEvidenceConfig(keySet, "[]")).toBe(false);
    expect(validateRegistryAckEvidenceConfig(
      JSON.stringify({ [KID]: { issuer: ISSUER, publicKey: "not-a-key" } }),
      issuerPolicy,
    )).toBe(false);
    expect(validateRegistryAckEvidenceConfig(
      JSON.stringify({ [KID]: { issuer: "unapproved-issuer", publicKey: JSON.parse(keySet)[KID].publicKey } }),
      issuerPolicy,
    )).toBe(false);
  });

  it("verifies exact task, reservation, claim, linkage, terminal receipt and time scope", async () => {
    const evidence = await makeEvidence();
    const verified = await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
      ...expectedContext(),
      nowMs: NOW,
    });
    expect(verified).toMatchObject({
      audience: "orchestrator-ledger",
      operation: "authorizeRegistryAck",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      operationId: OPERATION_ID,
      outboxId: OUTBOX_ID,
      attemptNumber: 2,
      registryLinkageDigest: DIGEST_A,
      terminalReceiptDigest: DIGEST_B,
      claimGeneration: 4,
      claimAssertionJti: "claim-assertion-jti-0004",
      reservationId: "reservation-registry-ack",
      reservationKeyId: "directory-key-2026-01",
      issuer: ISSUER,
      kid: KID,
    });
  });

  it("rejects signature tampering and any cross-task or cross-operation substitution", async () => {
    const evidence = await makeEvidence();
    const tampered = { ...evidence, terminalReceiptDigest: DIGEST_E };
    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, tampered, {
      ...expectedContext(),
      nowMs: NOW,
    })).toBeNull();

    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
      ...expectedContext({ taskId: "task-substituted" }),
      nowMs: NOW,
    })).toBeNull();

    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
      ...expectedContext({ operationId: "operation-substituted" }),
      nowMs: NOW,
    })).toBeNull();

    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
      ...expectedContext({ registryLinkageDigest: DIGEST_E }),
      nowMs: NOW,
    })).toBeNull();
  });

  it("rejects expired, future-issued, overlong, wrong-audience and wrong-operation evidence", async () => {
    const cases = [
      { expiresAt: NOW },
      { issuedAt: NOW + 30_001, expiresAt: NOW + 60_000 },
      { issuedAt: NOW - 300_001, expiresAt: NOW + 60_000 },
      { audience: "tenant-directory" },
      { operation: "reconcileExpiredLease" },
    ];
    for (const overrides of cases) {
      const evidence = await makeEvidence(overrides);
      expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
        ...expectedContext(),
        nowMs: NOW,
      })).toBeNull();
    }
  });

  it("rejects unknown claims and issuer/key substitution", async () => {
    const evidence = await makeEvidence({ unexpected: "not-signed-by-contract" });
    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, evidence, {
      ...expectedContext(),
      nowMs: NOW,
    })).toBeNull();

    const issuerSubstitution = await makeEvidence({ issuer: "another-approved-looking-issuer" });
    expect(await verifyRegistryAckEvidence(keySet, issuerPolicy, issuerSubstitution, {
      ...expectedContext(),
      nowMs: NOW,
    })).toBeNull();
  });
});
