import assert from "node:assert/strict";
import test from "node:test";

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

test("canonicalizes nested JSON objects using deterministic UTF-16 key ordering", () => {
  const value = { z: 0, a: { c: 1, b: 2 } };
  assert.equal(canonicalizeJcs(value), '{"a":{"b":2,"c":1},"z":0}');
  const nullPrototype = Object.create(null);
  nullPrototype.b = 2;
  nullPrototype.a = 1;
  assert.equal(canonicalizeJcs(nullPrototype), '{"a":1,"b":2}');

  const unicodeKeys = {};
  unicodeKeys["\uE000"] = 1;
  unicodeKeys["\u{1F600}"] = 2;
  assert.equal(canonicalizeJcs(unicodeKeys), '{"😀":2,"":1}');
});

test("uses ECMAScript-compatible canonical number serialization", () => {
  const value = {
    numbers: [333333333.33333329, 1e30, 4.50, 2e-3, 1e-27],
    negative_zero: -0
  };
  assert.equal(
    canonicalizeJcs(value),
    '{"negative_zero":0,"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27]}'
  );
});

test("escapes JSON control characters without escaping ordinary Unicode or slash", () => {
  assert.equal(canonicalizeJcs({ text: "\u000f\n€/$" }), '{"text":"\\u000f\\n€/$"}');
});

test("rejects values outside the JSON data model and ambiguous object shapes", () => {
  assert.throws(() => canonicalizeJcs(undefined), TypeError);
  assert.throws(() => canonicalizeJcs(Number.NaN), TypeError);
  assert.throws(() => canonicalizeJcs(Number.POSITIVE_INFINITY), TypeError);
  assert.throws(() => canonicalizeJcs(1n), TypeError);
  assert.throws(() => canonicalizeJcs(new Date()), TypeError);
  assert.throws(() => canonicalizeJcs("\uD800"), TypeError);

  const sparse = [];
  sparse.length = 1;
  assert.throws(() => canonicalizeJcs(sparse), TypeError);

  const accessor = {};
  Object.defineProperty(accessor, "secret", { enumerable: true, get() { return "value"; } });
  assert.throws(() => canonicalizeJcs(accessor), TypeError);

  const hiddenProperty = {};
  Object.defineProperty(hiddenProperty, "hidden", { value: true });
  assert.throws(() => canonicalizeJcs(hiddenProperty), TypeError);
  assert.throws(() => canonicalizeJcs(Object.create({ inherited: true })), TypeError);

  const extraArrayProperty = [];
  extraArrayProperty.label = "not-json-array-data";
  assert.throws(() => canonicalizeJcs(extraArrayProperty), TypeError);

  const badKey = {};
  badKey["\uD800"] = true;
  assert.throws(() => canonicalizeJcs(badKey), TypeError);

  const symbolKeyed = { visible: true };
  symbolKeyed[Symbol("hidden")] = false;
  assert.throws(() => canonicalizeJcs(symbolKeyed), TypeError);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeJcs(cyclic), TypeError);
});

test("computes the frozen, domain-separated Replay Registry event hash vector", async () => {
  assert.equal(
    await computeReplayEventHash(EVENT),
    "d5194b5473d6ebe0d25984aa3d57faddaf92cc12c240a5e25ec1a0db2ff0e91e"
  );
});

test("verifies the frozen Ed25519 receipt signature vector", async () => {
  const publicKey = fromHex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const signature = fromHex("c66db9b5a53e5bd8eb04801198c9e3a5428c361e3d6677c4c25c311947e3134402543042fe819020ff33906fb771462f74000fad4da0d972aa23645221fd3807");

  assert.equal(await verifyReplayEventSignature(EVENT, signature, publicKey), true);
  assert.equal(await verifyReplayEventSignature(
    { ...EVENT, record_sha256: "b".repeat(64) },
    signature,
    publicKey
  ), false);
  assert.equal(await verifyReplayEventSignature(EVENT, new Uint8Array(64), publicKey), false);
  assert.equal(await verifyReplayEventSignature(EVENT, signature, new Uint8Array(32)), false);
});

test("rejects malformed event envelopes before hashing or signature verification", async () => {
  await assert.rejects(computeReplayEventHash({ ...EVENT, unexpected: true }), TypeError);
  await assert.rejects(computeReplayEventHash({
    ...EVENT,
    identity: { ...EVENT.identity, repository_id: 0 }
  }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, sequence: Number.MAX_SAFE_INTEGER + 1 }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, previous_event_hash: "1".repeat(64) }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, outcome: "UNKNOWN" }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, namespace: "Master-Brain" }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, shard_map_version: "replay-registry-v2" }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, shard_id: "replay-registry-v1-shard-32" }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, operation_id: "short" }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, epoch: 0 }), TypeError);
  await assert.rejects(computeReplayEventHash({ ...EVENT, identity: { ...EVENT.identity, unexpected: true } }), TypeError);
  await assert.rejects(verifyReplayEventSignature({ ...EVENT, key_id: "" }, new Uint8Array(64), new Uint8Array(32)), TypeError);
});
