import test from "node:test";
import assert from "node:assert/strict";
import directorySigner from "../platform-admission-directory-signer/worker.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import { taskAdmissionRequestDigest } from "../orchestrator-admission.js";

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeFixture({ denied = false, stale = false, tenantId = "tenant-directory-signer" } = {}) {
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const expected = {
    principalId: "service:shared-mcp-bearer",
    tenantId,
    projectId: "project-primary",
    taskId: "task-directory-signer-001",
    taskDigest: "1".repeat(64),
    action: "task.create",
    resourceDigest: "2".repeat(64),
    idempotencyKeyDigest: "3".repeat(64),
    inputHash: "4".repeat(64),
    admissionId: "admission-directory-signer-001",
  };
  const requestDigest = await taskAdmissionRequestDigest(expected);
  const schedulerPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const schedulerPublic = await crypto.subtle.exportKey("jwk", schedulerPair.publicKey);
  delete schedulerPublic.alg;
  delete schedulerPublic.d;
  const schedulerClaims = {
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
    jti: "scheduler-proof-directory-0001",
    iat: now,
    exp: now + 120,
  };
  const schedulerSigningInput = "psa1.scheduler-key-01." +
    encodeBase64Url(Buffer.from(canonicalJson(schedulerClaims), "utf8"));
  const schedulerSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, schedulerPair.privateKey,
    new TextEncoder().encode(schedulerSigningInput),
  ));
  const schedulerAssertion = schedulerSigningInput + "." + encodeBase64Url(schedulerSignature);

  const directoryPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const directoryPrivate = await crypto.subtle.exportKey("jwk", directoryPair.privateKey);
  delete directoryPrivate.alg;
  const directoryPublic = await crypto.subtle.exportKey("jwk", directoryPair.publicKey);
  delete directoryPublic.alg;
  delete directoryPublic.d;

  let membershipReads = 0;
  let policyReads = 0;
  const env = {
    PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS: JSON.stringify({ "scheduler-key-01": schedulerPublic }),
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-01": { status: "active" } }),
    PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS: JSON.stringify({ "directory-key-01": directoryPrivate }),
    PLATFORM_ADMISSION_DIRECTORY_ACTIVE_KID: "directory-key-01",
    PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS: JSON.stringify({ "directory-key-01": { status: "active" } }),
    PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION: "1",
    TENANT_DIRECTORY: {
      idFromName: tenantId => tenantId,
      get: () => ({
        async getActiveMembership(input) {
          membershipReads += 1;
          assert.equal(input.tenantId, expected.tenantId);
          assert.equal(input.principalId, expected.principalId);
          return {
            tenantId: expected.tenantId,
            principalId: expected.principalId,
            membershipId: "membership-directory-signer",
            role: "tenant-member",
            status: "active",
            version: 3,
          };
        },
        async authorizeProjectAction(input) {
          policyReads += 1;
          assert.equal(input.tenantId, expected.tenantId);
          assert.equal(input.projectId, expected.projectId);
          assert.equal(input.principalId, expected.principalId);
          assert.equal(input.action, "task.create");
          assert.equal(input.resourceDigest, expected.resourceDigest);
          assert.equal(input.expectedMembershipVersion, 3);
          if (stale) throw Object.assign(new Error("stale"), { code: "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE" });
          return {
            principalId: expected.principalId,
            tenantId: expected.tenantId,
            projectId: expected.projectId,
            action: expected.action,
            resourceDigest: expected.resourceDigest,
            membershipId: "membership-directory-signer",
            membershipVersion: 3,
            policyScopeEpoch: 5,
            policyRuleVersion: 7,
            effect: denied ? "deny" : "allow",
            decisionId: "policy-directory-signer-001",
            policyVersion: "policy-v7",
            policyRuleResourceDigest: "*",
          };
        },
      }),
    },
  };
  const body = { expected, schedulerAssertion };
  return { env, body, expected, nowMs, directoryPublic, getCalls: () => ({ membershipReads, policyReads }) };
}

async function post(body, env) {
  return directorySigner.fetch(new Request("https://directory-signer.internal/internal/v1/authorize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env);
}

test("issues a Directory Policy Receipt only after verifying Scheduler proof and active tenant policy", async () => {
  const fixture = await makeFixture();
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.issuer, "tenant-directory");
  assert.equal(result.policyDecisionId, "policy-directory-signer-001");
  assert.equal(result.membershipVersion, 3);
  assert.match(result.directoryReceiptDigest, /^[a-f0-9]{64}$/);
  const [prefix, kid, payload, signature] = result.directoryReceipt.split(".");
  assert.equal(prefix, "pdr1");
  assert.equal(kid, "directory-key-01");
  const claimsText = Buffer.from(payload, "base64url").toString("utf8");
  const claims = JSON.parse(claimsText);
  assert.equal(canonicalJson(claims), claimsText);
  assert.equal(claims.decision, "allow");
  assert.equal(claims.principalId, fixture.expected.principalId);
  assert.equal(claims.tenantId, fixture.expected.tenantId);
  assert.equal(claims.projectId, fixture.expected.projectId);
  assert.equal(claims.taskDigest, fixture.expected.taskDigest);
  const publicKey = await crypto.subtle.importKey("jwk", fixture.directoryPublic, { name: "Ed25519" }, false, ["verify"]);
  const verified = await crypto.subtle.verify(
    { name: "Ed25519" }, publicKey, Buffer.from(signature, "base64url"),
    new TextEncoder().encode(prefix + "." + kid + "." + payload),
  );
  assert.equal(verified, true);
  assert.deepEqual(fixture.getCalls(), { membershipReads: 1, policyReads: 1 });
});

test("rejects a forged Scheduler Assertion before consulting TenantDirectory", async () => {
  const fixture = await makeFixture();
  const last = fixture.body.schedulerAssertion.at(-1);
  const response = await post({
    ...fixture.body,
    schedulerAssertion: fixture.body.schedulerAssertion.slice(0, -1) + (last === "A" ? "B" : "A"),
  }, fixture.env);
  assert.equal(response.status, 401);
  assert.deepEqual(fixture.getCalls(), { membershipReads: 0, policyReads: 0 });
});

test("rejects a current membership whose project policy denies task creation", async () => {
  const fixture = await makeFixture({ denied: true });
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 403);
  assert.deepEqual(fixture.getCalls(), { membershipReads: 1, policyReads: 1 });
});

test("fails closed when the membership version changes before policy evaluation", async () => {
  const fixture = await makeFixture({ stale: true });
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 409);
  assert.deepEqual(fixture.getCalls(), { membershipReads: 1, policyReads: 1 });
});

test("maps TenantDirectory binding and membership RPC failures to retryable 503 responses", async () => {
  const missingBinding = await makeFixture();
  delete missingBinding.env.TENANT_DIRECTORY;
  const missingResponse = await post(missingBinding.body, missingBinding.env);
  assert.equal(missingResponse.status, 503);
  assert.equal((await missingResponse.json()).error.code, "TENANT_DIRECTORY_UNAVAILABLE");

  const failedMembershipRead = await makeFixture();
  failedMembershipRead.env.TENANT_DIRECTORY.get = () => ({
    async getActiveMembership() {
      throw new Error("Durable Object RPC unavailable.");
    },
  });
  const rpcResponse = await post(failedMembershipRead.body, failedMembershipRead.env);
  assert.equal(rpcResponse.status, 503);
  assert.equal((await rpcResponse.json()).error.code, "TENANT_DIRECTORY_UNAVAILABLE");
});

test("rejects tenant identifiers longer than the TenantDirectory adapter limit before lookup", async () => {
  const fixture = await makeFixture({ tenantId: "t".repeat(129) });
  const response = await post(fixture.body, fixture.env);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "INVALID_DIRECTORY_AUTHORIZATION_REQUEST");
  assert.deepEqual(fixture.getCalls(), { membershipReads: 0, policyReads: 0 });
});

test("rejects a Scheduler proof whose verify-only grace expires during Directory policy reads", async () => {
  const fixture = await makeFixture();
  const replacement = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const replacementPublic = await crypto.subtle.exportKey("jwk", replacement.publicKey);
  delete replacementPublic.alg;
  delete replacementPublic.d;
  const schedulerKeys = JSON.parse(fixture.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS);
  schedulerKeys.active = replacementPublic;
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS = JSON.stringify(schedulerKeys);

  const originalNow = Date.now;
  const initialNowMs = originalNow();
  const verifyOnlyUntil = initialNowMs + 5_000;
  let currentNowMs = initialNowMs;
  fixture.env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS = JSON.stringify({
    "scheduler-key-01": { status: "verify_only", verifyOnlyUntil },
    active: { status: "active" },
  });

  const namespace = fixture.env.TENANT_DIRECTORY;
  const originalGet = namespace.get.bind(namespace);
  namespace.get = id => {
    const stub = originalGet(id);
    return {
      getActiveMembership: input => stub.getActiveMembership(input),
      async authorizeProjectAction(input) {
        const decision = await stub.authorizeProjectAction(input);
        // The assertion was valid when verified, but its proof-key grace
        // expires while the Directory policy read is in flight.
        currentNowMs = verifyOnlyUntil + 1;
        return decision;
      },
    };
  };

  Date.now = () => currentNowMs;
  try {
    const response = await post(fixture.body, fixture.env);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "SCHEDULER_PROOF_KEY_UNUSABLE");
  } finally {
    Date.now = originalNow;
  }
});

test("does not expose a public route or accept an alternate method", async () => {
  const fixture = await makeFixture();
  const notFound = await directorySigner.fetch(new Request("https://directory-signer.internal/"), fixture.env);
  assert.equal(notFound.status, 404);
  const wrongMethod = await directorySigner.fetch(new Request("https://directory-signer.internal/internal/v1/authorize"), fixture.env);
  assert.equal(wrongMethod.status, 405);
});
