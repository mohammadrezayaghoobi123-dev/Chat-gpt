import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyPlatformSchedulerAssertion } from "../orchestrator-admission.js";

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeSchedulerProof(overrides = {}) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const nowMs = 1_800_000_000_000;
  const now = Math.floor(nowMs / 1000);
  const expected = {
    principalId: "service:shared-mcp-bearer",
    tenantId: "tenant-atomic",
    projectId: "project-primary",
    taskId: "task-atomic-001",
    taskDigest: "1".repeat(64),
    action: "task.create",
    resourceDigest: "2".repeat(64),
    idempotencyKeyDigest: "3".repeat(64),
    inputHash: "4".repeat(64),
    admissionId: "admission-atomic-001",
  };
  const requestDigest = await (await import("../orchestrator-admission.js")).taskAdmissionRequestDigest(expected);
  const claims = {
    v: 1,
    iss: "platform-scheduler",
    aud: "platform-admission-signer",
    sub: "orchestrator-scheduler",
    operation: "issueTaskAdmission",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    admissionId: expected.admissionId,
    requestDigest,
    jti: "scheduler-proof-atomic-0001",
    iat: now,
    exp: now + 120,
    ...overrides,
  };
  const signingInput = "psa1.scheduler-key-01." +
    encodeBase64Url(Buffer.from(canonicalJson(claims), "utf8"));
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(signingInput),
  ));
  return {
    token: signingInput + "." + encodeBase64Url(signature),
    publicKeys: JSON.stringify({ "scheduler-key-01": publicJwk }),
    expected,
    nowMs,
    claims,
  };
}

test("verifies a canonical Ed25519 Scheduler Assertion bound to the exact admission request", async () => {
  const proof = await makeSchedulerProof();
  const verified = await verifyPlatformSchedulerAssertion(
    proof.token, proof.expected, proof.publicKeys, proof.nowMs,
  );
  assert.equal(verified.claims.requestDigest, proof.claims.requestDigest);
  assert.equal(verified.claims.sub, "orchestrator-scheduler");
  assert.match(verified.digest, /^[a-f0-9]{64}$/);
});

test("rejects a forged Scheduler Assertion without accepting a mutated signature", async () => {
  const proof = await makeSchedulerProof();
  const last = proof.token.at(-1);
  const forged = proof.token.slice(0, -1) + (last === "A" ? "B" : "A");
  await assert.rejects(() => verifyPlatformSchedulerAssertion(
    forged, proof.expected, proof.publicKeys, proof.nowMs,
  ));
});

test("rejects cross-tenant request substitution even when the original assertion is valid", async () => {
  const proof = await makeSchedulerProof();
  await assert.rejects(() => verifyPlatformSchedulerAssertion(
    proof.token,
    { ...proof.expected, tenantId: "tenant-foreign" },
    proof.publicKeys,
    proof.nowMs,
  ));
});

test("rejects an expired Scheduler Assertion at the verifier's supplied time", async () => {
  const proof = await makeSchedulerProof();
  await assert.rejects(() => verifyPlatformSchedulerAssertion(
    proof.token, proof.expected, proof.publicKeys, proof.nowMs + 121_000,
  ));
});
