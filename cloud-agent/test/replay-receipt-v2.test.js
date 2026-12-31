import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  canonicalizeReplayV2,
  parseReplayV2Json,
  hashReplayRequestV2,
  hashReplayAuthorizationV2,
  hashReplayEventV2,
  verifyReplayV2Envelope
} from "../src/replay-receipt-v2.js";

const zeroHash = "0".repeat(64);
const encoder = new TextEncoder();
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};
const domain = (name, hash) => concat(
  encoder.encode(name),
  Uint8Array.from(hash.match(/../g), x => parseInt(x, 16))
);
const b64url = bytes => Buffer.from(bytes).toString("base64url");

async function signedFixture(options = {}) {
  const subtle = globalThis.crypto.subtle;
  const witness = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const policy = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const witnessPublic = new Uint8Array(await subtle.exportKey("raw", witness.publicKey));
  const policyPublic = new Uint8Array(await subtle.exportKey("raw", policy.publicKey));
  const identity = {
    issuer: "https://issuer.example",
    workflow_identity: options.workflowIdentity ?? "repo:org/project:ref:refs/heads/main",
    repository_id: 11,
    run_id: 22,
    run_attempt: 1
  };
  const requestCore = {
    schema_version: 2,
    namespace: options.requestNamespace ?? "tenant-a",
    identity,
    record_sha256: "a".repeat(64),
    protocol_version: "replay-registry-v2"
  };
  const requestHash = await hashReplayRequestV2(requestCore);
  const authorizationCore = {
    schema_version: 2,
    authorization_id: "auth-1",
    namespace: options.authorizationNamespace ?? "tenant-a",
    identity,
    operation_id: "op-1",
    request_hash: requestHash,
    authority_epoch: 1,
    shard_map_version: "map-1",
    shard_id: "shard-1",
    expected_sequence: 0,
    expected_previous_event_hash: zeroHash,
    policy_epoch: 1,
    policy_key_id: options.policyKeyId ?? "policy-key-1",
    max_clock_quality_ms: 5,
    not_before_ms: 1000,
    expires_at_ms: 2000
  };
  const authorizationHash = await hashReplayAuthorizationV2(authorizationCore);
  const policySignature = b64url(new Uint8Array(await subtle.sign(
    "Ed25519", policy.privateKey,
    domain("MASTER-BRAIN-REPLAY-POLICY-SIGNATURE-V2\0", authorizationHash)
  )));
  const eventCore = {
    schema_version: 2,
    namespace: options.eventNamespace ?? "tenant-a",
    shard_map_version: "map-1",
    shard_id: "shard-1",
    authority_epoch: 1,
    sequence: 1,
    previous_event_hash: zeroHash,
    operation_id: "op-1",
    identity,
    request_hash: requestHash,
    record_sha256: requestCore.record_sha256,
    outcome: "CONSUMED",
    created_at_ms: 1500,
    clock_quality_ms: 2,
    signer_id: options.signerId ?? "witness-1",
    key_id: options.keyId ?? "witness-key-1",
    signature_algorithm: "Ed25519",
    key_epoch: 1,
    policy_authorization_id: "auth-1",
    policy_epoch: 1,
    policy_authorization_hash: authorizationHash
  };
  const eventHash = await hashReplayEventV2(eventCore);
  const witnessSignature = b64url(new Uint8Array(await subtle.sign(
    "Ed25519", witness.privateKey,
    domain("MASTER-BRAIN-REPLAY-SIGNATURE-V2\0", eventHash)
  )));
  return {
    envelope: {
      event_core: eventCore,
      event_hash: eventHash,
      witness_signature: witnessSignature,
      policy_authorization: {
        authorization_core: authorizationCore,
        authorization_hash: authorizationHash,
        policy_signature: policySignature
      }
    },
    trustedKeys: {
      witness: {
        signer_id: options.trustedSignerId ?? options.signerId ?? "witness-1",
        key_id: options.trustedKeyId ?? options.keyId ?? "witness-key-1",
        key_epoch: 1,
        public_key: b64url(witnessPublic)
      },
      policy: {
        policy_key_id: options.trustedPolicyKeyId ?? options.policyKeyId ?? "policy-key-1",
        policy_epoch: 1,
        public_key: b64url(policyPublic)
      }
    }
  };
}

test("JCS_NFC canonicalization normalizes values and sorts member names", () => {
  const decomposed = "e" + String.fromCharCode(769);
  const composed = String.fromCharCode(233);
  assert.equal(canonicalizeReplayV2({ z: decomposed, a: 1 }), '{"a":1,"z":"' + composed + '"}');
});

test("JCS_NFC rejects member names colliding after normalization", () => {
  const composed = String.fromCharCode(233);
  const decomposed = "e" + String.fromCharCode(769);
  assert.throws(() => canonicalizeReplayV2({ [composed]: 1, [decomposed]: 2 }), /collid/i);
});

test("JCS_NFC rejects malformed Unicode and accessor-backed arrays", () => {
  assert.throws(() => canonicalizeReplayV2("\ud800"), /Unicode/i);
  const values = [];
  Object.defineProperty(values, "0", {
    enumerable: true,
    configurable: true,
    get() { throw new Error("getter must not execute"); }
  });
  values.length = 1;
  assert.throws(() => canonicalizeReplayV2(values), /data propert/i);
});

test("strict JSON parser rejects duplicate and NFC-colliding member names", () => {
  assert.throws(() => parseReplayV2Json('{"x":1,"x":2}'), /duplicate/i);
  const decomposed = "e" + String.fromCharCode(769);
  const composed = String.fromCharCode(233);
  assert.throws(() => parseReplayV2Json('{"' + composed + '":1,"' + decomposed + '":2}'), /duplicate/i);
});

test("request, authorization and event hashes use separate fixed domains", async () => {
  const { envelope } = await signedFixture();
  assert.match(await hashReplayRequestV2({
    schema_version: 2,
    namespace: "tenant-a",
    identity: envelope.event_core.identity,
    record_sha256: envelope.event_core.record_sha256,
    protocol_version: "replay-registry-v2"
  }), /^[0-9a-f]{64}$/);
  assert.equal(
    await hashReplayAuthorizationV2(envelope.policy_authorization.authorization_core),
    envelope.policy_authorization.authorization_hash
  );
  assert.equal(await hashReplayEventV2(envelope.event_core), envelope.event_hash);
});

test("verifies policy authorization binding and witness signature from raw JSON only", async () => {
  const { envelope, trustedKeys } = await signedFixture();
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(envelope), trustedKeys), true);
  assert.equal(await verifyReplayV2Envelope(envelope, trustedKeys), false);
});

test("Policy key ID comparison accepts canonically equivalent Unicode", async () => {
  const decomposed = "policy-e" + String.fromCharCode(769);
  const composed = "policy-" + String.fromCharCode(233);
  const { envelope, trustedKeys } = await signedFixture({
    policyKeyId: decomposed,
    trustedPolicyKeyId: composed
  });
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(envelope), trustedKeys), true);
});

test("raw v2 JSON parser rejects malformed Unicode in values and member names", () => {
  assert.throws(() => parseReplayV2Json('"\\ud800"'), /Unicode/i);
  assert.throws(() => parseReplayV2Json('{"value":"\\udfff"}'), /Unicode/i);
  const malformedName = String.fromCharCode(0xd800);
  assert.throws(() => parseReplayV2Json('{"' + malformedName + '":1}'), /Unicode/i);
});

test("raw v2 JSON rejects duplicate fields before object materialization", async () => {
  const { envelope, trustedKeys } = await signedFixture();
  const raw = JSON.stringify(envelope);
  const needle = '"event_hash":"' + envelope.event_hash + '"';
  assert.ok(raw.includes(needle));
  const duplicate = raw.replace(needle, needle + ',"event_hash":"' + envelope.event_hash + '"');
  assert.equal(await verifyReplayV2Envelope(duplicate, trustedKeys), false);
});

test("rejects accessor-backed envelope fields without invoking getters", async () => {
  const { envelope, trustedKeys } = await signedFixture();
  let invoked = false;
  const hostile = { ...envelope };
  Object.defineProperty(hostile, "event_hash", {
    enumerable: true,
    configurable: true,
    get() { invoked = true; return envelope.event_hash; }
  });
  assert.equal(await verifyReplayV2Envelope(hostile, trustedKeys), false);
  assert.equal(invoked, false);
});

test("rejects v1 envelopes and tampered authorization or event without fallback", async () => {
  const { envelope, trustedKeys } = await signedFixture();
  assert.equal(await verifyReplayV2Envelope({ event: {}, event_hash: zeroHash, signature: "AA" }, trustedKeys), false);
  const changedAuthorization = structuredClone(envelope);
  changedAuthorization.policy_authorization.authorization_core.operation_id = "op-2";
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(changedAuthorization), trustedKeys), false);
  const changedEvent = structuredClone(envelope);
  changedEvent.event_core.sequence = 2;
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(changedEvent), trustedKeys), false);
});

test("rejects missing, extra, unsafe and wrong-version event fields", async () => {
  const { envelope } = await signedFixture();
  await assert.rejects(hashReplayEventV2({ ...envelope.event_core, schema_version: 1 }), /schema_version/i);
  await assert.rejects(hashReplayEventV2({ ...envelope.event_core, extra: true }), /field set/i);
  await assert.rejects(hashReplayEventV2({ ...envelope.event_core, sequence: Number.MAX_SAFE_INTEGER + 1 }), /sequence/i);
  const missing = { ...envelope.event_core };
  delete missing.policy_epoch;
  await assert.rejects(hashReplayEventV2(missing), /field set/i);
});

test("rejects event clock quality above the signed policy bound", async () => {
  const { envelope, trustedKeys } = await signedFixture();
  const overLimit = structuredClone(envelope);
  overLimit.event_core.clock_quality_ms = 6;
  assert.equal(await verifyReplayV2Envelope(overLimit, trustedKeys), false);
});
test("rejects malformed Unicode in object member names", () => {
  const malformedName = String.fromCharCode(0xd800);
  assert.throws(() => canonicalizeReplayV2({ [malformedName]: 1 }), /Unicode/i);
});

test("strict parser rejects oversized and excessively nested JSON", () => {
  assert.throws(() => parseReplayV2Json('"' + "x".repeat(65536) + '"'), /64 KiB/i);
  assert.doesNotThrow(() => parseReplayV2Json("[".repeat(16) + "0" + "]".repeat(16)));
  assert.throws(() => parseReplayV2Json("[".repeat(17) + "0" + "]".repeat(17)), /nesting|Invalid JSON/i);
});
test("canonicalization rejects arrays with non-standard prototypes", () => {
  const values = [];
  Object.setPrototypeOf(values, { toJSON() { return "attacker-controlled"; } });
  assert.throws(() => canonicalizeReplayV2(values), /ordinary arrays/i);
});

test("matches the published cross-runtime v2 golden vector byte-for-byte", async () => {
  const vector = JSON.parse(readFileSync(new URL("./fixtures/replay-registry-v2-golden-001.json", import.meta.url), "utf8"));
  assert.equal(canonicalizeReplayV2(vector.request_core), vector.request_canonical_utf8);
  assert.equal(await hashReplayRequestV2(vector.request_core), vector.request_hash);
  assert.equal(canonicalizeReplayV2(vector.authorization_core), vector.authorization_canonical_utf8);
  assert.equal(await hashReplayAuthorizationV2(vector.authorization_core), vector.authorization_hash);
  assert.equal(canonicalizeReplayV2(vector.event_core), vector.event_canonical_utf8);
  assert.equal(await hashReplayEventV2(vector.event_core), vector.event_hash);
  const envelope = {
    event_core: vector.event_core,
    event_hash: vector.event_hash,
    witness_signature: vector.witness_signature,
    policy_authorization: {
      authorization_core: vector.authorization_core,
      authorization_hash: vector.authorization_hash,
      policy_signature: vector.policy_signature
    }
  };
  const trustedKeys = {
    witness: {
      signer_id: vector.event_core.signer_id,
      key_id: vector.event_core.key_id,
      key_epoch: vector.event_core.key_epoch,
      public_key: vector.witness_public_key
    },
    policy: {
      policy_key_id: vector.authorization_core.policy_key_id,
      policy_epoch: vector.authorization_core.policy_epoch,
      public_key: vector.policy_public_key
    }
  };
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(envelope), trustedKeys), true);
});

test("event signer_id and key_id accept valid non-ASCII Unicode within the wire contract", async () => {
  const { envelope } = await signedFixture();
  const event = { ...envelope.event_core, signer_id: "witness-ß", key_id: "key-ß" };
  assert.match(await hashReplayEventV2(event), /^[0-9a-f]{64}$/);
});

test("verification normalizes decomposed Unicode fields before hashing and binding", async () => {
  const { envelope, trustedKeys } = await signedFixture({
    requestNamespace: "tenant-é",
    authorizationNamespace: "tenant-e\u0301",
    eventNamespace: "tenant-é",
    workflowIdentity: "repo:org/cafe\u0301:ref:refs/heads/main",
    signerId: "witness-é",
    trustedSignerId: "witness-e\u0301",
    keyId: "key-é",
    trustedKeyId: "key-e\u0301"
  });
  assert.equal(await verifyReplayV2Envelope(JSON.stringify(envelope), trustedKeys), true);
});

test("strict JSON parser rejects floating-point and unsafe integer tokens", () => {
  for (const raw of [
    '{"value":1.5}',
    '{"value":1.0}',
    '{"value":1e0}',
    '{"value":9007199254740992}',
    '{"value":-9007199254740992}'
  ]) {
    assert.throws(() => parseReplayV2Json(raw), /floating-point|safe integer/i, raw);
  }
});
test("JCS_NFC rejects floating-point and unsafe integer values", () => {
  for (const value of [1.5, 9007199254740992, -9007199254740992]) {
    assert.throws(() => canonicalizeReplayV2({ value }), /floating-point|safe integer/i, String(value));
  }
});
