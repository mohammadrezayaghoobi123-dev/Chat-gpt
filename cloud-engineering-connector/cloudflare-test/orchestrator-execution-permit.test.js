import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyExecutionStartPermit } from "../orchestrator-execution-permit.js";

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function encodeBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
}

async function makeSignedPermit() {
  const nowMs = Date.now();
  const issuedAt = Math.floor(nowMs / 1000) - 1;
  const keyId = "tenant-key-v1";
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const expected = {
    tenantId: "tenant-alpha",
    projectId: "project-red",
    principalId: "principal-alpha",
    taskId: "task-42",
    taskDigest: "a".repeat(64),
    admissionId: "admission-42",
    admissionReceiptJti: "admission-jti-42",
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
    nowMs,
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
    iat: issuedAt,
    exp: issuedAt + 30,
    jti: "esp-test-42",
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "esp1." + keyId + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(signingInput),
  ));
  const permit = signingInput + "." + encodeBase64Url(signature);
  const publicKeySet = JSON.stringify({
    tenantId: expected.tenantId,
    keys: {
      [keyId]: {
        algorithm: "Ed25519",
        status: "active",
        publicKey: bytesToBase64(publicKeyBytes),
      },
    },
  });
  return { expected, claims, keyId, permit, publicKeySet };
}

describe("TenantDirectory Execution Start Permit verification", () => {
  it("verifies the Directory signature and exact Task, admission, policy, executor and generation scope", async () => {
    const fixture = await makeSignedPermit();
    const verified = await verifyExecutionStartPermit(
      fixture.publicKeySet,
      fixture.permit,
      fixture.expected,
    );

    expect(verified).toMatchObject({
      algorithm: "Ed25519",
      keyId: fixture.keyId,
      tenantId: fixture.expected.tenantId,
      projectId: fixture.expected.projectId,
      principalId: fixture.expected.principalId,
      taskId: fixture.expected.taskId,
      admissionId: fixture.expected.admissionId,
      admissionReceiptJti: fixture.expected.admissionReceiptJti,
      executorId: fixture.expected.executorId,
      startReservationId: fixture.expected.startReservationId,
      leaseGeneration: fixture.expected.leaseGeneration,
      requestDigest: fixture.expected.requestDigest,
      jti: fixture.claims.jti,
      issuedAt: fixture.claims.iat,
      expiresAt: fixture.claims.exp,
    });
  });
});
