import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

const admission = await import("../orchestrator-admission.js");
const crypto = webcrypto;

function requireFunction(name) {
  assert.equal(typeof admission[name], "function", name + " must be exported");
  return admission[name];
}

async function makeKeys() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return {
    privateKeys: JSON.stringify({ human: await crypto.subtle.exportKey("jwk", pair.privateKey) }),
    publicKeys: JSON.stringify({ human: await crypto.subtle.exportKey("jwk", pair.publicKey) }),
  };
}

function expected(nowMs = 1_800_000_000_000) {
  const issuedAt = Math.floor(nowMs / 1000);
  return {
    principalId: "oidc:v1:" + "a".repeat(64),
    tenantId: "tenant-human-01",
    projectId: "project-human-01",
    taskId: "task-human-01",
    taskDigest: "b".repeat(64),
    idempotencyKeyDigest: "c".repeat(64),
    inputHash: "d".repeat(64),
    membershipId: "membership-human-01",
    membershipVersion: 4,
    policyScopeEpoch: 9,
    policyRuleVersion: 2,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-human-01",
    admissionId: "admission-human-01",
    jti: "jti-human-admission-0001",
    issuedAt,
    expiresAt: issuedAt + 300,
    nowMs,
  };
}

test("human admission Grant is explicitly mode-bound and independently verifiable", async () => {
  const keys = await makeKeys();
  const claims = expected();
  const grant = await requireFunction("createHumanTaskAdmissionGrant")(
    keys.privateKeys, "human", claims,
  );
  const decoded = requireFunction("decodeHumanTaskAdmissionGrantClaims")(grant);
  assert.equal(decoded.claims.iss, "tenant-directory");
  assert.equal(decoded.claims.aud, "orchestrator-ledger");
  assert.equal(decoded.claims.admissionMode, "human_oidc");
  assert.equal(decoded.claims.sub, claims.principalId);
  assert.equal(decoded.claims.jti, claims.jti);

  const verified = await requireFunction("verifyHumanTaskAdmissionGrant")(
    keys.publicKeys, grant, claims,
  );
  assert.equal(verified.admissionMode, "human_oidc");
  assert.equal(verified.sub, claims.principalId);
  assert.equal(verified.tenantId, claims.tenantId);
  assert.equal(verified.taskId, claims.taskId);
});

test("human admission Grant rejects non-OIDC Principals and mode confusion", async () => {
  const keys = await makeKeys();
  const claims = expected();
  await assert.rejects(
    requireFunction("createHumanTaskAdmissionGrant")(
      keys.privateKeys, "human", { ...claims, principalId: "service:shared-mcp-bearer" },
    ),
  );
  const grant = await requireFunction("createHumanTaskAdmissionGrant")(
    keys.privateKeys, "human", claims,
  );
  await assert.rejects(
    requireFunction("verifyHumanTaskAdmissionGrant")(
      keys.publicKeys, grant, { ...claims, tenantId: "tenant-attacker" },
    ),
  );
});

test("human admission Grant permits expiry preflight only when the Ledger clock check is explicit", async () => {
  const keys = await makeKeys();
  const claims = expected();
  const grant = await requireFunction("createHumanTaskAdmissionGrant")(
    keys.privateKeys, "human", claims,
  );
  await assert.rejects(
    requireFunction("verifyHumanTaskAdmissionGrant")(
      keys.publicKeys, grant, { ...claims, nowMs: claims.expiresAt * 1000 + 1000 },
    ),
  );
  const verified = await requireFunction("verifyHumanTaskAdmissionGrant")(
    keys.publicKeys,
    grant,
    { ...claims, nowMs: claims.expiresAt * 1000 + 1000, allowExpiredForLedgerClockCheck: true },
  );
  assert.equal(verified.admissionMode, "human_oidc");
});
