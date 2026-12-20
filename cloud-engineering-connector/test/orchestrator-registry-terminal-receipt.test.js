import test from "node:test";
import assert from "node:assert/strict";
import {
  createOrchestratorRegistryTerminalReceiptAssertion,
  verifyOrchestratorRegistryTerminalReceiptAssertion,
} from "../identity/orchestrator-registry-terminal-receipt.js";

async function fixture() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const exportedPrivateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const exportedPublicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const privateJwk = {
    kty: "OKP", crv: "Ed25519", x: exportedPrivateJwk.x, d: exportedPrivateJwk.d,
    ext: true, key_ops: ["sign"],
  };
  const publicJwk = {
    kty: "OKP", crv: "Ed25519", x: exportedPublicJwk.x,
    ext: true, key_ops: ["verify"],
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    v: 1,
    iss: "orchestrator-ledger",
    aud: "tenant-directory",
    sub: "service:orchestrator-ledger",
    operation: "registryTerminalReceipt",
    receiptDigest: "a".repeat(64),
    taskReceiptDigest: "b".repeat(64),
    tenantId: "tenant-001",
    projectId: "project-001",
    taskId: "task-001",
    environment: "staging",
    admissionId: "admission-001",
    operationId: "registry-operation-001",
    outboxId: "registry-outbox-001",
    attemptNumber: 1,
    registryOperationDigest: "c".repeat(64),
    registryLinkageDigest: "d".repeat(64),
    registryAcceptanceReceiptDigest: "7".repeat(64),
    claimRequestId: "claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 4,
    claimAssertionJti: "claim-assertion-001",
    claimLeaseUntil: Date.now() + 120000,
    terminalState: "COMPLETED",
    taskVersion: 7,
    taskUpdatedAt: Date.now(),
    completionReviewDigest: "e".repeat(64),
    reservationAssertionDigest: "f".repeat(64),
    jti: "terminal-receipt-001",
    iat: now,
    exp: now + 60,
  };
  const expected = Object.fromEntries(Object.entries(claims).filter(([key]) =>
    !["v", "iss", "aud", "sub", "operation", "iat", "exp", "jti"].includes(key)));
  const assertion = await createOrchestratorRegistryTerminalReceiptAssertion(
    privateJwk, "ledger-terminal-key-01", claims,
  );
  return { assertion, privateJwk, publicJwk, claims, expected };
}

test("verifies an Ed25519 Registry-specific terminal receipt and exact linkage", async () => {
  const value = await fixture();
  const verified = await verifyOrchestratorRegistryTerminalReceiptAssertion(
    value.assertion,
    { "ledger-terminal-key-01": value.publicJwk },
    { "ledger-terminal-key-01": { status: "active" } },
    value.expected,
  );
  assert.equal(verified.registryLinkageDigest, value.claims.registryLinkageDigest);
  assert.equal(verified.keyId, "ledger-terminal-key-01");
  assert.equal(verified.jti, value.claims.jti);
});

test("rejects a forged terminal receipt signature", async () => {
  const value = await fixture();
  const parts = value.assertion.split(".");
  const signature = parts[3];
  const forged = [parts[0], parts[1], parts[2], (signature[0] === "A" ? "B" : "A") + signature.slice(1)].join(".");
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      forged, { "ledger-terminal-key-01": value.publicJwk },
      { "ledger-terminal-key-01": { status: "active" } }, value.expected,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_ASSERTION_REJECTED",
  );
});

test("rejects a valid assertion replayed against a different Registry linkage", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      value.assertion, { "ledger-terminal-key-01": value.publicJwk },
      { "ledger-terminal-key-01": { status: "active" } },
      { ...value.expected, registryLinkageDigest: "9".repeat(64) },
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_SCOPE_MISMATCH",
  );
});

test("rejects a terminal receipt after its assertion expiry", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      value.assertion, { "ledger-terminal-key-01": value.publicJwk },
      { "ledger-terminal-key-01": { status: "active" } }, value.expected, Date.now() + 120000,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_ASSERTION_REJECTED",
  );
});

test("accepts a verify-only key only for a receipt issued before its retention deadline", async () => {
  const value = await fixture();
  const verified = await verifyOrchestratorRegistryTerminalReceiptAssertion(
    value.assertion,
    { "ledger-terminal-key-01": value.publicJwk },
    { "ledger-terminal-key-01": { status: "verify_only", verifyOnlyUntil: Date.now() + 60000 } },
    value.expected,
  );
  assert.equal(verified.keyId, "ledger-terminal-key-01");
});

test("rejects revoked keys and private key material at the verifier boundary", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      value.assertion, { "ledger-terminal-key-01": value.publicJwk },
      { "ledger-terminal-key-01": { status: "revoked", revokedAt: Date.now() } }, value.expected,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_ASSERTION_REJECTED",
  );
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      value.assertion, { "ledger-terminal-key-01": value.privateJwk },
      { "ledger-terminal-key-01": { status: "active" } }, value.expected,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID",
  );
});

test("rejects extension claims rather than silently changing the receipt protocol", async () => {
  const value = await fixture();
  await assert.rejects(
    createOrchestratorRegistryTerminalReceiptAssertion(value.privateJwk, "ledger-terminal-key-01", {
      ...value.claims,
      unrecognizedAuthority: true,
    }),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_ASSERTION_REJECTED",
  );
});

test("accepts JOSE EdDSA metadata and undefined WebCrypto members but rejects conflicting key metadata", async () => {
  const value = await fixture();
  const privateJwk = {
    ...value.privateJwk,
    alg: "EdDSA",
    dp: undefined,
    use: undefined,
    pub: undefined,
    priv: undefined,
  };
  const publicJwk = {
    ...value.publicJwk,
    alg: "EdDSA",
    d: undefined,
    use: undefined,
    pub: undefined,
    priv: undefined,
  };
  const assertion = await createOrchestratorRegistryTerminalReceiptAssertion(
    privateJwk, "ledger-terminal-key-01", value.claims,
  );
  const verified = await verifyOrchestratorRegistryTerminalReceiptAssertion(
    assertion,
    { "ledger-terminal-key-01": publicJwk },
    { "ledger-terminal-key-01": { status: "active" } },
    value.expected,
  );
  assert.equal(verified.keyId, "ledger-terminal-key-01");

  await assert.rejects(
    createOrchestratorRegistryTerminalReceiptAssertion(
      { ...privateJwk, alg: "Ed25519" }, "ledger-terminal-key-01", value.claims,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID",
  );
  await assert.rejects(
    verifyOrchestratorRegistryTerminalReceiptAssertion(
      assertion,
      { "ledger-terminal-key-01": { ...publicJwk, alg: "RS256" } },
      { "ledger-terminal-key-01": { status: "active" } },
      value.expected,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID",
  );
  await assert.rejects(
    createOrchestratorRegistryTerminalReceiptAssertion(
      { ...privateJwk, use: "sig" }, "ledger-terminal-key-01", value.claims,
    ),
    error => error.code === "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID",
  );
});
