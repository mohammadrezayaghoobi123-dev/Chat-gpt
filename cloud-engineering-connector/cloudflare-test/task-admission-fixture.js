import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";
import {
  admissionTextDigest, taskAdmissionGrantDigest, createTaskAdmissionGrant, taskAdmissionDigest,
} from "../orchestrator-admission.js";

async function makeAdmissionFixture({ suffix = crypto.randomUUID(), taskId, tenantId, projectId,
  idempotencyKey, inputHash, admissionId, jti, action = "task.create", resourceDigest,
  registryLinkageDigest, expiresInSeconds = 60 } = {}) {
  const now = Date.now();
  const issuedAt = Math.floor(now / 1000);
  const privateKeyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", privateKeyPair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", privateKeyPair.publicKey);
  // Chromium/Node implementations may include a non-standard EdDSA JWK alg label.
  // The protocol fixes Ed25519 through the WebCrypto algorithm parameter, so
  // omit the optional JWK alg member rather than accepting an ambiguous alias.
  delete privateJwk.alg;
  delete publicJwk.alg;
  // Defensive normalization: the public JWK export in this Workers runtime
  // includes a private-member property; never place it in a verifier key ring.
  delete publicJwk.d;
  const privateKeys = JSON.stringify({ test: privateJwk });
  const publicKeys = JSON.stringify({ test: publicJwk });
  const task = {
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
    principalId: "principal-admission-" + suffix,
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
    ...(registryLinkageDigest !== undefined ? { registryLinkageDigest } : {}),
    signerKeysetVersion: 1,
    jti: jti ?? "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + expiresInSeconds,
  };
  const proofs = await createPlatformAdmissionProofFixture(claims, now);
  const grant = await createTaskAdmissionGrant(privateKeys, "test", claims, proofs);
  return {
    now,
    task,
    idempotencyKey: idempotency,
    inputHash: hash,
    publicKeys,
    privateKeys,
    keyPolicy: { keysetVersion: 1, keyStatusSet: { test: { status: "active" } } },
    grant,
    claims,
    proofs,
    digest: await taskAdmissionGrantDigest(grant),
  };
}

export { makeAdmissionFixture };
