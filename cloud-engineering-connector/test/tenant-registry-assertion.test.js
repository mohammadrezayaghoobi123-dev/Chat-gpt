import test from "node:test";
import assert from "node:assert/strict";
import {
  createTenantRegistryAssertion,
  verifyTenantRegistryAssertion,
} from "../identity/tenant-registry-assertion.js";

const nowMs = 1_798_761_600_000;
const keySet = {
  registryA: "a".repeat(64),
  registryB: "b".repeat(64),
};
const activePolicy = {
  activeKid: "registryA",
  verifyOnlyUntil: { registryB: nowMs + 86_400_000 },
};
const base = {
  subject: "tenant-registry-provisioner",
  operation: "registerTenant",
  environment: "staging",
  tenantId: "tenant-001",
  target: {
    lifecycleState: "pending",
    policyVersion: "policy-v1",
    namespaceBindingDigest: "a".repeat(64),
  },
  nowMs,
};

async function signedToken(overrides = {}, input = base) {
  return createTenantRegistryAssertion(keySet, "registryA", {
    ...input,
    ...overrides,
  });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function reSignClaims(token, changes) {
  const [, kid, encodedPayload] = token.split(".");
  const payloadBytes = Uint8Array.from(atob(encodedPayload.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - encodedPayload.length % 4) % 4)), character => character.charCodeAt(0));
  const claims = { ...JSON.parse(new TextDecoder().decode(payloadBytes)), ...changes };
  const canonical = "{" + Object.keys(claims).sort().map(key =>
    JSON.stringify(key) + ":" + JSON.stringify(claims[key])).join(",") + "}";
  const payload = encodeBase64Url(new TextEncoder().encode(canonical));
  const signingInput = "v1." + kid + "." + payload;
  const rawKey = Uint8Array.from(keySet[kid].match(/.{2}/g), pair => Number.parseInt(pair, 16));
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
  return signingInput + "." + encodeBase64Url(signature);
}

test("TenantRegistry assertion signs and verifies a purpose- and environment-bound mutation", async () => {
  const token = await signedToken();
  const verified = await verifyTenantRegistryAssertion(keySet, token, base, activePolicy);

  assert.equal(verified.subject, base.subject);
  assert.equal(verified.operation, base.operation);
  assert.equal(verified.environment, base.environment);
  assert.equal(verified.tenantId, base.tenantId);
  assert.equal(verified.targetDigest.length, 64);
  assert.match(verified.jti, /^tr-admin-[A-Za-z0-9_-]{20,64}$/);
  assert.equal(Object.isFrozen(verified), true);
});

test("TenantRegistry assertion rejects validly signed issuer, audience, and purpose substitution", async () => {
  const token = await signedToken();
  for (const changes of [
    { iss: "tenant-directory-admin" },
    { aud: "tenant-directory" },
    { purpose: "tenant-directory-admin" },
  ]) {
    const substituted = await reSignClaims(token, changes);
    await assert.rejects(
      verifyTenantRegistryAssertion(keySet, substituted, base, activePolicy),
      error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
    );
  }
});

test("TenantRegistry assertion rejects environment, subject, operation, tenant, and target substitution", async () => {
  const token = await signedToken();
  const variants = [
    { ...base, environment: "production" },
    { ...base, subject: "another-service" },
    { ...base, operation: "retireTenant" },
    { ...base, tenantId: "tenant-002" },
    { ...base, target: { ...base.target, lifecycleState: "active" } },
  ];

  for (const expected of variants) {
    await assert.rejects(
      verifyTenantRegistryAssertion(keySet, token, expected, activePolicy),
      error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
    );
  }
});

test("TenantRegistry assertion rejects expired, future-issued, malformed, and tampered tokens", async () => {
  const token = await signedToken();
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, { ...base, nowMs: nowMs + 120_000 }, activePolicy),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, { ...base, nowMs: nowMs - 120_000 }, activePolicy),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  for (const malformed of ["", "v1.registryA.!.x", "v1.registryA.a.b", token + ".extra"]) {
    await assert.rejects(
      verifyTenantRegistryAssertion(keySet, malformed, base, activePolicy),
      error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
    );
  }
  const tamperedParts = token.split(".");
  tamperedParts[3] = (tamperedParts[3][0] === "A" ? "B" : "A") + tamperedParts[3].slice(1);
  const tampered = tamperedParts.join(".");
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, tampered, base, activePolicy),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
});

test("TenantRegistry assertion enforces key-policy activation and verify-only expiry", async () => {
  const token = await signedToken();
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, base, {
      activeKid: "registryB",
      verifyOnlyUntil: {},
    }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, base, {
      activeKid: "registryB",
      verifyOnlyUntil: { registryA: nowMs },
    }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, base, null),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );

  const graceToken = await createTenantRegistryAssertion(keySet, "registryB", base);
  const accepted = await verifyTenantRegistryAssertion(keySet, graceToken, base, activePolicy);
  assert.equal(accepted.kid, "registryB");

  const shortGracePolicy = {
    activeKid: "registryA",
    verifyOnlyUntil: { registryB: nowMs + 30_000 },
  };
  await verifyTenantRegistryAssertion(keySet, graceToken, base, shortGracePolicy);
  await assert.rejects(
    verifyTenantRegistryAssertion(
      keySet,
      graceToken,
      { ...base, nowMs: nowMs + 31_000 },
      shortGracePolicy,
    ),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
});

test("TenantRegistry assertion rejects odd-length hexadecimal signing keys", async () => {
  await assert.rejects(
    createTenantRegistryAssertion({ registryA: "a".repeat(65) }, "registryA", base),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
});

test("TenantRegistry assertion rejects non-canonical or oversized target values", async () => {
  await assert.rejects(
    signedToken({ target: { nested: { forbidden: true } } }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    signedToken({ target: { value: Number.MAX_SAFE_INTEGER + 1 } }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    signedToken({ target: {} }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
});

test("TenantRegistry target digest uses deterministic UTF-16 code-unit key ordering", async () => {
  const target = {
    Zone: "upper",
    alpha: "lower",
    a_b: "underscore",
    aB: "mixed",
    "a-b": "hyphen",
    ab: "plain",
  };
  const token = await signedToken({ target });
  const [, , encodedPayload] = token.split(".");
  const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(
    atob(encodedPayload.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - encodedPayload.length % 4) % 4)),
    character => character.charCodeAt(0),
  )));
  const canonical = "{" + Object.keys(target).sort().map(key =>
    JSON.stringify(key) + ":" + JSON.stringify(target[key])).join(",") + "}";
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  ));
  const expectedDigest = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  assert.equal(payload.targetDigest, expectedDigest);
});

test("TenantRegistry permit-admission assertion is bound to its dedicated subject and operation", async () => {
  const permitScope = {
    ...base,
    subject: "tenant-registry-permit-admitter",
    operation: "reservePermitAdmission",
    target: {
      expectedTenantRevision: 1,
      operationId: "operation-001",
      attemptNumber: 1,
      permitJti: "permit-jti-001",
      pauseEpoch: 0,
      policyVersion: "policy-v1",
      permitKeyPolicyRevision: 1,
      requestDigest: "d".repeat(64),
    },
  };
  const token = await createTenantRegistryAssertion(keySet, "registryA", permitScope);
  const verified = await verifyTenantRegistryAssertion(keySet, token, permitScope, activePolicy);
  assert.equal(verified.subject, permitScope.subject);
  assert.equal(verified.operation, permitScope.operation);

  await assert.rejects(
    verifyTenantRegistryAssertion(keySet, token, {
      ...permitScope,
      subject: "tenant-registry-provisioner",
    }, activePolicy),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
  await assert.rejects(
    createTenantRegistryAssertion(keySet, "registryA", {
      ...permitScope,
      operation: "registerTenant",
    }),
    error => error.code === "TENANT_REGISTRY_ASSERTION_REJECTED",
  );
});
