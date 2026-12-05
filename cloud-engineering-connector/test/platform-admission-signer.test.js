import test from "node:test";
import assert from "node:assert/strict";
import signer, { AdmissionIssuanceRegistry } from "../platform-admission-signer/worker.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";
import { decodeTaskAdmissionGrantClaims, verifyTaskAdmissionGrant } from "../orchestrator-admission.js";

function createMemoryStorage() {
  let records = new Map();
  let alarm = null;
  let tail = Promise.resolve();
  return {
    async transaction(callback) {
      const run = tail.then(async () => {
        const draft = new Map(records);
        const transaction = {
          get: async key => draft.get(key),
          put: async (key, value) => draft.set(key, structuredClone(value)),
          delete: async key => draft.delete(key),
        };
        const result = await callback(transaction);
        records = draft;
        return result;
      });
      tail = run.catch(() => {});
      return run;
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async deleteAlarm() { alarm = null; },
    async list({ prefix = "", limit = 1000 } = {}) {
      return new Map([...records.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit));
    },
    snapshot() {
      return new Map(records);
    },
  };
}

function createRegistryNamespace() {
  const storage = createMemoryStorage();
  const registry = new AdmissionIssuanceRegistry({ storage }, {});
  return {
    storage,
    idFromName: name => name,
    get: () => ({ fetch: request => registry.fetch(request) }),
  };
}

async function makeRequest(overrides = {}) {
  const nowMs = Date.now();
  const issuedAt = Math.floor(nowMs / 1000);
  const expected = {
    principalId: "principal-signer-test",
    action: "task.create",
    resourceDigest: "1".repeat(64),
    tenantId: "tenant-signer-test",
    projectId: "project-signer-test",
    taskId: "task-signer-test",
    taskDigest: "2".repeat(64),
    idempotencyKeyDigest: "3".repeat(64),
    inputHash: "4".repeat(64),
    membershipId: "membership-signer-test",
    membershipVersion: 2,
    policyScopeEpoch: 4,
    policyRuleVersion: 6,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-signer-test",
    admissionId: "admission-signer-test",
    expiresAt: issuedAt + 120,
    ...overrides,
  };
  const proofs = await createPlatformAdmissionProofFixture(expected, nowMs);
  const signerPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", signerPair.privateKey);
  delete privateJwk.alg;
  const publicJwk = await crypto.subtle.exportKey("jwk", signerPair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const env = {
    PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS: JSON.stringify({ "platform-key-test": privateJwk }),
    PLATFORM_ADMISSION_SIGNER_ACTIVE_KID: "platform-key-test",
    PLATFORM_ADMISSION_SIGNER_KEY_STATUS: JSON.stringify({ "platform-key-test": { status: "active" } }),
    PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS: proofs.trustedSchedulerPublicKeys,
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ test: { status: "active" } }),
    PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS: proofs.trustedDirectoryPublicKeys,
    PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION: "1",
    PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION: "1",
    PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION: "1",
    PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS: JSON.stringify({ test: { status: "active" } }),
    ISSUANCE_REGISTRY: createRegistryNamespace(),
  };
  const body = {
    expected,
    schedulerAssertion: proofs.schedulerAssertion,
    directoryReceipt: proofs.directoryReceipt,
  };
  return { env, body, expected, publicKeys: JSON.stringify({ "platform-key-test": publicJwk }) };
}

async function post(body, env) {
  return signer.fetch(new Request("https://platform-admission-signer.internal/internal/v1/issue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env);
}

test("independent Platform Admission Signer issues a verifiable grant from trusted proof keys and durable registry", async () => {
  const fixture = await makeRequest();
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.issuer, "platform-admission-signer");
  assert.equal(result.replayed, false);
  assert.equal(typeof result.grant, "string");
  const claims = decodeTaskAdmissionGrantClaims(result.grant).claims;
  const verified = await verifyTaskAdmissionGrant(fixture.publicKeys, result.grant, {
    ...fixture.expected,
    requestDigest: claims.requestDigest,
    schedulerAssertionDigest: claims.schedulerAssertionDigest,
    directoryReceiptDigest: claims.directoryReceiptDigest,
    jti: claims.jti,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
    nowMs: Date.now(),
  });
  assert.equal(verified.iss, "platform-admission-signer");
  assert.equal(verified.tenantId, fixture.expected.tenantId);
});
