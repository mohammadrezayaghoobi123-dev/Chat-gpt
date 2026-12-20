import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyExecutionStartPermit } from "../orchestrator-execution-permit.js";

const NOW_MS = 1_800_000_000_000;
const KEY_ID = "tenant-key-v1";

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function encodeBase64Url(bytes) {
  return bytesToBase64(bytes).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

async function makeSignedPermit({
  claimOverrides = {},
  expectedOverrides = {},
  keyId = KEY_ID,
  status = "active",
  verifyOnlyUntil = null,
  algorithm = "Ed25519",
  keySetTenantId = "tenant-alpha",
  canonical = true,
  duplicateVersion = false,
} = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const nowSeconds = Math.floor(NOW_MS / 1000);
  const expected = {
    tenantId: "tenant-alpha",
    projectId: "project-red",
    principalId: "principal-alpha",
    taskId: "task-42",
    taskDigest: "a".repeat(64),
    admissionId: "admission-42",
    admissionReceiptJti: "admission-jti-42",
    claimOperationId: "claim-operation-42",
    membershipId: "membership-42",
    membershipVersion: 3,
    policyScopeEpoch: 4,
    policyRuleVersion: 5,
    policyDecisionId: "policy-decision-42",
    policyRuleResourceDigest: "*",
    action: "task.create",
    resourceDigest: "b".repeat(64),
    taskVersion: 6,
    taskState: "SCHEDULED",
    executorId: "worker-alpha",
    startReservationId: "start-reservation-42",
    leaseGeneration: 7,
    requestDigest: "c".repeat(64),
    nowMs: NOW_MS,
    ...expectedOverrides,
  };
  const claims = {
    v: 1,
    iss: "tenant-directory",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    admissionId: expected.admissionId,
    admissionReceiptJti: expected.admissionReceiptJti,
    claimOperationId: expected.claimOperationId,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyDecisionId: expected.policyDecisionId,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    action: expected.action,
    resourceDigest: expected.resourceDigest,
    taskVersion: expected.taskVersion,
    taskState: expected.taskState,
    executorId: expected.executorId,
    startReservationId: expected.startReservationId,
    leaseGeneration: expected.leaseGeneration,
    requestDigest: expected.requestDigest,
    iat: nowSeconds - 1,
    exp: nowSeconds + 29,
    jti: "esp-test-42",
    ...claimOverrides,
  };
  const canonicalPayload = canonicalJson(claims);
  let payloadText = canonical ? canonicalPayload : JSON.stringify(claims);
  if (duplicateVersion) payloadText = '{"v":1,' + canonicalPayload.slice(1);
  const payload = encodeBase64Url(new TextEncoder().encode(payloadText));
  const signingInput = "esp1." + keyId + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(signingInput),
  ));
  const permit = signingInput + "." + encodeBase64Url(signature);
  const keyMetadata = {
    algorithm,
    status,
    publicKey: bytesToBase64(publicKeyBytes),
  };
  if (status === "verify_only") keyMetadata.verifyOnlyUntil = verifyOnlyUntil;
  const publicKeySet = canonicalJson({
    tenantId: keySetTenantId,
    keys: { [keyId]: keyMetadata },
  });
  return { expected, claims, keyId, permit, publicKeySet };
}

async function verify(fixture, overrides = {}) {
  return verifyExecutionStartPermit(
    fixture.publicKeySet,
    fixture.permit,
    { ...fixture.expected, ...overrides },
  );
}

describe("TenantDirectory Execution Start Permit verification", () => {
  it("verifies the Directory signature and exact Task, admission, policy, executor and generation scope", async () => {
    const fixture = await makeSignedPermit();
    const verified = await verify(fixture);

    expect(verified).toMatchObject({
      algorithm: "Ed25519",
      keyId: fixture.keyId,
      tenantId: fixture.expected.tenantId,
      projectId: fixture.expected.projectId,
      principalId: fixture.expected.principalId,
      taskId: fixture.expected.taskId,
      taskDigest: fixture.expected.taskDigest,
      admissionId: fixture.expected.admissionId,
      admissionReceiptJti: fixture.expected.admissionReceiptJti,
      membershipId: fixture.expected.membershipId,
      membershipVersion: fixture.expected.membershipVersion,
      policyScopeEpoch: fixture.expected.policyScopeEpoch,
      policyRuleVersion: fixture.expected.policyRuleVersion,
      policyDecisionId: fixture.expected.policyDecisionId,
      policyRuleResourceDigest: fixture.expected.policyRuleResourceDigest,
      action: fixture.expected.action,
      resourceDigest: fixture.expected.resourceDigest,
      taskVersion: fixture.expected.taskVersion,
      taskState: fixture.expected.taskState,
      executorId: fixture.expected.executorId,
      startReservationId: fixture.expected.startReservationId,
      leaseGeneration: fixture.expected.leaseGeneration,
      requestDigest: fixture.expected.requestDigest,
      jti: fixture.claims.jti,
      issuedAt: fixture.claims.iat,
      expiresAt: fixture.claims.exp,
    });
  });

  it.each([
    ["tenant", { tenantId: "tenant-beta" }],
    ["project", { projectId: "project-blue" }],
    ["principal", { principalId: "principal-beta" }],
    ["task", { taskId: "task-43" }],
    ["Task digest", { taskDigest: "d".repeat(64) }],
    ["Admission ID", { admissionId: "admission-43" }],
    ["Admission receipt JTI", { admissionReceiptJti: "admission-jti-43" }],
    ["membership", { membershipId: "membership-43" }],
    ["membership version", { membershipVersion: 4 }],
    ["policy epoch", { policyScopeEpoch: 5 }],
    ["policy rule version", { policyRuleVersion: 6 }],
    ["policy decision", { policyDecisionId: "policy-decision-43" }],
    ["policy resource selection", { policyRuleResourceDigest: "e".repeat(64) }],
    ["action", { action: "task.delete" }],
    ["resource", { resourceDigest: "f".repeat(64) }],
    ["Task version", { taskVersion: 7 }],
    ["Task state", { taskState: "RUNNING" }],
    ["executor", { executorId: "worker-beta" }],
    ["reservation", { startReservationId: "start-reservation-43" }],
    ["Lease generation", { leaseGeneration: 8 }],
    ["request digest", { requestDigest: "d".repeat(64) }],
  ])("rejects a correctly signed permit substituted to another %s", async (_label, override) => {
    const fixture = await makeSignedPermit();
    await expect(verify(fixture, override))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("rejects a modified signature without changing the permit claims", async () => {
    const fixture = await makeSignedPermit();
    const last = fixture.permit.slice(-1);
    const tampered = { ...fixture, permit: fixture.permit.slice(0, -1) + (last === "A" ? "B" : "A") };
    await expect(verify(tampered))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("rejects wrong issuer, audience, malformed canonical payload and duplicate JSON members", async () => {
    for (const claimOverrides of [
      { iss: "untrusted-directory" },
      { aud: "another-service" },
    ]) {
      const fixture = await makeSignedPermit({ claimOverrides });
      await expect(verify(fixture))
        .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
    }
    const nonCanonical = await makeSignedPermit({ canonical: false });
    await expect(verify(nonCanonical))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
    const duplicate = await makeSignedPermit({ duplicateVersion: true });
    await expect(verify(duplicate))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("accepts a verification-only key only before its explicit grace deadline", async () => {
    const verifyOnlyUntil = NOW_MS + 5_000;
    const fixture = await makeSignedPermit({
      status: "verify_only",
      verifyOnlyUntil,
    });
    await expect(verify(fixture, { nowMs: NOW_MS + 4_000 })).resolves.toMatchObject({
      keyId: fixture.keyId,
      algorithm: "Ed25519",
    });
    await expect(verify(fixture, { nowMs: verifyOnlyUntil }))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("rejects expired, future-issued and overlong permits at the supplied Ledger clock", async () => {
    const valid = await makeSignedPermit();
    await expect(verify(valid, { nowMs: valid.claims.exp * 1000 }))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const nowSeconds = Math.floor(NOW_MS / 1000);
    const withinClockSkew = await makeSignedPermit({
      claimOverrides: {
        iat: nowSeconds + 5,
        exp: nowSeconds + 35,
      },
    });
    await expect(verify(withinClockSkew))
      .resolves.toMatchObject({ issuedAt: nowSeconds + 5 });

    const futureIssued = await makeSignedPermit({
      claimOverrides: {
        iat: nowSeconds + 6,
        exp: nowSeconds + 36,
      },
    });
    await expect(verify(futureIssued))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const overlong = await makeSignedPermit({
      claimOverrides: {
        exp: Math.floor(NOW_MS / 1000) + 31,
      },
    });
    await expect(verify(overlong))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("rejects missing, revoked, wrong-tenant or non-Ed25519 trusted key metadata", async () => {
    const revoked = await makeSignedPermit({ status: "revoked" });
    await expect(verify(revoked))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const wrongTenant = await makeSignedPermit({ keySetTenantId: "tenant-beta" });
    await expect(verify(wrongTenant))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const wrongAlgorithm = await makeSignedPermit({ algorithm: "HS256" });
    await expect(verify(wrongAlgorithm))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const unknownKey = await makeSignedPermit({ keyId: "unknown-key" });
    const wrongKeySet = {
      ...unknownKey,
      publicKeySet: canonicalJson({
        tenantId: "tenant-alpha",
        keys: {
          "another-key": JSON.parse(unknownKey.publicKeySet).keys["unknown-key"],
        },
      }),
    };
    await expect(verify(wrongKeySet))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("rejects expected-scope objects with inherited properties or accessors", async () => {
    const fixture = await makeSignedPermit();
    const inherited = Object.assign(Object.create({ tenantId: "tenant-alpha" }), fixture.expected);
    await expect(verifyExecutionStartPermit(fixture.publicKeySet, fixture.permit, inherited))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });

    const accessor = { ...fixture.expected };
    Object.defineProperty(accessor, "tenantId", {
      enumerable: true,
      get() { return "tenant-alpha"; },
    });
    await expect(verifyExecutionStartPermit(fixture.publicKeySet, fixture.permit, accessor))
      .rejects.toMatchObject({ code: "EXECUTION_START_PERMIT_INVALID" });
  });

  it("preserves the permit JTI as the identity for atomic Ledger-side one-time consumption", async () => {
    const fixture = await makeSignedPermit();
    const first = await verify(fixture);
    const second = await verify(fixture);
    expect(first.jti).toBe("esp-test-42");
    expect(second.jti).toBe(first.jti);
  });
});
