import test from "node:test";
import assert from "node:assert/strict";
import signer, { AdmissionIssuanceRegistry } from "../platform-admission-signer/worker.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";
import { decodeTaskAdmissionGrantClaims, taskAdmissionGrantDigest, verifyTaskAdmissionGrant } from "../orchestrator-admission.js";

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

async function addIndependentActiveSchedulerKey(env) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const keys = JSON.parse(env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS);
  keys.active = publicJwk;
  env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS = JSON.stringify(keys);
}

async function addIndependentActiveDirectoryKey(env) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  const keys = JSON.parse(env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS);
  keys.active = publicJwk;
  env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS = JSON.stringify(keys);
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
    signerKeysetVersion: claims.signerKeysetVersion,
    schedulerAssertionDigest: claims.schedulerAssertionDigest,
    directoryReceiptDigest: claims.directoryReceiptDigest,
    jti: claims.jti,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
    nowMs: Date.now(),
  });
  assert.equal(verified.iss, "platform-admission-signer");
  assert.equal(verified.tenantId, fixture.expected.tenantId);
  assert.equal(result.grantDigest, await taskAdmissionGrantDigest(result.grant));
});

test("idempotent retries return the exact previously persisted grant and digest", async () => {
  const fixture = await makeRequest();
  const first = await post(fixture.body, fixture.env);
  const firstResult = await first.json();
  const retry = await post(fixture.body, fixture.env);
  const retryResult = await retry.json();
  assert.equal(first.status, 201);
  assert.equal(retry.status, 200);
  assert.equal(retryResult.replayed, true);
  assert.equal(retryResult.grant, firstResult.grant);
  assert.equal(retryResult.grantDigest, firstResult.grantDigest);
});

test("idempotent retry never returns a grant signed by a key that has since been revoked", async () => {
  const fixture = await makeRequest();
  const first = await post(fixture.body, fixture.env);
  assert.equal(first.status, 201);

  const replacement = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const replacementPrivate = await crypto.subtle.exportKey("jwk", replacement.privateKey);
  const replacementPublic = await crypto.subtle.exportKey("jwk", replacement.publicKey);
  delete replacementPrivate.alg;
  delete replacementPublic.alg;
  delete replacementPublic.d;
  fixture.env.PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS = JSON.stringify({ "platform-key-next": replacementPrivate });
  fixture.env.PLATFORM_ADMISSION_SIGNER_ACTIVE_KID = "platform-key-next";
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEY_STATUS = JSON.stringify({
    "platform-key-test": { status: "revoked", revokedAt: Date.now() },
    "platform-key-next": { status: "active" },
  });
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION = "2";

  const retry = await post(fixture.body, fixture.env);
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).error.code, "ISSUED_GRANT_KEY_REVOKED");
});

test("idempotent replay rejects a stored Grant after its Signer verify-only grace expires before response", async () => {
  const fixture = await makeRequest();
  const first = await post(fixture.body, fixture.env);
  assert.equal(first.status, 201);

  const replacement = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const replacementPrivate = await crypto.subtle.exportKey("jwk", replacement.privateKey);
  delete replacementPrivate.alg;
  fixture.env.PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS = JSON.stringify({
    "platform-key-next": replacementPrivate,
  });
  fixture.env.PLATFORM_ADMISSION_SIGNER_ACTIVE_KID = "platform-key-next";

  const originalNow = Date.now;
  const initialNowMs = originalNow();
  const verifyOnlyUntil = initialNowMs + 5_000;
  let currentNowMs = initialNowMs;
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEY_STATUS = JSON.stringify({
    "platform-key-test": { status: "verify_only", verifyOnlyUntil },
    "platform-key-next": { status: "active" },
  });
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION = "2";

  const namespace = fixture.env.ISSUANCE_REGISTRY;
  const originalGet = namespace.get.bind(namespace);
  namespace.get = id => {
    const registry = originalGet(id);
    return {
      fetch: async request => {
        const response = await registry.fetch(request);
        if (new URL(request.url).pathname === "/v1/consume") {
          // The Registry accepts the replay inside grace; expire the old
          // Signer key before the replay response is returned to the caller.
          currentNowMs = verifyOnlyUntil + 1;
        }
        return response;
      },
    };
  };

  Date.now = () => currentNowMs;
  try {
    const retry = await post(fixture.body, fixture.env);
    assert.equal(retry.status, 409);
    assert.equal((await retry.json()).error.code, "ISSUED_GRANT_KEY_REVOKED");
  } finally {
    Date.now = originalNow;
  }
});

test("idempotent replay rejects a Scheduler proof after its verify-only grace expires before response", async () => {
  const fixture = await makeRequest();
  const first = await post(fixture.body, fixture.env);
  assert.equal(first.status, 201);
  await addIndependentActiveSchedulerKey(fixture.env);

  const originalNow = Date.now;
  const initialNowMs = originalNow();
  const verifyOnlyUntil = initialNowMs + 5_000;
  let currentNowMs = initialNowMs;
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS = JSON.stringify({
    test: { status: "verify_only", verifyOnlyUntil },
    active: { status: "active" },
  });
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION = "2";

  const namespace = fixture.env.ISSUANCE_REGISTRY;
  const originalGet = namespace.get.bind(namespace);
  namespace.get = id => {
    const registry = originalGet(id);
    return {
      fetch: async request => {
        const response = await registry.fetch(request);
        if (new URL(request.url).pathname === "/v1/consume") {
          currentNowMs = verifyOnlyUntil + 1;
        }
        return response;
      },
    };
  };

  Date.now = () => currentNowMs;
  try {
    const retry = await post(fixture.body, fixture.env);
    assert.equal(retry.status, 409);
    assert.equal((await retry.json()).error.code, "PROOF_KEY_UNUSABLE_AT_RESPONSE");
  } finally {
    Date.now = originalNow;
  }
});

test("idempotent replay rejects a Directory proof after its verify-only grace expires before response", async () => {
  const fixture = await makeRequest();
  const first = await post(fixture.body, fixture.env);
  assert.equal(first.status, 201);
  await addIndependentActiveDirectoryKey(fixture.env);

  const originalNow = Date.now;
  const initialNowMs = originalNow();
  const verifyOnlyUntil = initialNowMs + 5_000;
  let currentNowMs = initialNowMs;
  fixture.env.PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS = JSON.stringify({
    test: { status: "verify_only", verifyOnlyUntil },
    active: { status: "active" },
  });
  fixture.env.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION = "2";

  const namespace = fixture.env.ISSUANCE_REGISTRY;
  const originalGet = namespace.get.bind(namespace);
  namespace.get = id => {
    const registry = originalGet(id);
    return {
      fetch: async request => {
        const response = await registry.fetch(request);
        if (new URL(request.url).pathname === "/v1/consume") {
          currentNowMs = verifyOnlyUntil + 1;
        }
        return response;
      },
    };
  };

  Date.now = () => currentNowMs;
  try {
    const retry = await post(fixture.body, fixture.env);
    assert.equal(retry.status, 409);
    assert.equal((await retry.json()).error.code, "PROOF_KEY_UNUSABLE_AT_RESPONSE");
  } finally {
    Date.now = originalNow;
  }
});

test("forged Scheduler proof is rejected without consuming the valid proof or admission identity", async () => {
  const fixture = await makeRequest();
  const last = fixture.body.schedulerAssertion.at(-1);
  const forged = {
    ...fixture.body,
    schedulerAssertion: fixture.body.schedulerAssertion.slice(0, -1) + (last === "A" ? "B" : "A"),
  };
  const rejected = await post(forged, fixture.env);
  assert.equal(rejected.status, 401);
  const valid = await post(fixture.body, fixture.env);
  assert.equal(valid.status, 201);
});

test("caller-supplied trust keysets are rejected instead of overriding Signer-owned configuration", async () => {
  const fixture = await makeRequest();
  const response = await post({
    ...fixture.body,
    trustedSchedulerPublicKeys: fixture.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
  }, fixture.env);
  assert.equal(response.status, 400);
});

test("revoked Scheduler key is rejected even when another active key exists", async () => {
  const fixture = await makeRequest();
  const keyset = JSON.parse(fixture.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS);
  await addIndependentActiveSchedulerKey(fixture.env);
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS = JSON.stringify({
    test: { status: "revoked", revokedAt: Date.now() },
    active: { status: "active" },
  });
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION = "2";
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 401);
});

test("verify-only Scheduler key is accepted only before its explicit grace deadline", async () => {
  const accepted = await makeRequest();
  const acceptedKeys = JSON.parse(accepted.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS);
  await addIndependentActiveSchedulerKey(accepted.env);
  accepted.env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS = JSON.stringify({
    test: { status: "verify_only", verifyOnlyUntil: Date.now() + 60_000 },
    active: { status: "active" },
  });
  accepted.env.PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION = "2";
  assert.equal((await post(accepted.body, accepted.env)).status, 201);

  const expired = await makeRequest();
  const expiredKeys = JSON.parse(expired.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS);
  await addIndependentActiveSchedulerKey(expired.env);
  expired.env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS = JSON.stringify({
    test: { status: "verify_only", verifyOnlyUntil: Date.now() - 1 },
    active: { status: "active" },
  });
  expired.env.PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION = "2";
  assert.equal((await post(expired.body, expired.env)).status, 401);
});

test("rechecks verify-only Scheduler and Directory grace at the issuance-registry consume boundary", async () => {
  const cases = [
    {
      label: "Scheduler",
      addActiveKey: addIndependentActiveSchedulerKey,
      statusEnv: "PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS",
      versionEnv: "PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION",
    },
    {
      label: "Directory",
      addActiveKey: addIndependentActiveDirectoryKey,
      statusEnv: "PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS",
      versionEnv: "PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION",
    },
  ];

  for (const item of cases) {
    const fixture = await makeRequest();
    await item.addActiveKey(fixture.env);
    const originalNow = Date.now;
    const initialNowMs = originalNow();
    const verifyOnlyUntil = initialNowMs + 5_000;
    let currentNowMs = initialNowMs;

    fixture.env[item.statusEnv] = JSON.stringify({
      test: { status: "verify_only", verifyOnlyUntil },
      active: { status: "active" },
    });
    fixture.env[item.versionEnv] = "2";

    const namespace = fixture.env.ISSUANCE_REGISTRY;
    const originalTransaction = namespace.storage.transaction.bind(namespace.storage);
    namespace.storage.transaction = callback => originalTransaction(async transaction => {
      const originalPut = transaction.put.bind(transaction);
      transaction.put = async (key, value) => {
        await originalPut(key, value);
        if (typeof key === "string" && key.startsWith("record:")) {
          // Simulate the grace deadline passing during the durable write set,
          // after proof verification but before the transaction can commit.
          currentNowMs = verifyOnlyUntil + 1;
        }
      };
      return callback(transaction);
    });

    Date.now = () => currentNowMs;
    try {
      const response = await post(fixture.body, fixture.env);
      assert.equal(response.status, 409, item.label + " proof grace must be rechecked at Registry consumption");
      const result = await response.json();
      assert.equal(result.error.code, "PROOF_KEY_UNUSABLE_AT_COMMIT");
      const records = [...namespace.storage.snapshot().keys()].filter(key => key.startsWith("record:"));
      assert.equal(records.length, 0, "expired proof grace must not persist a Grant record");
    } finally {
      Date.now = originalNow;
    }
  }
});

test("keyset version rollback is rejected before proof replay processing", async () => {
  const fixture = await makeRequest();
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION = "2";
  assert.equal((await post(fixture.body, fixture.env)).status, 201);
  fixture.env.PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION = "1";
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 409);
});

test("concurrent idempotent issuance returns one persisted grant", async () => {
  const fixture = await makeRequest();
  const responses = await Promise.all(Array.from({ length: 6 }, () => post(fixture.body, fixture.env)));
  const statuses = responses.map(response => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 201]);
  const bodies = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(bodies.map(body => body.grant)).size, 1);
});
