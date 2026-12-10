import test from "node:test";
import assert from "node:assert/strict";
import { createPlatformAdmissionProofFixture } from "../cloudflare-test/platform-admission-proof-fixture.js";

const admission = await import("../orchestrator-admission.js");

function requireFunction(name) {
  assert.equal(typeof admission[name], "function", name + " must be exported");
  return admission[name];
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return {
    privateKeys: JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) }),
    publicKeys: JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) }),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

function claims(nowMs = 1_800_000_000_000) {
  const issuedAt = Math.floor(nowMs / 1000);
  return {
    principalId: "principal-admission-01",
    action: "task.create",
    resourceDigest: "d".repeat(64),
    tenantId: "tenant-admission-01",
    projectId: "project-admission-01",
    taskId: "task-admission-01",
    taskDigest: "a".repeat(64),
    idempotencyKeyDigest: "b".repeat(64),
    inputHash: "c".repeat(64),
    membershipId: "membership-admission-01",
    membershipVersion: 7,
    policyScopeEpoch: 12,
    policyRuleVersion: 3,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-admission-01",
    admissionId: "admission-01",
    signerKeysetVersion: 1,
    jti: "jti-admission-01",
    issuedAt,
    expiresAt: issuedAt + 300,
  };
}

async function issueGrant(keys, expected) {
  const proofs = await createPlatformAdmissionProofFixture(
    expected,
    expected.issuedAt * 1000,
  );
  const token = await requireFunction("createTaskAdmissionGrant")(
    keys.privateKeys,
    "test",
    expected,
    proofs,
  );
  return {
    token,
    proofScope: {
      requestDigest: proofs.requestDigest,
      schedulerAssertionDigest: proofs.schedulerAssertionDigest,
      directoryReceiptDigest: proofs.directoryReceiptDigest,
    },
  };
}

test("normalizes the Task projection consistently before computing its digest", async () => {
  const normalizeTaskForAdmission = requireFunction("normalizeTaskForAdmission");
  const taskAdmissionDigest = requireFunction("taskAdmissionDigest");
  const normalized = normalizeTaskForAdmission({
    taskId: "task-normalize-01",
    tenantId: "tenant-normalize-01",
    projectId: "project-normalize-01",
    state: "SCHEDULED",
    version: 1,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  });
  assert.deepEqual(normalized, {
    taskId: "task-normalize-01",
    tenantId: "tenant-normalize-01",
    projectId: "project-normalize-01",
    state: "SCHEDULED",
    version: 1,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    agentRound: 0,
  });
  assert.match(await taskAdmissionDigest(normalized), /^[a-f0-9]{64}$/);
  assert.throws(() => normalizeTaskForAdmission({ ...normalized, tenantId: "../foreign" }));
});

test("decodes admission claims as untrusted data without treating extraction as signature verification", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const decodeTaskAdmissionGrantClaims = requireFunction("decodeTaskAdmissionGrantClaims");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  const decoded = decodeTaskAdmissionGrantClaims(token);
  assert.equal(decoded.keyId, "test");
  assert.equal(decoded.claims.sub, expected.principalId);
  assert.equal(decoded.claims.action, expected.action);
  assert.equal(decoded.claims.resourceDigest, expected.resourceDigest);
  assert.equal(decoded.claims.taskDigest, expected.taskDigest);

  const parts = token.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  const tampered = parts.join(".");
  assert.equal(decodeTaskAdmissionGrantClaims(tampered).claims.sub, expected.principalId);
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, tampered, {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});

test("issues an Ed25519 admission grant and verifies the exact tenant, project, Task, and policy claims", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const nowMs = 1_800_000_000_000;
  const expected = claims(nowMs);
  const { token, proofScope } = await issueGrant(keys, expected);
  const verified = await verifyTaskAdmissionGrant(keys.publicKeys, token, {
    ...expected,
    ...proofScope,
    nowMs,
  });
  assert.match(token, /^ad1\.test\./);
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, token, {
      ...expected,
      ...proofScope,
      schedulerAssertionDigest: "f".repeat(64),
      nowMs,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, token, {
      ...expected,
      ...proofScope,
      directoryReceiptDigest: "e".repeat(64),
      nowMs,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  assert.deepEqual(verified, {
    v: 1,
    iss: "platform-admission-signer",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    action: expected.action,
    tenantId: expected.tenantId,
    resourceDigest: expected.resourceDigest,
    projectId: expected.projectId,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    idempotencyKeyDigest: expected.idempotencyKeyDigest,
    inputHash: expected.inputHash,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    admissionId: expected.admissionId,
    requestDigest: proofScope.requestDigest,
    schedulerAssertionDigest: proofScope.schedulerAssertionDigest,
    directoryReceiptDigest: proofScope.directoryReceiptDigest,
    signerKeysetVersion: expected.signerKeysetVersion,
    jti: expected.jti,
    iat: expected.issuedAt,
    exp: expected.expiresAt,
  });
});


test("digests a full-size admission grant without widening the general text digest limit", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const admissionGrantDigest = requireFunction("taskAdmissionGrantDigest");
  const admissionTextDigest = requireFunction("admissionTextDigest");
  const keys = await makeKeyPair();
  const { token } = await issueGrant(keys, claims());

  assert.ok(token.length > 512, "grant fixture must exceed the generic text digest limit");
  assert.match(await admissionGrantDigest(token), /^[a-f0-9]{64}$/);
  await assert.rejects(
    admissionGrantDigest("x".repeat(4097)),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  await assert.rejects(
    admissionTextDigest("x".repeat(513)),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects an admission grant whose Ed25519 signature has been modified", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  const parts = token.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, parts.join("."), {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects scope, digest, idempotency, and input-hash substitution", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  for (const change of [
    { tenantId: "tenant-foreign" },
    { projectId: "project-foreign" },
    { taskId: "task-foreign" },
    { action: "task.delete" },
    { resourceDigest: "e".repeat(64) },
    { taskDigest: "d".repeat(64) },
    { idempotencyKeyDigest: "e".repeat(64) },
    { inputHash: "f".repeat(64) },
  ]) {
    await assert.rejects(
      verifyTaskAdmissionGrant(keys.publicKeys, token, {
        ...expected,
        ...proofScope,
        ...change,
        nowMs: 1_800_000_000_000,
      }),
      error => error.code === "TASK_ADMISSION_INVALID",
    );
  }
});

test("rejects expired grants, unknown key IDs, malformed payloads, and private keys in the verifier key ring", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, token, {
      ...expected,
      ...proofScope,
      nowMs: (expected.expiresAt + 1) * 1000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  const parts = token.split(".");
  parts[1] = "unknown";
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, parts.join("."), {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  await assert.rejects(
    verifyTaskAdmissionGrant(JSON.stringify({ test: keys.privateJwk }), token, {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
  await assert.rejects(
    verifyTaskAdmissionGrant(keys.publicKeys, "ad1.test.%%%bad", {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});


test("rejects duplicated key IDs in raw JSON key-ring config", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  const publicJwk = JSON.parse(keys.publicKeys).test;
  const duplicateKeyRing = `{"test":${JSON.stringify(publicJwk)},"test":${JSON.stringify(publicJwk)}}`;

  await assert.rejects(
    verifyTaskAdmissionGrant(duplicateKeyRing, token, {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects duplicated JWK member names after JSON escape decoding", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  const publicJwk = JSON.parse(keys.publicKeys).test;
  const jwkJson = JSON.stringify(publicJwk);
  const duplicateJwkJson = jwkJson.slice(0, -1) +
    `,"\\u0078":${JSON.stringify(publicJwk.x)}}`;
  const duplicateKeyRing = `{"test":${duplicateJwkJson}}`;

  await assert.rejects(
    verifyTaskAdmissionGrant(duplicateKeyRing, token, {
      ...expected,
      ...proofScope,
      nowMs: 1_800_000_000_000,
    }),
    error => error.code === "TASK_ADMISSION_INVALID",
  );
});

test("rejects unknown and inconsistent Ed25519 JWK metadata", async () => {
  const createTaskAdmissionGrant = requireFunction("createTaskAdmissionGrant");
  const verifyTaskAdmissionGrant = requireFunction("verifyTaskAdmissionGrant");
  const keys = await makeKeyPair();
  const expected = claims();
  const { token, proofScope } = await issueGrant(keys, expected);
  const publicJwk = JSON.parse(keys.publicKeys).test;

  for (const invalidJwk of [
    { ...publicJwk, privateKeyMaterial: "unexpected" },
    { ...publicJwk, key_ops: ["verify", "sign"] },
    { ...publicJwk, key_ops: ["verify", "verify"] },
    { ...publicJwk, alg: "HS256" },
    { ...publicJwk, use: "enc" },
  ]) {
    await assert.rejects(
      verifyTaskAdmissionGrant(JSON.stringify({ test: invalidJwk }), token, {
        ...expected,
        ...proofScope,
        nowMs: 1_800_000_000_000,
      }),
      error => error.code === "TASK_ADMISSION_INVALID",
    );
  }
});
