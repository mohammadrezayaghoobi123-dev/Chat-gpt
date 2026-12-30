import { describe, expect, it } from "vitest";
import fixture from "./fixtures/replay-event-v1.json";
import {
  canonicalizeReplayEvent,
  hashReplayEvent,
  verifyReplayEventEnvelope
} from "../src/replay-receipt.js";

const envelope = {
  event: fixture.event,
  event_hash: fixture.event_hash,
  signature: fixture.signature
};
const trustedKey = {
  signer_id: fixture.event.signer_id,
  key_id: fixture.event.key_id,
  public_key: fixture.public_key
};

describe("Cloudflare Workers runtime: Replay Event v1 primitives", () => {
  it("produces the exact shared canonical UTF-8 tuple", () => {
    expect(canonicalizeReplayEvent(fixture.event)).toBe(fixture.canonical_utf8);
  });

  it("produces the exact domain-separated SHA-256 event hash", async () => {
    expect(await hashReplayEvent(fixture.event)).toBe(fixture.event_hash);
  });

  it("verifies the Ed25519 signature with WebCrypto in the Workers runtime", async () => {
    expect(await verifyReplayEventEnvelope(envelope, trustedKey)).toBe(true);
  });

  it("rejects a cryptographically altered signature with valid base64url encoding", async () => {
    const changedSignature = fixture.signature.replace(/^./, fixture.signature[0] === "A" ? "B" : "A");
    expect(await verifyReplayEventEnvelope({ ...envelope, signature: changedSignature }, trustedKey)).toBe(false);
  });

  it("fails closed for a tampered event hash or mismatched key identity", async () => {
    expect(await verifyReplayEventEnvelope({ ...envelope, event_hash: "0".repeat(64) }, trustedKey)).toBe(false);
    expect(await verifyReplayEventEnvelope(envelope, { ...trustedKey, key_id: "untrusted-key" })).toBe(false);
  });
});
