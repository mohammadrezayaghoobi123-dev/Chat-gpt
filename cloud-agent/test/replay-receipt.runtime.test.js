import { describe, expect, it } from "vitest";
import {
  canonicalizeJcs,
  computeReplayEventHash,
  verifyReplayEventSignature
} from "../src/replay-receipt.js";

const EVENT = Object.freeze({
  schema_version: "master-brain-replay-event/v1",
  namespace: "master-brain-security-engine",
  shard_map_version: "replay-registry-v1",
  shard_id: "replay-registry-v1-shard-07",
  epoch: 1,
  sequence: 1,
  previous_event_hash: "0".repeat(64),
  operation_id: "op_0123456789abcdef",
  identity: Object.freeze({
    issuer: "https://token.actions.githubusercontent.com",
    workflow_identity: "https://github.com/example/repo/.github/workflows/test.yml@refs/heads/main",
    repository_id: 123456,
    run_id: 987654,
    run_attempt: 1
  }),
  record_sha256: "a".repeat(64),
  outcome: "CONSUMED",
  signer_id: "tra-primary",
  key_id: "ed25519-2026-01"
});

function fromHex(value) {
  return Uint8Array.from(value.match(/.{2}/g), byte => Number.parseInt(byte, 16));
}

describe("Cloudflare Workers runtime: Replay Registry receipt primitives", () => {
  it("uses the same JCS serialization in the Worker runtime", () => {
    expect(canonicalizeJcs({ z: 0, a: { c: 1, b: 2 } })).toBe('{"a":{"b":2,"c":1},"z":0}');
  });

  it("computes the frozen SHA-256 event hash in the Worker runtime", async () => {
    await expect(computeReplayEventHash(EVENT)).resolves.toBe(
      "d5194b5473d6ebe0d25984aa3d57faddaf92cc12c240a5e25ec1a0db2ff0e91e"
    );
  });

  it("verifies the frozen Ed25519 signature with Workers WebCrypto", async () => {
    const publicKey = fromHex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    const signature = fromHex("c66db9b5a53e5bd8eb04801198c9e3a5428c361e3d6677c4c25c311947e3134402543042fe819020ff33906fb771462f74000fad4da0d972aa23645221fd3807");

    await expect(verifyReplayEventSignature(EVENT, signature, publicKey)).resolves.toBe(true);
    await expect(verifyReplayEventSignature(
      { ...EVENT, record_sha256: "b".repeat(64) },
      signature,
      publicKey
    )).resolves.toBe(false);
  });
});
