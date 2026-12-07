import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson } from "../orchestrator-protocol.js";
import { createTaskAdmissionGrant, taskAdmissionRequestDigest, verifyPlatformAdmissionProofs, verifyTaskAdmissionGrant } from "../orchestrator-admission.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeSignedGrant(issuer) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    action: "task.create",
    admissionId: "admission-platform-01",
    aud: "orchestrator-ledger",
    exp: now + 120,
    iat: now,
    idempotencyKeyDigest: "1".repeat(64),
    inputHash: "2".repeat(64),
    iss: issuer,
    jti: "admission-jti-platform-01",
    membershipId: "membership-platform-01",
    membershipVersion: 3,
    policyDecisionId: "policy-decision-platform-01",
    policyRuleResourceDigest: "*",
    policyRuleVersion: 7,
    policyScopeEpoch: 5,
    projectId: "project-platform-01",
    resourceDigest: "3".repeat(64),
    signerKeysetVersion: 1,
    sub: "principal-platform-01",
    taskDigest: "4".repeat(64),
    taskId: "task-platform-01",
    tenantId: "tenant-platform-01",
    v: 1,
  };
  const payload = base64url(Buffer.from(canonicalJson(claims), "utf8"));
  const signingInput = "ad1.platform-key-01." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    pair.privateKey,
    new TextEncoder().encode(signingInput),
  ));
  claims.requestDigest = await taskAdmissionRequestDigest({
    principalId: claims.sub,
    tenantId: claims.tenantId,
    projectId: claims.projectId,
    taskId: claims.taskId,
    taskDigest: claims.taskDigest,
    action: claims.action,
    resourceDigest: claims.resourceDigest,
    idempotencyKeyDigest: claims.idempotencyKeyDigest,
    inputHash: claims.inputHash,
    admissionId: claims.admissionId,
  });
  claims.schedulerAssertionDigest = "5".repeat(64);
  claims.directoryReceiptDigest = "6".repeat(64);
  const updatedPayload = base64url(Buffer.from(canonicalJson(claims), "utf8"));
  const updatedInput = "ad1.platform-key-01." + updatedPayload;
  const updatedSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(updatedInput),
  ));
  return {
    token: updatedInput + "." + base64url(updatedSignature),
    publicKeys: JSON.stringify({ "platform-key-01": publicJwk }),
    claims,
    expected: {
      principalId: claims.sub,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      taskDigest: claims.taskDigest,
      action: claims.action,
      resourceDigest: claims.resourceDigest,
      idempotencyKeyDigest: claims.idempotencyKeyDigest,
      inputHash: claims.inputHash,
      membershipId: claims.membershipId,
      membershipVersion: claims.membershipVersion,
      policyScopeEpoch: claims.policyScopeEpoch,
      policyRuleVersion: claims.policyRuleVersion,
      policyRuleResourceDigest: claims.policyRuleResourceDigest,
      policyDecisionId: claims.policyDecisionId,
      admissionId: claims.admissionId,
      signerKeysetVersion: claims.signerKeysetVersion,
      requestDigest: claims.requestDigest,
      schedulerAssertionDigest: claims.schedulerAssertionDigest,
      directoryReceiptDigest: claims.directoryReceiptDigest,
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      nowMs: Date.now(),
    },
  };
}

test("Ledger Grant verifier accepts only the independent Platform Admission Signer issuer", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const verified = await verifyTaskAdmissionGrant(
    grant.publicKeys,
    grant.token,
    grant.expected,
  );
  assert.equal(verified.iss, "platform-admission-signer");
  assert.equal(verified.aud, "orchestrator-ledger");
  assert.equal(verified.tenantId, grant.expected.tenantId);
});

test("Ledger Grant verifier rejects a TenantDirectory-issued final Task Admission Grant", async () => {
  const grant = await makeSignedGrant("tenant-directory");
  await assert.rejects(
    verifyTaskAdmissionGrant(grant.publicKeys, grant.token, grant.expected),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});


test("final Task Admission Grant construction requires both independently signed authorization proofs", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  delete privateJwk.alg;
  const privateKeySet = JSON.stringify({ "platform-key-01": privateJwk });

  await assert.rejects(
    createTaskAdmissionGrant(privateKeySet, "platform-key-01", grant.expected),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});


test("accepts matching Scheduler and TenantDirectory signed proofs bound to one canonical request", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const proofs = await createPlatformAdmissionProofFixture(grant.expected, grant.expected.nowMs);
  let verified;
  try {
    verified = await verifyPlatformAdmissionProofs(proofs, grant.expected);
  } catch (error) {
    assert.fail("proof verification failed at " + (error.proofStage ?? "unknown-stage"));
  }
  assert.equal(verified.requestDigest, proofs.requestDigest);
  assert.equal(verified.schedulerAssertionDigest, proofs.schedulerAssertionDigest);
  assert.equal(verified.directoryReceiptDigest, proofs.directoryReceiptDigest);
});

test("rejects a forged Scheduler Assertion signature", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const proofs = await createPlatformAdmissionProofFixture(grant.expected, grant.expected.nowMs);
  const parts = proofs.schedulerAssertion.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  await assert.rejects(
    verifyPlatformAdmissionProofs({ ...proofs, schedulerAssertion: parts.join(".") }, grant.expected),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects cross-tenant request substitution and denied Directory policy receipts", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const proofs = await createPlatformAdmissionProofFixture(grant.expected, grant.expected.nowMs);
  await assert.rejects(
    verifyPlatformAdmissionProofs(proofs, { ...grant.expected, tenantId: "tenant-foreign" }),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
  const denied = await createPlatformAdmissionProofFixture(
    grant.expected,
    grant.expected.nowMs,
    { directoryDecision: "deny" },
  );
  await assert.rejects(
    verifyPlatformAdmissionProofs(denied, grant.expected),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects expired Scheduler and Directory proofs using the host clock", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const expiredIssuedAt = Math.floor(Date.now() / 1000) - 600;
  const expiredExpected = {
    ...grant.expected,
    issuedAt: expiredIssuedAt,
    expiresAt: expiredIssuedAt + 120,
  };
  const expiredProofs = await createPlatformAdmissionProofFixture(
    expiredExpected,
    expiredIssuedAt * 1000,
  );
  await assert.rejects(
    verifyPlatformAdmissionProofs(expiredProofs, expiredExpected),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects future-dated Scheduler and Directory proofs despite caller future-clock overrides", async () => {
  const grant = await makeSignedGrant("platform-admission-signer");
  const callerFutureNowMs = Date.now() + 120_000;
  const futureIssuedAt = Math.floor(callerFutureNowMs / 1000);
  const futureExpected = {
    ...grant.expected,
    issuedAt: futureIssuedAt,
    expiresAt: futureIssuedAt + 120,
  };
  const futureProofs = await createPlatformAdmissionProofFixture(
    futureExpected,
    callerFutureNowMs,
  );

  await assert.rejects(
    verifyPlatformAdmissionProofs(
      futureProofs,
      { ...futureExpected, nowMs: callerFutureNowMs },
    ),
    error => error?.code === "TASK_ADMISSION_INVALID" &&
      error.proofStage === "scheduler-signature",
  );

  await assert.rejects(
    verifyPlatformAdmissionProofs(
      { ...futureProofs, nowMs: callerFutureNowMs },
      { ...futureExpected, nowMs: callerFutureNowMs },
    ),
    error => error?.code === "TASK_ADMISSION_INVALID" &&
      error.proofStage === "proof-context",
  );

  const signerPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", signerPair.privateKey);
  delete privateJwk.alg;
  await assert.rejects(
    createTaskAdmissionGrant(
      JSON.stringify({ "signer-key-01": privateJwk }),
      "signer-key-01",
      { ...futureExpected, nowMs: callerFutureNowMs },
      futureProofs,
    ),
    error => error?.code === "TASK_ADMISSION_INVALID",
  );
});
