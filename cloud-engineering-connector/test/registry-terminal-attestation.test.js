import test from "node:test";
import assert from "node:assert/strict";
import { compareCanonicalStrings } from "../orchestrator-protocol.js";
import {
  createRegistryTerminalAttestation,
  verifyRegistryTerminalAttestation,
} from "../identity/registry-terminal-attestation.js";

const metadata = new Set(["v", "iss", "aud", "sub", "operation", "iat", "exp", "jti"]);

async function fixture() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete privateJwk.alg;
  delete publicJwk.alg;
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    admissionId: "admission-001",
    attemptNumber: 1,
    aud: "tenant-directory-and-registry",
    directoryAcceptanceDigest: "a".repeat(64),
    directoryAcceptanceEventId: "directory-acceptance-event-001",
    environment: "staging",
    exp: now + 300,
    iat: now,
    iss: "master-brain-registry-terminal-attestor",
    jti: "terminal-attestor-jti-001",
    ledgerReceiptDigest: "b".repeat(64),
    operation: "attestRegistryTerminalization",
    operationId: "op-" + "c".repeat(64),
    outboxId: "outbox-001",
    projectId: "project-001",
    registryLinkageDigest: "d".repeat(64),
    terminalState: "COMPLETED",
    sub: "service:registry-terminal-attestor",
    taskId: "task-001",
    tenantId: "tenant-001",
    v: 1,
  };
  const expected = Object.fromEntries(Object.entries(claims).filter(([key]) => !metadata.has(key)));
  const assertion = await createRegistryTerminalAttestation(privateJwk, "terminalA", claims);
  const publicKeys = {
    terminalA: {
      crv: publicJwk.crv,
      ext: true,
      key_ops: ["verify"],
      kty: publicJwk.kty,
      x: publicJwk.x,
    },
  };
  return {
    assertion,
    privateJwk,
    publicJwk,
    claims,
    expected,
    publicKeys,
    keyStatus: { terminalA: { status: "active" } },
  };
}

test("creates and verifies a canonical Ed25519 Registry terminal attestation for the exact scope", async () => {
  const value = await fixture();
  const verified = await verifyRegistryTerminalAttestation(
    value.assertion, value.publicKeys, value.keyStatus, value.expected,
  );
  assert.equal(verified.terminalState, "COMPLETED");
  assert.equal(verified.registryLinkageDigest, value.claims.registryLinkageDigest);
  assert.equal(verified.keyId, "terminalA");
});

test("rejects a tampered Registry terminal attestation signature", async () => {
  const value = await fixture();
  const parts = value.assertion.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  await assert.rejects(
    verifyRegistryTerminalAttestation(parts.join("."), value.publicKeys, value.keyStatus, value.expected),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_REJECTED",
  );
});

test("rejects a valid attestation replayed against a different Ledger or Directory digest", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryTerminalAttestation(
      value.assertion, value.publicKeys, value.keyStatus,
      { ...value.expected, ledgerReceiptDigest: "e".repeat(64) },
    ),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_SCOPE_MISMATCH",
  );
});

test("rejects revoked or expired verify-only Attestor keys", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyRegistryTerminalAttestation(
      value.assertion, value.publicKeys,
      { terminalA: { status: "revoked", revokedAt: Date.now() } },
      value.expected,
    ),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_REJECTED",
  );
  await assert.rejects(
    verifyRegistryTerminalAttestation(
      value.assertion, value.publicKeys,
      { terminalA: { status: "verify_only", verifyOnlyUntil: Date.now() - 1 } },
      value.expected,
    ),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_REJECTED",
  );
});

test("rejects Task-like non-COMPLETED terminal states and malformed JWKs", async () => {
  const value = await fixture();
  await assert.rejects(
    createRegistryTerminalAttestation(value.privateJwk, "terminalA", {
      ...value.claims,
      terminalState: "CANCELLED",
    }),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_REJECTED",
  );
  await assert.rejects(
    verifyRegistryTerminalAttestation(
      value.assertion, { terminalA: value.privateJwk }, value.keyStatus, value.expected,
    ),
    error => error.code === "REGISTRY_TERMINAL_ATTESTATION_KEY_INVALID",
  );
});

test("computes an immutable Directory acceptance digest that survives terminal ACK", async () => {
  const { registryTerminalDirectoryAcceptanceDigest } = await import("../identity/registry-terminal-attestation.js");
  const { sha256Canonical } = await import("../orchestrator-protocol.js");
  assert.equal(typeof registryTerminalDirectoryAcceptanceDigest, "function");
  const receipt = {
    acceptanceId: "directory-acceptance-001",
    acceptanceEventId: "directory-acceptance-event-001",
    attemptNumber: 1,
    environment: "staging",
    eventId: "directory-acceptance-event-001",
    eventRevision: 1,
    operationId: "op-" + "a".repeat(64),
    operationState: "ACCEPTED",
    operationType: "execution_start",
    outboxId: "directory-outbox-001",
    outboxState: "LEASED",
    projectId: "project-001",
    requestDigest: "b".repeat(64),
    scheduledWindow: "window-001",
    schedulerNamespace: "scheduler-default",
    taskId: "task-001",
    tenantId: "tenant-001",
  };
  const payload = {
    v: 1,
    acceptanceId: receipt.acceptanceId,
    acceptanceEventId: receipt.acceptanceEventId,
    environment: receipt.environment,
    operationId: receipt.operationId,
    operationType: receipt.operationType,
    projectId: receipt.projectId,
    requestDigest: receipt.requestDigest,
    scheduledWindow: receipt.scheduledWindow,
    schedulerNamespace: receipt.schedulerNamespace,
    taskId: receipt.taskId,
    tenantId: receipt.tenantId,
  };
  const expected = await sha256Canonical(payload);
  assert.equal(await registryTerminalDirectoryAcceptanceDigest(receipt), expected);
  assert.equal(
    await registryTerminalDirectoryAcceptanceDigest({
      ...receipt,
      eventId: "directory-terminal-event-002",
      eventRevision: 2,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
    }),
    expected,
  );
  assert.notEqual(
    await registryTerminalDirectoryAcceptanceDigest({ ...receipt, requestDigest: "c".repeat(64) }),
    expected,
  );
});


test("allows a reserved issuance to be signed after a worker retry while it remains unexpired", async () => {
  const value = await fixture();
  const now = Math.floor(Date.now() / 1000);
  const claims = { ...value.claims, iat: now - 120, exp: now + 780 };
  const expected = Object.fromEntries(Object.entries(claims).filter(([key]) => !metadata.has(key)));
  const assertion = await createRegistryTerminalAttestation(value.privateJwk, "terminalA", claims);
  const verified = await verifyRegistryTerminalAttestation(
    assertion, value.publicKeys, value.keyStatus, expected,
  );
  assert.equal(verified.iat, now - 120);
  assert.equal(verified.exp, now + 780);
});


test("compareCanonicalStrings preserves ECMAScript UTF-16 code-unit ordering", () => {
  const values = ["é", "Z", "a", "😀", "\\uE000", "\\u{10000}"];
  assert.deepEqual(
    [...values].sort(compareCanonicalStrings),
    [...values].sort(),
  );
});
