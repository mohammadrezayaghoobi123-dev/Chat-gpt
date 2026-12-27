import test from "node:test";
import assert from "node:assert/strict";
import {
  createRegistryAdmissionReservationAssertion,
  verifyRegistryAdmissionReservationAssertion,
} from "../identity/registry-admission-reservation-assertion.js";

async function fixture() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete privateJwk.alg;
  delete publicJwk.alg;
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    v: 1,
    iss: "platform-admission-directory-signer",
    aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer",
    operation: "reserveRegistryAdmission",
    tenantId: "tenant-001",
    projectId: "project-001",
    taskId: "task-001",
    environment: "staging",
    admissionId: "admission-001",
    operationId: "registry-operation-001",
    outboxId: "registry-outbox-001",
    attemptNumber: 1,
    registryOperationDigest: "a".repeat(64),
    registryAcceptanceReceiptDigest: "b".repeat(64),
    registryLinkageDigest: "c".repeat(64),
    claimRequestId: "claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 4,
    claimAssertionJti: "claim-assertion-001",
    claimLeaseUntil: Date.now() + 120000,
    jti: "reservation-assertion-001",
    iat: now,
    exp: now + 20,
  };
  const expected = Object.fromEntries(Object.entries(claims).filter(([key]) =>
    !["v", "iss", "aud", "sub", "operation", "iat", "exp", "jti"].includes(key)));
  const assertion = await createRegistryAdmissionReservationAssertion(privateJwk, "reservation-key-01", claims);
  return { assertion, privateJwk, publicJwk, claims, expected };
}

test("verifies an independent Ed25519 Reservation identity and exact Registry linkage", async () => {
  const value = await fixture();
  const verified = await verifyRegistryAdmissionReservationAssertion(
    value.assertion,
    { "reservation-key-01": value.publicJwk },
    { "reservation-key-01": { status: "active" } },
    value.expected,
  );
  assert.equal(verified.registryLinkageDigest, value.claims.registryLinkageDigest);
  assert.equal(verified.keyId, "reservation-key-01");
});

test("rejects a forged signature before trusting any Registry linkage", async () => {
  const value = await fixture();
  const parts = value.assertion.split(".");
  const signature = parts[3];
  const tamperedSignature = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  const forged = [parts[0], parts[1], parts[2], tamperedSignature].join(".");
  await assert.rejects(
    verifyRegistryAdmissionReservationAssertion(
      forged, { "reservation-key-01": value.publicJwk },
      { "reservation-key-01": { status: "active" } }, value.expected,
    ),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
  );
});

test("rejects a valid assertion replayed against a different linkage digest", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryAdmissionReservationAssertion(
      value.assertion, { "reservation-key-01": value.publicJwk },
      { "reservation-key-01": { status: "active" } },
      { ...value.expected, registryLinkageDigest: "d".repeat(64) },
    ),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH",
  );
});

test("rejects revoked or malformed key status", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryAdmissionReservationAssertion(
      value.assertion, { "reservation-key-01": value.publicJwk },
      { "reservation-key-01": { status: "revoked", revokedAt: Date.now() } }, value.expected,
    ),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
  );
});

test("accepts a non-expired verify-only key during the configured rotation grace period", async () => {
  const value = await fixture();
  const verified = await verifyRegistryAdmissionReservationAssertion(
    value.assertion,
    { "reservation-key-01": value.publicJwk },
    { "reservation-key-01": { status: "verify_only", verifyOnlyUntil: Date.now() + 60_000 } },
    value.expected,
  );
  assert.equal(verified.keyId, "reservation-key-01");
});

test("rejects a verify-only key after its grace period expires", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryAdmissionReservationAssertion(
      value.assertion,
      { "reservation-key-01": value.publicJwk },
      { "reservation-key-01": { status: "verify_only", verifyOnlyUntil: Date.now() - 1 } },
      value.expected,
    ),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
  );
});

test("rejects private key material at the verifier boundary", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryAdmissionReservationAssertion(
      value.assertion, { "reservation-key-01": value.privateJwk },
      { "reservation-key-01": { status: "active" } }, value.expected,
    ),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_KEY_INVALID",
  );
});

test("rejects extension claims rather than signing an ambiguous protocol version", async () => {
  const value = await fixture();
  await assert.rejects(
    createRegistryAdmissionReservationAssertion(value.privateJwk, "reservation-key-01", {
      ...value.claims,
      unrecognizedAuthority: true,
    }),
    error => error.code === "REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
  );
});
