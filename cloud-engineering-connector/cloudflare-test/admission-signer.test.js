import { describe, expect, it } from "vitest";
import admissionSigner from "../admission-signer/worker.js";
import {
  createTenantDirectorySignerAssertion,
  verifyTenantDirectorySignerAssertion,
} from "../identity/tenant-directory-signer-assertion.js";

const AUTH_KID = "test-auth-v1";
const AUTH_KEY = "a".repeat(64);
const AUTH_KEY_SET = JSON.stringify({ [AUTH_KID]: AUTH_KEY });
const AUTH_KEY_POLICY = JSON.stringify({ activeKeyId: AUTH_KID, verifyOnlyUntil: {} });
const MASTER_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

function bytesToHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(bytes) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

function canonicalJson(value) {
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + JSON.stringify(value[key])).join(",") + "}";
}

function makeEnvironment(masterKeyRing = {
  activeKeyId: "test-wrapping-v1",
  keys: { "test-wrapping-v1": bytesToBase64(MASTER_BYTES) },
}) {
  return {
    ADMISSION_SIGNER_MASTER_KEYS: JSON.stringify(masterKeyRing),
    TENANT_DIRECTORY_SIGNER_AUTH_KEYS: AUTH_KEY_SET,
    TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY: AUTH_KEY_POLICY,
  };
}

function post(path, body, environment = makeEnvironment()) {
  return admissionSigner.fetch(
    new Request("https://admission-signer.internal" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    environment,
  );
}

async function mintAssertion({
  operation,
  tenantId,
  keyId,
  projectId = null,
  taskId = null,
  startReservationId = null,
  leaseRenewalReservationId = null,
  requestDigest = null,
  messageDigest = null,
}) {
  return createTenantDirectorySignerAssertion(AUTH_KEY_SET, AUTH_KID, {
    operation,
    tenantId,
    keyId,
    projectId,
    taskId,
    startReservationId,
    leaseRenewalReservationId,
    requestDigest,
    messageDigest,
    nowMs: Date.now(),
  }, AUTH_KEY_POLICY);
}

async function provisionKey({
  tenantId = "tenant-signer-alpha",
  keyId = "exec-signer-alpha",
  environment = makeEnvironment(),
} = {}) {
  const assertion = await mintAssertion({
    operation: "provisionExecutionKey",
    tenantId,
    keyId,
  });
  const response = await post("/internal/v1/tenant-keys", { tenantId, keyId, assertion }, environment);
  return { response, envelope: await response.json(), tenantId, keyId };
}

async function signMessage({
  envelope,
  tenantId = envelope.tenantId,
  projectId = "project-signer-alpha",
  taskId = "task-signer-alpha",
  startReservationId = "reservation-signer-alpha",
  requestDigest = "b".repeat(64),
  message = "esp1.test-key.canonical-permit-payload",
  assertionTenantId = tenantId,
  assertionMessage = message,
} = {}) {
  const messageBytes = new TextEncoder().encode(message);
  const assertionMessageDigest = await sha256Hex(new TextEncoder().encode(assertionMessage));
  const assertion = await mintAssertion({
    operation: "signExecutionPermit",
    tenantId: assertionTenantId,
    keyId: envelope.keyId,
    projectId,
    taskId,
    startReservationId,
    requestDigest,
    messageDigest: assertionMessageDigest,
  });
  return post("/internal/v1/sign", {
    ...envelope,
    projectId,
    taskId,
    startReservationId,
    requestDigest,
    message: bytesToBase64(messageBytes),
    assertion,
  });
}

async function signLeaseRenewalMessage({
  envelope,
  tenantId = envelope.tenantId,
  projectId = "project-renewal-alpha",
  taskId = "task-renewal-alpha",
  leaseRenewalReservationId = "lease-renewal-reservation-alpha",
  requestDigest = "e".repeat(64),
  message = "lrp1.test-key.canonical-renewal-payload",
} = {}) {
  const messageBytes = new TextEncoder().encode(message);
  const messageDigest = await sha256Hex(messageBytes);
  const assertion = await mintAssertion({
    operation: "signLeaseRenewalPermit",
    tenantId,
    keyId: envelope.keyId,
    projectId,
    taskId,
    leaseRenewalReservationId,
    requestDigest,
    messageDigest,
  });
  return post("/internal/v1/sign", {
    ...envelope,
    projectId,
    taskId,
    leaseRenewalReservationId,
    requestDigest,
    message: bytesToBase64(messageBytes),
    assertion,
  });
}

describe("Admission Signer isolated Ed25519 service", () => {
  it("provisions a tenant-bound encrypted key envelope and signs only the asserted message", async () => {
    const provisioned = await provisionKey();
    expect(provisioned.response.status).toBe(201);
    expect(provisioned.envelope).toMatchObject({
      version: 1,
      tenantId: provisioned.tenantId,
      keyId: provisioned.keyId,
      wrappingKeyId: "test-wrapping-v1",
    });
    expect(provisioned.envelope.publicKey).toBeTypeOf("string");
    expect(provisioned.envelope.wrappedPrivateKey).toBeTypeOf("string");
    expect(provisioned.envelope).not.toHaveProperty("privateKey");

    const message = "esp1.test-key.canonical-permit-payload";
    const response = await signMessage({ envelope: provisioned.envelope, message });
    expect(response.status).toBe(200);
    const signed = await response.json();
    expect(signed).toMatchObject({ keyId: provisioned.keyId, algorithm: "Ed25519" });

    const publicKey = await crypto.subtle.importKey(
      "raw",
      base64ToBytes(provisioned.envelope.publicKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      base64ToBytes(signed.signature),
      new TextEncoder().encode(message),
    );
    expect(verified).toBe(true);
  });

  it("rejects a signer assertion bound to a different tenant", async () => {
    const { response: provisionResponse, envelope } = await provisionKey();
    expect(provisionResponse.status).toBe(201);

    const response = await signMessage({
      envelope,
      assertionTenantId: "tenant-signer-foreign",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "SIGNER_CALLER_UNAUTHENTICATED" },
    });
  });

  it("rejects message substitution after the Directory assertion is minted", async () => {
    const { response: provisionResponse, envelope } = await provisionKey();
    expect(provisionResponse.status).toBe(201);

    const response = await signMessage({
      envelope,
      message: "esp1.test-key.attacker-substitution",
      assertionMessage: "esp1.test-key.original-message",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "SIGNER_CALLER_UNAUTHENTICATED" },
    });
  });

  it("rejects an envelope whose authenticated public-key metadata was altered", async () => {
    const { response: provisionResponse, envelope } = await provisionKey();
    expect(provisionResponse.status).toBe(201);
    const alteredPublicKey = base64ToBytes(envelope.publicKey);
    alteredPublicKey[0] ^= 1;
    const alteredEnvelope = {
      ...envelope,
      publicKey: bytesToBase64(alteredPublicKey),
    };
    alteredPublicKey.fill(0);

    const response = await signMessage({ envelope: alteredEnvelope });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "SIGNING_KEY_INVALID" },
    });
  });

  it("preserves legacy single-key HMAC configuration but rejects ungoverned multi-key rings", async () => {
    const expected = {
      operation: "provisionExecutionKey",
      tenantId: "tenant-hmac-legacy",
      keyId: "execution-key-hmac-legacy",
      projectId: null,
      taskId: null,
      startReservationId: null,
      requestDigest: null,
      messageDigest: null,
      nowMs: Date.now(),
    };
    const assertion = await createTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      AUTH_KID,
      expected,
    );
    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      assertion,
      expected,
    )).resolves.toMatchObject({ keyId: expected.keyId });

    const ungovernedRing = JSON.stringify({
      [AUTH_KID]: AUTH_KEY,
      "test-auth-untracked": "c".repeat(64),
    });
    await expect(verifyTenantDirectorySignerAssertion(
      ungovernedRing,
      assertion,
      expected,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });
  });

  it("rewraps a tenant signing-key envelope to the active master key without exposing private material", async () => {
    const oldMaster = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
    const newMaster = Uint8Array.from({ length: 32 }, (_, index) => index + 33);
    const oldKeyId = "test-wrapping-old";
    const newKeyId = "test-wrapping-new";
    const oldEnvironment = makeEnvironment({
      activeKeyId: oldKeyId,
      keys: { [oldKeyId]: bytesToBase64(oldMaster) },
    });
    const provisioned = await provisionKey({
      tenantId: "tenant-rewrap",
      keyId: "execution-key-rewrap",
      environment: oldEnvironment,
    });
    expect(provisioned.response.status).toBe(201);

    const newEnvironment = makeEnvironment({
      activeKeyId: newKeyId,
      keys: {
        [oldKeyId]: bytesToBase64(oldMaster),
        [newKeyId]: bytesToBase64(newMaster),
      },
    });
    const envelope = provisioned.envelope;
    const messageDigest = await sha256Hex(new TextEncoder().encode(canonicalJson(envelope)));
    const requestDigest = await sha256Hex(new TextEncoder().encode(canonicalJson({
      tenantId: envelope.tenantId,
      keyId: envelope.keyId,
      targetWrappingKeyId: newKeyId,
      messageDigest,
    })));
    const assertion = await mintAssertion({
      operation: "rewrapExecutionKey",
      tenantId: envelope.tenantId,
      keyId: envelope.keyId,
      requestDigest,
      messageDigest,
    });
    const response = await post("/internal/v1/rewrap", {
      tenantId: envelope.tenantId,
      keyId: envelope.keyId,
      targetWrappingKeyId: newKeyId,
      envelope,
      requestDigest,
      assertion,
    }, newEnvironment);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      rewrapped: true,
      envelope: {
        version: 1,
        tenantId: envelope.tenantId,
        keyId: envelope.keyId,
        wrappingKeyId: newKeyId,
        publicKey: envelope.publicKey,
      },
    });
    expect(result.envelope).not.toHaveProperty("privateKey");
    expect(result.envelope.wrappedPrivateKey).not.toBe(envelope.wrappedPrivateKey);

    const signAssertion = await mintAssertion({
      operation: "signExecutionPermit",
      tenantId: envelope.tenantId,
      keyId: envelope.keyId,
      projectId: "project-rewrap",
      taskId: "task-rewrap",
      startReservationId: "reservation-rewrap",
      requestDigest: "d".repeat(64),
      messageDigest: await sha256Hex(new TextEncoder().encode("rewrapped-envelope-sign-test")),
    });
    const message = new TextEncoder().encode("rewrapped-envelope-sign-test");
    const signResponse = await post("/internal/v1/sign", {
      ...result.envelope,
      projectId: "project-rewrap",
      taskId: "task-rewrap",
      startReservationId: "reservation-rewrap",
      requestDigest: "d".repeat(64),
      message: bytesToBase64(message),
      assertion: signAssertion,
    }, newEnvironment);
    expect(signResponse.status).toBe(200);
    oldMaster.fill(0);
    newMaster.fill(0);
  });

  it("accepts previous HMAC assertion keys only during their bounded overlap and rejects them after retirement", async () => {
    const nextKid = "test-auth-v2";
    const nextKey = "b".repeat(64);
    const oldExpected = {
      operation: "provisionExecutionKey",
      tenantId: "tenant-hmac-rotation",
      keyId: "execution-key-hmac-rotation",
      projectId: null,
      taskId: null,
      startReservationId: null,
      requestDigest: null,
      messageDigest: null,
      nowMs: Date.now(),
    };
    const oldAssertion = await createTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      AUTH_KID,
      oldExpected,
      AUTH_KEY_POLICY,
    );
    const overlapKeySet = JSON.stringify({
      [AUTH_KID]: AUTH_KEY,
      [nextKid]: nextKey,
    });
    const overlapUntil = Date.now() + 10_000;
    const overlapPolicy = JSON.stringify({
      activeKeyId: nextKid,
      verifyOnlyUntil: { [AUTH_KID]: overlapUntil },
    });

    await expect(verifyTenantDirectorySignerAssertion(
      overlapKeySet,
      oldAssertion,
      oldExpected,
      overlapPolicy,
    )).resolves.toMatchObject({ keyId: oldExpected.keyId });

    const expiredPolicy = JSON.stringify({
      activeKeyId: nextKid,
      verifyOnlyUntil: { [AUTH_KID]: Date.now() - 1 },
    });
    await expect(verifyTenantDirectorySignerAssertion(
      overlapKeySet,
      oldAssertion,
      oldExpected,
      expiredPolicy,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });

    const overlongPolicy = JSON.stringify({
      activeKeyId: nextKid,
      verifyOnlyUntil: { [AUTH_KID]: Date.now() + 31 * 24 * 60 * 60 * 1000 },
    });
    await expect(verifyTenantDirectorySignerAssertion(
      overlapKeySet,
      oldAssertion,
      oldExpected,
      overlongPolicy,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });

    const retiredKeySet = JSON.stringify({ [nextKid]: nextKey });
    const retiredPolicy = JSON.stringify({ activeKeyId: nextKid, verifyOnlyUntil: {} });
    await expect(verifyTenantDirectorySignerAssertion(
      retiredKeySet,
      oldAssertion,
      oldExpected,
      retiredPolicy,
    )).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED" });
  });

  it("fails closed for missing caller proof, unsupported methods and unknown paths", async () => {
    const env = makeEnvironment();
    const noAssertion = await admissionSigner.fetch(
      new Request("https://admission-signer.internal/internal/v1/tenant-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId: "tenant-signer-alpha", keyId: "exec-signer-alpha" }),
      }),
      env,
    );
    expect(noAssertion.status).toBe(401);

    const wrongMethod = await admissionSigner.fetch(
      new Request("https://admission-signer.internal/internal/v1/sign", { method: "GET" }),
      env,
    );
    expect(wrongMethod.status).toBe(405);

    const unknownPath = await admissionSigner.fetch(
      new Request("https://admission-signer.internal/public/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(unknownPath.status).toBe(404);
  });

  it("binds the dedicated Lease-renewal signer assertion to its immutable reservation identity", async () => {
    const expected = {
      operation: "signLeaseRenewalPermit",
      tenantId: "tenant-renewal-alpha",
      keyId: "execution-key-renewal",
      projectId: "project-renewal",
      taskId: "task-renewal",
      startReservationId: null,
      leaseRenewalReservationId: "lease-renewal-reservation-001",
      requestDigest: "c".repeat(64),
      messageDigest: "d".repeat(64),
      nowMs: Date.now(),
    };

    const assertion = await createTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      AUTH_KID,
      expected,
      AUTH_KEY_POLICY,
    );
    expect(assertion.startsWith("tds2.")).toBe(true);
    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      assertion,
      expected,
      AUTH_KEY_POLICY,
    )).resolves.toMatchObject({
      operation: "signLeaseRenewalPermit",
      leaseRenewalReservationId: expected.leaseRenewalReservationId,
    });

    await expect(verifyTenantDirectorySignerAssertion(
      AUTH_KEY_SET,
      assertion,
      { ...expected, leaseRenewalReservationId: "lease-renewal-reservation-substituted" },
      AUTH_KEY_POLICY,
    )).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED",
    });
  });


  it("signs a dedicated Lease-renewal permit bound to its reservation instead of a Start Reservation", async () => {
    const { response: provisionResponse, envelope } = await provisionKey({
      tenantId: "tenant-renewal-signer",
      keyId: "execution-key-renewal-signer",
    });
    expect(provisionResponse.status).toBe(201);

    const response = await signLeaseRenewalMessage({ envelope });
    expect(response.status).toBe(200);
    const signed = await response.json();
    expect(signed).toMatchObject({ keyId: envelope.keyId, algorithm: "Ed25519" });

    const publicKey = await crypto.subtle.importKey(
      "raw",
      base64ToBytes(envelope.publicKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const message = new TextEncoder().encode("lrp1.test-key.canonical-renewal-payload");
    await expect(crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      base64ToBytes(signed.signature),
      message,
    )).resolves.toBe(true);
  });
});
