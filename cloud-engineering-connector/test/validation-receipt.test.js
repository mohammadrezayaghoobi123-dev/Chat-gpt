import test from "node:test";
import assert from "node:assert/strict";
import { createValidationReceipt, verifyValidationReceipt } from "../identity/validation-receipt.js";

const nowMs = 1_798_761_600_000;
const scope = Object.freeze({
  environment: "staging",
  taskId: "task-001",
  tenantId: "tenant-001",
  projectId: "project-001",
  taskVersion: 7,
  leaseGeneration: 12,
  evidenceDigest: "a".repeat(64),
  registryRevision: 31,
  membershipRevision: 44,
  result: "VALID",
});

async function keyPair() {
  return crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
}

test("Validation Receipt verifies the exact task evidence scope with Ed25519", async () => {
  const pair = await keyPair();
  const token = await createValidationReceipt(pair.privateKey, "validator-2026-01", scope, nowMs);
  const verified = await verifyValidationReceipt(
    { "validator-2026-01": pair.publicKey },
    token,
    { ...scope, nowMs },
    { activeKid: "validator-2026-01", revision: 1, verifyOnlyUntil: {} },
  );
  for (const key of ["taskId", "tenantId", "projectId", "taskVersion", "leaseGeneration",
    "evidenceDigest", "registryRevision", "membershipRevision", "result"]) {
    assert.equal(verified[key], scope[key]);
  }
  assert.match(verified.jti, /^mbv-[A-Za-z0-9_-]{32}$/);
  assert.equal(verified.keyPolicyRevision, 1);
  assert.equal(Object.isFrozen(verified), true);
});

test("Validation Receipt rejects scope substitution", async () => {
  const pair = await keyPair();
  const token = await createValidationReceipt(pair.privateKey, "validator-2026-01", scope, nowMs);
  const policy = { activeKid: "validator-2026-01", revision: 1, verifyOnlyUntil: {} };
  for (const changes of [
    { taskId: "task-002" }, { tenantId: "tenant-002" }, { projectId: "project-002" },
    { taskVersion: 8 }, { leaseGeneration: 13 }, { evidenceDigest: "b".repeat(64) },
    { registryRevision: 32 }, { membershipRevision: 45 },
  ]) {
    await assert.rejects(verifyValidationReceipt(
      { "validator-2026-01": pair.publicKey }, token, { ...scope, ...changes, nowMs }, policy,
    ), error => error.code === "VALIDATION_RECEIPT_REJECTED");
  }
});

test("Validation Receipt rejects expired, future-issued, malformed, tampered, and non-VALID claims", async () => {
  const pair = await keyPair();
  const token = await createValidationReceipt(pair.privateKey, "validator-2026-01", scope, nowMs);
  const keys = { "validator-2026-01": pair.publicKey };
  const policy = { activeKid: "validator-2026-01", revision: 1, verifyOnlyUntil: {} };
  await assert.rejects(verifyValidationReceipt(keys, token, { ...scope, nowMs: nowMs + 120_000 }, policy),
    error => error.code === "VALIDATION_RECEIPT_REJECTED");
  await assert.rejects(verifyValidationReceipt(keys, token, { ...scope, nowMs: nowMs - 120_000 }, policy),
    error => error.code === "VALIDATION_RECEIPT_REJECTED");
  for (const malformed of ["", "v1.validator-2026-01.!.x", token + ".extra"]) {
    await assert.rejects(verifyValidationReceipt(keys, malformed, { ...scope, nowMs }, policy),
      error => error.code === "VALIDATION_RECEIPT_REJECTED");
  }
  const parts = token.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  await assert.rejects(verifyValidationReceipt(keys, parts.join("."), { ...scope, nowMs }, policy),
    error => error.code === "VALIDATION_RECEIPT_REJECTED");
  await assert.rejects(createValidationReceipt(pair.privateKey, "validator-2026-01",
    { ...scope, result: "UNKNOWN" }, nowMs), error => error.code === "VALIDATION_RECEIPT_REJECTED");
});

test("Validation Receipt rejects a missing or invalid monotonic key-policy revision", async () => {
  const pair = await keyPair();
  const token = await createValidationReceipt(pair.privateKey, "validator-2026-01", scope, nowMs);
  for (const policy of [
    { activeKid: "validator-2026-01", verifyOnlyUntil: {} },
    { activeKid: "validator-2026-01", revision: 0, verifyOnlyUntil: {} },
    { activeKid: "validator-2026-01", revision: 1.5, verifyOnlyUntil: {} },
  ]) {
    await assert.rejects(verifyValidationReceipt(
      { "validator-2026-01": pair.publicKey }, token, { ...scope, nowMs }, policy,
    ), error => error.code === "VALIDATION_RECEIPT_REJECTED");
  }
});

test("Validation Receipt enforces active-key and verify-only rotation policy", async () => {
  const oldPair = await keyPair();
  const newPair = await keyPair();
  const token = await createValidationReceipt(oldPair.privateKey, "validator-old", scope, nowMs);
  const keys = { "validator-old": oldPair.publicKey, "validator-new": newPair.publicKey };
  await assert.rejects(verifyValidationReceipt(keys, token, { ...scope, nowMs },
    { activeKid: "validator-new", revision: 2, verifyOnlyUntil: {} }),
    error => error.code === "VALIDATION_RECEIPT_REJECTED");
  const grace = { activeKid: "validator-new", revision: 2, verifyOnlyUntil: { "validator-old": nowMs + 30_000 } };
  const accepted = await verifyValidationReceipt(keys, token, { ...scope, nowMs }, grace);
  assert.equal(accepted.kid, "validator-old");
  await assert.rejects(verifyValidationReceipt(keys, token, { ...scope, nowMs: nowMs + 31_000 },
    grace), error => error.code === "VALIDATION_RECEIPT_REJECTED");
});
