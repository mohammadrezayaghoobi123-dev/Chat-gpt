import { describe, expect, it } from "vitest";
import admissionSigner from "../admission-signer/worker.js";
import {
  createTenantDirectorySignerAssertion,
  verifyTenantDirectorySignerAssertion,
} from "../identity/tenant-directory-signer-assertion.js";
import { verifyTaskAdmissionGrant } from "../orchestrator-admission.js";

const AUTH_KID = "test-auth-v1";
const AUTH_KEY = "a".repeat(64);
const AUTH_KEY_SET = JSON.stringify({ [AUTH_KID]: AUTH_KEY });
const AUTH_KEY_POLICY = JSON.stringify({ activeKeyId: AUTH_KID, verifyOnlyUntil: {} });
const encoder = new TextEncoder();

function canonicalJson(value) {
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + JSON.stringify(value[key])).join(",") + "}";
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toBase64Url(bytes) {
  return toBase64(bytes).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function makeTaskAdmissionKeyset() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateExport = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicExport = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const privateKey = { kty: "OKP", crv: "Ed25519", x: privateExport.x, d: privateExport.d };
  const publicKey = { kty: "OKP", crv: "Ed25519", x: publicExport.x };
  return {
    activeKeyId: "task-admission-v1",
    privateKey,
    publicKeys: { "task-admission-v1": publicKey },
  };
}

function makeEnvironment(taskAdmissionKeyset) {
  return {
    ADMISSION_SIGNER_MASTER_KEYS: JSON.stringify({
      activeKeyId: "test-wrapping-v1",
      keys: { "test-wrapping-v1": toBase64(new Uint8Array(32).fill(7)) },
    }),
    ADMISSION_SIGNER_TASK_ADMISSION_KEYSET: taskAdmissionKeyset
      ? JSON.stringify(taskAdmissionKeyset)
      : undefined,
    TENANT_DIRECTORY_SIGNER_AUTH_KEYS: AUTH_KEY_SET,
    TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY: AUTH_KEY_POLICY,
  };
}

function makeClaims(nowSeconds, overrides = {}) {
  const resourceDigest = "1".repeat(64);
  return {
    v: 1,
    iss: "tenant-directory",
    aud: "orchestrator-ledger",
    sub: "principal-admission-test",
    action: "task.create",
    tenantId: "tenant-admission-test",
    projectId: "project-admission-test",
    resourceDigest,
    taskId: "task-admission-test",
    taskDigest: "2".repeat(64),
    idempotencyKeyDigest: "3".repeat(64),
    inputHash: "4".repeat(64),
    membershipId: "membership-admission-test",
    membershipVersion: 7,
    policyScopeEpoch: 3,
    policyRuleVersion: 4,
    policyRuleResourceDigest: resourceDigest,
    policyDecisionId: "policy-decision-admission-test",
    admissionId: "admission-record-admission-test",
    jti: "admission-jti-00000001",
    iat: nowSeconds,
    exp: nowSeconds + 120,
    ...overrides,
  };
}

async function prepareSigningRequest(keyset, claimOverrides = {}, requestedKeyId = keyset.activeKeyId) {
  const nowMs = Date.now();
  const claims = makeClaims(Math.floor(nowMs / 1000), claimOverrides);
  const signingInput = "ad1." + requestedKeyId + "." +
    toBase64Url(encoder.encode(canonicalJson(claims)));
  const requestDigest = await sha256Hex(encoder.encode(canonicalJson(claims)));
  const messageDigest = await sha256Hex(encoder.encode(signingInput));
  const assertionExpected = {
    operation: "signTaskAdmissionGrant",
    tenantId: claims.tenantId,
    keyId: requestedKeyId,
    projectId: claims.projectId,
    taskId: claims.taskId,
    startReservationId: null,
    leaseRenewalReservationId: null,
    requestDigest,
    messageDigest,
    nowMs,
  };
  const assertion = await createTenantDirectorySignerAssertion(
    AUTH_KEY_SET,
    AUTH_KID,
    assertionExpected,
    AUTH_KEY_POLICY,
  );
  return { claims, signingInput, requestDigest, messageDigest, assertionExpected, assertion };
}

async function postSign(body, env) {
  return admissionSigner.fetch(new Request(
    "https://admission-signer.internal/internal/v1/task-admission/sign",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  ), env);
}

describe("Admission Signer Task Admission key purpose", () => {
  it("issues a Ledger-verifiable Task Admission grant without exposing its private JWK", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const env = makeEnvironment(keyset);
    const prepared = await prepareSigningRequest(keyset);
    const response = await postSign({
      tenantId: prepared.claims.tenantId,
      projectId: prepared.claims.projectId,
      taskId: prepared.claims.taskId,
      keyId: keyset.activeKeyId,
      requestDigest: prepared.requestDigest,
      messageDigest: prepared.messageDigest,
      signingInput: prepared.signingInput,
      assertion: prepared.assertion,
    }, env);

    const signingResponse = await response.clone().json();
    expect(response.status, JSON.stringify(signingResponse)).toBe(200);
    const signed = signingResponse;
    expect(signed).toMatchObject({ keyId: keyset.activeKeyId, algorithm: "Ed25519" });
    expect(signed.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const keyResponse = await admissionSigner.fetch(new Request(
      "https://admission-signer.internal/internal/v1/task-admission/keys",
      { method: "GET" },
    ), env);
    expect(keyResponse.status).toBe(200);
    expect(keyResponse.headers.get("cache-control")).toBe("no-store");
    expect(keyResponse.headers.get("x-task-admission-active-kid")).toBe(keyset.activeKeyId);
    const publicKeys = await keyResponse.json();
    expect(publicKeys[keyset.activeKeyId]).toMatchObject({
      kty: "OKP",
      crv: "Ed25519",
      x: keyset.publicKeys[keyset.activeKeyId].x,
    });
    expect(publicKeys[keyset.activeKeyId]).not.toHaveProperty("d");

    const token = prepared.signingInput + "." + signed.signature;
    await expect(verifyTaskAdmissionGrant(JSON.stringify(publicKeys), token, {
      principalId: prepared.claims.sub,
      action: prepared.claims.action,
      resourceDigest: prepared.claims.resourceDigest,
      tenantId: prepared.claims.tenantId,
      projectId: prepared.claims.projectId,
      taskId: prepared.claims.taskId,
      taskDigest: prepared.claims.taskDigest,
      idempotencyKeyDigest: prepared.claims.idempotencyKeyDigest,
      inputHash: prepared.claims.inputHash,
      membershipId: prepared.claims.membershipId,
      membershipVersion: prepared.claims.membershipVersion,
      policyScopeEpoch: prepared.claims.policyScopeEpoch,
      policyRuleVersion: prepared.claims.policyRuleVersion,
      policyRuleResourceDigest: prepared.claims.policyRuleResourceDigest,
      policyDecisionId: prepared.claims.policyDecisionId,
      admissionId: prepared.claims.admissionId,
      jti: prepared.claims.jti,
      issuedAt: prepared.claims.iat,
      expiresAt: prepared.claims.exp,
      nowMs: Date.now(),
    })).resolves.toMatchObject(prepared.claims);
  });

  it("rejects a Task Admission request when the asserted request or signing-message digest is substituted", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const env = makeEnvironment(keyset);
    const prepared = await prepareSigningRequest(keyset);
    const body = {
      tenantId: prepared.claims.tenantId,
      projectId: prepared.claims.projectId,
      taskId: prepared.claims.taskId,
      keyId: keyset.activeKeyId,
      requestDigest: prepared.requestDigest,
      messageDigest: prepared.messageDigest,
      signingInput: prepared.signingInput,
      assertion: prepared.assertion,
    };

    const requestSubstitution = await postSign({ ...body, requestDigest: "f".repeat(64) }, env);
    expect(requestSubstitution.status).toBe(400);

    const messageSubstitution = await postSign({
      ...body,
      signingInput: body.signingInput + "x",
    }, env);
    expect(messageSubstitution.status).toBe(400);
  });

  it("fails closed when the dedicated Task Admission keyset is missing", async () => {
    const env = makeEnvironment(null);
    const response = await admissionSigner.fetch(new Request(
      "https://admission-signer.internal/internal/v1/task-admission/keys",
      { method: "GET" },
    ), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "SIGNER_NOT_CONFIGURED" },
    });
  });

  it("fails closed for malformed or unsafe Task Admission keysets", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const secondPair = await makeTaskAdmissionKeyset();
    const invalidKeysets = [
      ["malformed JSON", "not-json"],
      ["extra top-level field", JSON.stringify({ ...keyset, unexpected: true })],
      ["extra public JWK field", JSON.stringify({
        ...keyset,
        publicKeys: {
          ...keyset.publicKeys,
          [keyset.activeKeyId]: { ...keyset.publicKeys[keyset.activeKeyId], d: "private" },
        },
      })],
      ["extra private JWK field", JSON.stringify({
        ...keyset,
        privateKey: { ...keyset.privateKey, key_ops: ["sign"] },
      })],
      ["more than four public keys", JSON.stringify({
        ...keyset,
        publicKeys: {
          ...keyset.publicKeys,
          "retired-key-2": keyset.publicKeys[keyset.activeKeyId],
          "retired-key-3": keyset.publicKeys[keyset.activeKeyId],
          "retired-key-4": keyset.publicKeys[keyset.activeKeyId],
          "retired-key-5": keyset.publicKeys[keyset.activeKeyId],
        },
      })],
      ["active key missing from public ring", JSON.stringify({
        ...keyset,
        publicKeys: { "other-key": keyset.publicKeys[keyset.activeKeyId] },
      })],
      ["active private and public keys mismatch", JSON.stringify({
        ...keyset,
        publicKeys: { [keyset.activeKeyId]: secondPair.publicKeys[secondPair.activeKeyId] },
      })],
    ];

    for (const [description, raw] of invalidKeysets) {
      const env = {
        ...makeEnvironment(keyset),
        ADMISSION_SIGNER_TASK_ADMISSION_KEYSET: raw,
      };
      const response = await admissionSigner.fetch(new Request(
        "https://admission-signer.internal/internal/v1/task-admission/keys",
        { method: "GET" },
      ), env);
      expect(response.status, description).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: "SIGNER_NOT_CONFIGURED" },
      });
    }
  });

  it("rejects non-GET methods on the public Task Admission key route", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const response = await admissionSigner.fetch(new Request(
      "https://admission-signer.internal/internal/v1/task-admission/keys",
      { method: "POST" },
    ), makeEnvironment(keyset));
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({
      error: { code: "METHOD_NOT_ALLOWED" },
    });
  });

  it("rejects signing requests that name a retired but still verifiable key", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const retiredPair = await makeTaskAdmissionKeyset();
    keyset.publicKeys["retired-key"] = retiredPair.publicKeys[retiredPair.activeKeyId];
    const env = makeEnvironment(keyset);
    const prepared = await prepareSigningRequest(keyset, {}, "retired-key");
    const response = await postSign({
      tenantId: prepared.claims.tenantId,
      projectId: prepared.claims.projectId,
      taskId: prepared.claims.taskId,
      keyId: "retired-key",
      requestDigest: prepared.requestDigest,
      messageDigest: prepared.messageDigest,
      signingInput: prepared.signingInput,
      assertion: prepared.assertion,
    }, env);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "TASK_ADMISSION_KEY_NOT_ACTIVE" },
    });
  });

  it("rejects expired, excessively future-dated, and overlong Task Admission grants", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const env = makeEnvironment(keyset);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expired = await prepareSigningRequest(keyset, {
      iat: nowSeconds - 180,
      exp: nowSeconds - 1,
    });
    const future = await prepareSigningRequest(keyset, {
      iat: nowSeconds + 31,
      exp: nowSeconds + 151,
    });
    const overlong = await prepareSigningRequest(keyset, {
      iat: nowSeconds,
      exp: nowSeconds + 301,
    });

    const cases = [
      [expired, "TASK_ADMISSION_TIME_INVALID"],
      [future, "TASK_ADMISSION_TIME_INVALID"],
      [overlong, "TASK_ADMISSION_REQUEST_INVALID"],
    ];
    for (const [prepared, expectedCode] of cases) {
      const response = await postSign({
        tenantId: prepared.claims.tenantId,
        projectId: prepared.claims.projectId,
        taskId: prepared.claims.taskId,
        keyId: keyset.activeKeyId,
        requestDigest: prepared.requestDigest,
        messageDigest: prepared.messageDigest,
        signingInput: prepared.signingInput,
        assertion: prepared.assertion,
      }, env);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: expectedCode },
      });
    }
  });

  it("binds Task Admission signer assertions to the exact tenant, key, task, and digests", async () => {
    const nowMs = Date.now();
    const expected = {
      operation: "signTaskAdmissionGrant",
      tenantId: "tenant-assertion",
      keyId: "task-admission-v1",
      projectId: "project-assertion",
      taskId: "task-assertion",
      startReservationId: null,
      leaseRenewalReservationId: null,
      requestDigest: "a".repeat(64),
      messageDigest: "b".repeat(64),
      nowMs,
    };
    const assertion = await createTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      AUTH_KID,
      expected,
      AUTH_KEY_POLICY,
    );
    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET, assertion, expected, AUTH_KEY_POLICY,
    )).resolves.toMatchObject({ operation: expected.operation, keyId: expected.keyId });

    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET, assertion, { ...expected, taskId: "task-substituted" }, AUTH_KEY_POLICY,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });
    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET, assertion, { ...expected, messageDigest: "c".repeat(64) }, AUTH_KEY_POLICY,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });
  });

  it("rejects missing and validly signed cross-operation TenantDirectory assertions", async () => {
    const keyset = await makeTaskAdmissionKeyset();
    const env = makeEnvironment(keyset);
    const prepared = await prepareSigningRequest(keyset);
    const body = {
      tenantId: prepared.claims.tenantId,
      projectId: prepared.claims.projectId,
      taskId: prepared.claims.taskId,
      keyId: keyset.activeKeyId,
      requestDigest: prepared.requestDigest,
      messageDigest: prepared.messageDigest,
      signingInput: prepared.signingInput,
      assertion: "not-a-valid-assertion",
    };

    const missingAssertion = await postSign(body, env);
    expect(missingAssertion.status).toBe(401);
    expect(await missingAssertion.json()).toMatchObject({
      error: { code: "SIGNER_CALLER_UNAUTHENTICATED" },
    });

    const otherOperationAssertion = await createTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      AUTH_KID,
      {
        ...prepared.assertionExpected,
        operation: "signExecutionPermit",
        startReservationId: "start-reservation-other-operation",
      },
      AUTH_KEY_POLICY,
    );
    const crossOperation = await postSign({
      ...body,
      assertion: otherOperationAssertion,
    }, env);
    expect(crossOperation.status).toBe(401);
    expect(await crossOperation.json()).toMatchObject({
      error: { code: "SIGNER_CALLER_UNAUTHENTICATED" },
    });
  });

});
