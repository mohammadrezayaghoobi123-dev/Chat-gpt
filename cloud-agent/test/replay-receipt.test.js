import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  canonicalizeReplayEvent,
  hashReplayEvent,
  verifyReplayEventEnvelope
} from "../src/replay-receipt.js";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/replay-event-v1.json", import.meta.url), "utf8")
);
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

test("canonicalizes the cross-runtime golden event byte-for-byte", () => {
  assert.equal(canonicalizeReplayEvent(fixture.event), fixture.canonical_utf8);
});

test("hashes the canonical event with the versioned domain separator", async () => {
  assert.equal(await hashReplayEvent(fixture.event), fixture.event_hash);
});

test("verifies the Ed25519 event envelope against its pinned signer and key id", async () => {
  assert.equal(await verifyReplayEventEnvelope(envelope, trustedKey), true);
});

test("rejects a changed event even when the original hash and signature are supplied", async () => {
  const changed = { ...envelope, event: { ...fixture.event, outcome: "IDENTITY_CONFLICT" } };
  assert.equal(await verifyReplayEventEnvelope(changed, trustedKey), false);
});

test("rejects a mismatched signer or key id", async () => {
  assert.equal(await verifyReplayEventEnvelope(envelope, {
    ...trustedKey,
    key_id: "another-key"
  }), false);
  assert.equal(await verifyReplayEventEnvelope(envelope, {
    ...trustedKey,
    signer_id: "another-authority"
  }), false);
});

test("rejects cryptographically altered signatures and same-id substituted public keys", async () => {
  const changedSignature = envelope.signature.replace(/^./, envelope.signature[0] === "A" ? "B" : "A");
  const changedPublicKey = trustedKey.public_key.replace(/^./, trustedKey.public_key[0] === "A" ? "B" : "A");
  assert.equal(await verifyReplayEventEnvelope({ ...envelope, signature: changedSignature }, trustedKey), false);
  assert.equal(await verifyReplayEventEnvelope(envelope, { ...trustedKey, public_key: changedPublicKey }), false);
});

test("rejects malformed signature and public-key encodings", async () => {
  assert.equal(await verifyReplayEventEnvelope({ ...envelope, signature: "not-base64url" }, trustedKey), false);
  assert.equal(await verifyReplayEventEnvelope(envelope, {
    ...trustedKey,
    public_key: "AA"
  }), false);
});

test("rejects unknown event and identity fields and unknown schema versions", () => {
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, unexpected: true }),
    /field set/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({
      ...fixture.event,
      identity: { ...fixture.event.identity, unexpected: true }
    }),
    /identity.*field set/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, schema_version: 2 }),
    /schema version/i
  );
});

test("accepts the maximum safe integer but rejects overflow, floats and booleans", () => {
  assert.equal(typeof canonicalizeReplayEvent(fixture.event), "string");
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, sequence: Number.MAX_SAFE_INTEGER + 1 }),
    /sequence/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, epoch: 1.5 }),
    /epoch/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({
      ...fixture.event,
      identity: { ...fixture.event.identity, repository_id: true }
    }),
    /repository_id/i
  );
});

test("rejects malformed UTF-16 instead of producing runtime-dependent bytes", () => {
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, namespace: "tenant-" + String.fromCharCode(0xd800) }),
    /unicode/i
  );
});

test("pins the v1 shard map and rejects unknown versions or shard identifiers", () => {
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, shard_map_version: "replay-registry-v2" }),
    /shard_map_version/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, shard_id: "replay-registry-v1-shard-32" }),
    /shard_id/i
  );
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, shard_id: "replay-registry-v2-shard-07" }),
    /shard_id/i
  );
});

test("requires the fixed genesis hash for the first event in a shard", () => {
  const firstEvent = {
    ...fixture.event,
    sequence: 1,
    previous_event_hash: "0".repeat(64)
  };
  assert.equal(typeof canonicalizeReplayEvent(firstEvent), "string");
  assert.throws(
    () => canonicalizeReplayEvent({ ...firstEvent, previous_event_hash: "1".repeat(64) }),
    /genesis|previous_event_hash/i
  );
});

test("rejects short operation identifiers", () => {
  assert.throws(
    () => canonicalizeReplayEvent({ ...fixture.event, operation_id: "op-1" }),
    /operation_id/i
  );
});

test("rejects accessor-backed event fields without invoking getters", () => {
  let getterInvoked = false;
  const event = { ...fixture.event };
  Object.defineProperty(event, "namespace", {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      return fixture.event.namespace;
    }
  });

  assert.throws(() => canonicalizeReplayEvent(event), /accessor|data property|plain object/i);
  assert.equal(getterInvoked, false);

  const exotic = Object.assign(Object.create({ inherited: true }), fixture.event);
  assert.throws(() => canonicalizeReplayEvent(exotic), /plain object|prototype/i);
});
