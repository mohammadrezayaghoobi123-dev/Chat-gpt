import test from "node:test";
import assert from "node:assert/strict";
import { validateMbtg1LedgerConsistency } from "../security-gate-envelope-consistency.js";

function encode(value) {
  return btoa(value).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}
function fixture(overrides = {}) {
  const expected = {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  };
  const payload = {
    correlation_id: expected.correlationId,
    exp: expected.expiresAt / 1000,
    nonce_hash: expected.nonceHash,
    ...overrides,
  };
  const bytes = JSON.stringify(payload);
  return { expected, envelope: `mbtg1.key-1.${encode(bytes)}.${encode("x".repeat(64))}` };
}

test("accepts canonical payload fields that exactly match the durable row", () => {
  const { expected, envelope } = fixture();
  const result = validateMbtg1LedgerConsistency(envelope, expected);
  assert.deepEqual(result, {
    keyId: "key-1",
    correlationId: expected.correlationId,
    nonceHash: expected.nonceHash,
    expiresAt: expected.expiresAt,
    signaturePresent: true,
    signatureVerified: false,
  });
});

test("rejects a nonce hash that differs from the durable row", () => {
  const { expected, envelope } = fixture({ nonce_hash: "b".repeat(64) });
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, expected), /nonce_hash/i);
});

test("rejects a correlation ID that differs from the durable row", () => {
  const { expected, envelope } = fixture({ correlation_id: "corr-other" });
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, expected), /correlation_id/i);
});

test("rejects an expiry that differs from the durable row", () => {
  const { expected, envelope } = fixture({ exp: 1_800_000_001 });
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, expected), /exp/i);
});

test("rejects duplicate JSON keys and non-canonical payload bytes", () => {
  const duplicate = '{"correlation_id":"corr-001","correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '"}';
  const envelope = `mbtg1.key-1.${encode(duplicate)}.${encode("x".repeat(64))}`;
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, fixture().expected), /canonical JSON/i);
});

test("rejects malformed transport and invalid payload base64url", () => {
  const { expected } = fixture();
  assert.throws(() => validateMbtg1LedgerConsistency("mbtg1.key.payload.sig.extra", expected), /four-segment/i);
  assert.throws(() => validateMbtg1LedgerConsistency("mbtg1.key.%%%." + encode("x".repeat(64)), expected), /base64url/i);
});

test("rejects an omitted expected correlation ID even when the payload also omits it", () => {
  const payload = JSON.stringify({ exp: 1_800_000_000, nonce_hash: "a".repeat(64) });
  const envelope = `mbtg1.key-1.${encode(payload)}.${encode("x".repeat(64))}`;
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  }), /correlationId/i);
});

test("rejects an empty expected correlation ID", () => {
  const { envelope } = fixture({ correlation_id: "" });
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    correlationId: "",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  }), /correlationId/i);
});

test("rejects non-positive expected ledger expiries", () => {
  const { envelope } = fixture({ exp: 0 });
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 0,
  }), /expiresAt/i);
});

test("rejects invalid Unicode scalar sequences in canonical JSON strings", () => {
  const payload = '{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '","z":"\\ud800"}';
  const envelope = `mbtg1.key-1.${encode(payload)}.${encode("x".repeat(64))}`;
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  }), /Unicode/i);
});

test("preserves RFC 8785 UTF-16 code-unit ordering for property names", () => {
  const payload = '{"A":1,"a":2,"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '"}';
  const envelope = `mbtg1.key-1.${encode(payload)}.${encode("x".repeat(64))}`;
  const result = validateMbtg1LedgerConsistency(envelope, {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  });
  assert.equal(result.correlationId, "corr-001");
});

test("does not claim to verify the Ed25519 signature", () => {
  const { expected, envelope } = fixture();
  assert.equal(validateMbtg1LedgerConsistency(envelope, expected).signatureVerified, false);
});
