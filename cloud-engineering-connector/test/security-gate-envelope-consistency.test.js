import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateMbtg1LedgerConsistency, verifyMbtg1EnvelopeSignature } from "../security-gate-envelope-consistency.js";

function encode(value) {
  return btoa(value).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}
const vector = JSON.parse(readFileSync(
  new URL("../test-vectors/mbtg1-v1-valid-ed25519.json", import.meta.url),
  "utf8",
));
function fromHex(value) {
  return Uint8Array.from(value.match(/.{2}/g), byte => Number.parseInt(byte, 16));
}
function encodeBytes(value) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}
function encodeUtf8(value) {
  return encodeBytes(new TextEncoder().encode(value));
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

test("rejects payloads larger than the decoded 16 KiB claim bound", () => {
  const payload = `{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"${"a".repeat(64)}","z":"${"x".repeat(16 * 1024)}"}`;
  const envelope = `mbtg1.key-1.${encodeUtf8(payload)}.${encode("x".repeat(64))}`;
  assert.ok(new TextEncoder().encode(envelope).byteLength < 24 * 1024);
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  }), /decoded payload size/i);
});

test("rejects unbounded or control-bearing expected correlation IDs", () => {
  const { envelope } = fixture();
  for (const correlationId of ["x".repeat(129), "corr-001" + String.fromCharCode(10)]) {
    assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
      correlationId,
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    }), /expected correlationId/i);
  }
});

test("rejects control characters in the signed correlation ID", () => {
  const payload = '{"correlation_id":"corr\\n001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '"}';
  const envelope = `mbtg1.key-1.${encodeUtf8(payload)}.${encode("x".repeat(64))}`;
  assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  }), /correlation_id/i);
});

test("accepts canonical ECMAScript number serialization edge cases", () => {
  const values = [
    "333333333.3333333",
    "4.5",
    "0.002",
    "1e+30",
    "0.000001",
    "1e-7",
    "100000000000000000000",
    "1e+21",
    "0",
  ];
  for (const value of values) {
    const payload = `{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"${"a".repeat(64)}","z":${value}}`;
    const envelope = `mbtg1.key-1.${encodeUtf8(payload)}.${encode("x".repeat(64))}`;
    assert.equal(validateMbtg1LedgerConsistency(envelope, {
      correlationId: "corr-001",
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    }).correlationId, "corr-001", `canonical number rejected: ${value}`);
  }
});

test("rejects non-canonical ECMAScript number spellings", () => {
  const values = [
    "333333333.33333329",
    "4.50",
    "2e-3",
    "1E30",
    "1e-6",
    "1e+20",
    "1e21",
    "-0",
  ];
  for (const value of values) {
    const payload = `{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"${"a".repeat(64)}","z":${value}}`;
    const envelope = `mbtg1.key-1.${encodeUtf8(payload)}.${encode("x".repeat(64))}`;
    assert.throws(() => validateMbtg1LedgerConsistency(envelope, {
      correlationId: "corr-001",
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    }), /canonical JSON/i, `non-canonical number accepted: ${value}`);
  }
});

test("uses UTF-16 code-unit ordering for non-BMP property names", () => {
  const canonical = '{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '","😀":1,"":2}';
  const nonCanonical = '{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '","":2,"😀":1}';
  const expected = {
    correlationId: "corr-001",
    nonceHash: "a".repeat(64),
    expiresAt: 1_800_000_000_000,
  };
  const validEnvelope = `mbtg1.key-1.${encodeUtf8(canonical)}.${encode("x".repeat(64))}`;
  const invalidEnvelope = `mbtg1.key-1.${encodeUtf8(nonCanonical)}.${encode("x".repeat(64))}`;
  assert.equal(validateMbtg1LedgerConsistency(validEnvelope, expected).correlationId, "corr-001");
  assert.throws(() => validateMbtg1LedgerConsistency(invalidEnvelope, expected), /canonical JSON/i);
});

test("verifies the deterministic AT-03B Ed25519 vector with the exact domain-separated input", async () => {
  const valid = await verifyMbtg1EnvelopeSignature(vector.envelope, fromHex(vector.public_key_hex));
  assert.equal(valid, true);
});

test("rejects a one-byte payload mutation under the deterministic signature", async () => {
  const segments = vector.envelope.split(".");
  const payload = Uint8Array.from(Buffer.from(segments[2], "base64url"));
  payload[payload.length - 1] ^= 1;
  segments[2] = encodeBytes(payload);
  assert.equal(await verifyMbtg1EnvelopeSignature(segments.join("."), fromHex(vector.public_key_hex)), false);
});

test("rejects a changed key ID because kid is included in the signed input", async () => {
  const segments = vector.envelope.split(".");
  segments[1] = "test-ed25519-v2";
  assert.equal(await verifyMbtg1EnvelopeSignature(segments.join("."), fromHex(vector.public_key_hex)), false);
});

test("rejects a modified Ed25519 signature", async () => {
  const segments = vector.envelope.split(".");
  const signature = fromHex(vector.signature_hex);
  signature[0] ^= 1;
  segments[3] = encodeBytes(signature);
  assert.equal(await verifyMbtg1EnvelopeSignature(segments.join("."), fromHex(vector.public_key_hex)), false);
});

test("rejects a non-canonical key ID before cryptographic verification", async () => {
  const segments = vector.envelope.split(".");
  segments[1] = "Test-ed25519-v1";
  await assert.rejects(
    verifyMbtg1EnvelopeSignature(segments.join("."), fromHex(vector.public_key_hex)),
    /canonical kid/i,
  );
});

test("rejects a different well-sized Ed25519 public key", async () => {
  assert.equal(
    await verifyMbtg1EnvelopeSignature(vector.envelope, new Uint8Array(32).fill(7)),
    false,
  );
});

test("rejects an incorrectly sized public key", async () => {
  await assert.rejects(
    verifyMbtg1EnvelopeSignature(vector.envelope, new Uint8Array(31)),
    /32 raw bytes/i,
  );
});

test("accepts dotted key IDs allowed by the A-side registry grammar", () => {
  const { expected, envelope } = fixture();
  const segments = envelope.split(".");
  segments[1] = "registry.key-v1";
  const result = validateMbtg1LedgerConsistency(segments.join("."), expected);
  assert.equal(result.keyId, "registry.key-v1");
});

test("does not claim to verify the Ed25519 signature", () => {
  const { expected, envelope } = fixture();
  assert.equal(validateMbtg1LedgerConsistency(envelope, expected).signatureVerified, false);
});
