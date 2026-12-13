import { describe, expect, it } from "vitest";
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

describe("mbtg1 durable-ledger consistency preflight", () => {
  it("accepts canonical payload fields that exactly match the durable row", () => {
    const { expected, envelope } = fixture();
    expect(validateMbtg1LedgerConsistency(envelope, expected)).toMatchObject({
      keyId: "key-1",
      correlationId: expected.correlationId,
      nonceHash: expected.nonceHash,
      expiresAt: expected.expiresAt,
      signaturePresent: true,
      signatureVerified: false,
    });
  });

  it("rejects a nonce hash that differs from the durable row", () => {
    const { expected, envelope } = fixture({ nonce_hash: "b".repeat(64) });
    expect(() => validateMbtg1LedgerConsistency(envelope, expected)).toThrow(/nonce_hash/i);
  });

  it("rejects a correlation ID that differs from the durable row", () => {
    const { expected, envelope } = fixture({ correlation_id: "corr-other" });
    expect(() => validateMbtg1LedgerConsistency(envelope, expected)).toThrow(/correlation_id/i);
  });

  it("rejects an expiry that differs from the durable row", () => {
    const { expected, envelope } = fixture({ exp: 1_800_000_001 });
    expect(() => validateMbtg1LedgerConsistency(envelope, expected)).toThrow(/exp/i);
  });

  it("rejects duplicate JSON keys and non-canonical payload bytes", () => {
    const duplicate = '{"correlation_id":"corr-001","correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '"}';
    const envelope = `mbtg1.key-1.${encode(duplicate)}.${encode("x".repeat(64))}`;
    expect(() => validateMbtg1LedgerConsistency(envelope, fixture().expected)).toThrow(/canonical JSON/i);
  });

  it("rejects malformed transport and invalid base64url", () => {
    const { expected } = fixture();
    expect(() => validateMbtg1LedgerConsistency("mbtg1.key.payload.sig.extra", expected)).toThrow(/four-segment/i);
    expect(() => validateMbtg1LedgerConsistency("mbtg1.key.%%%. " + encode("x".repeat(64)), expected)).toThrow(/base64url/i);
  });

  it("rejects an omitted expected correlation ID even when the payload also omits it", () => {
    const payload = JSON.stringify({ exp: 1_800_000_000, nonce_hash: "a".repeat(64) });
    const envelope = `mbtg1.key-1.${encode(payload)}.${encode("x".repeat(64))}`;
    expect(() => validateMbtg1LedgerConsistency(envelope, {
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    })).toThrow(/correlationId/i);
  });

  it("rejects an empty expected correlation ID", () => {
    const { envelope } = fixture({ correlation_id: "" });
    expect(() => validateMbtg1LedgerConsistency(envelope, {
      correlationId: "",
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    })).toThrow(/correlationId/i);
  });

  it("rejects non-positive or unsafe expected ledger expiries", () => {
    const { envelope } = fixture({ exp: 0 });
    expect(() => validateMbtg1LedgerConsistency(envelope, {
      correlationId: "corr-001",
      nonceHash: "a".repeat(64),
      expiresAt: 0,
    })).toThrow(/expiresAt/i);
  });

  it("rejects invalid Unicode scalar sequences in canonical JSON strings", () => {
    const payload = '{"correlation_id":"corr-001","exp":1800000000,"nonce_hash":"' + "a".repeat(64) + '","z":"\\ud800"}';
    const envelope = `mbtg1.key-1.${encode(payload)}.${encode("x".repeat(64))}`;
    expect(() => validateMbtg1LedgerConsistency(envelope, {
      correlationId: "corr-001",
      nonceHash: "a".repeat(64),
      expiresAt: 1_800_000_000_000,
    })).toThrow(/Unicode/i);
  });

  it("does not claim to verify the Ed25519 signature", () => {
    const { expected, envelope } = fixture();
    expect(validateMbtg1LedgerConsistency(envelope, expected).signatureVerified).toBe(false);
  });
});
