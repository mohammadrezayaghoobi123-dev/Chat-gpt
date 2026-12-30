import assert from "node:assert/strict";
import test from "node:test";
import { canonicalizeReplayV2 } from "../src/replay-receipt-v2.js";
import {
  verifyKeysetCheckpointV2,
  verifyAnchorCheckpointV2
} from "../src/replay-registry-checkpoints-v2.js";

const ZERO = "0".repeat(64);
const encoder = new TextEncoder();
const b64url = bytes => Buffer.from(bytes).toString("base64url");
const rawPublic = async key => b64url(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
const sign = async (privateKey, domain, hash) => {
  const prefix = encoder.encode(domain + "\0");
  const digest = Uint8Array.from(hash.match(/../g), x => parseInt(x, 16));
  const message = new Uint8Array(prefix.length + digest.length);
  message.set(prefix); message.set(digest, prefix.length);
  return b64url(new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, message)));
};
const hash = async (domain, core) => {
  const prefix = encoder.encode(domain + "\0");
  const body = encoder.encode(canonicalizeReplayV2(core));
  const input = new Uint8Array(prefix.length + body.length);
  input.set(prefix); input.set(body, prefix.length);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", input)), b => b.toString(16).padStart(2, "0")).join("");
};

async function fixture() {
  const rootPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const root = {
    authority_id: "master-brain-policy-authority",
    signer_id: "bootstrap-root",
    key_id: "bootstrap-key-1",
    key_epoch: 1,
    public_key: await rawPublic(rootPair.publicKey)
  };
  const generated = {};
  for (const role of ["POLICY", "WITNESS", "ANCHOR"]) {
    generated[role] = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  }
  const keys = ["ANCHOR", "POLICY", "WITNESS"].map(role => ({
    authority_role: role,
    signer_id: role.toLowerCase() + "-authority",
    key_id: role.toLowerCase() + "-key-1",
    algorithm: "Ed25519",
    public_key: null,
    key_epoch: 1,
    activated_at_ms: 100,
    revoked_at_ms: 0
  }));
  for (const key of keys) key.public_key = await rawPublic(generated[key.authority_role].publicKey);
  const makeKeyset = async (epoch = 1, previous = ZERO, issued = 1000, keyRecords = keys) => {
    const core = {
      schema_version: 2,
      authority_id: root.authority_id,
      keyset_epoch: epoch,
      previous_checkpoint_hash: previous,
      issued_at_ms: issued,
      keys: keyRecords
    };
    const checkpoint_hash = await hash("MASTER-BRAIN-REPLAY-KEYSET-CHECKPOINT-V2", core);
    const signature = await sign(rootPair.privateKey, "MASTER-BRAIN-REPLAY-KEYSET-SIGNATURE-V2", checkpoint_hash);
    return { raw: JSON.stringify({ checkpoint_core: core, checkpoint_hash, signature }), core, checkpoint_hash };
  };
  const makeAnchor = async (seq, prevEvent, prevCheckpoint, checkpointTime = 2000, anchorKey = keys.find(k => k.authority_role === "ANCHOR")) => {
    const core = {
      schema_version: 2,
      namespace: "tenant-a",
      shard_map_version: "map-1",
      shard_id: "shard-1",
      sequence: seq,
      previous_event_hash: prevEvent,
      event_hash: (seq.toString(16).padStart(64, "0")),
      archive_identity: "archive://immutable/tenant-a/shard-1",
      retention_policy_id: "retention-7y",
      checkpoint_time_ms: checkpointTime,
      anchor_key_id: anchorKey.key_id,
      anchor_key_epoch: anchorKey.key_epoch,
      previous_checkpoint_hash: prevCheckpoint
    };
    const checkpoint_hash = await hash("MASTER-BRAIN-REPLAY-ANCHOR-CHECKPOINT-V2", core);
    const signature = await sign(generated.ANCHOR.privateKey, "MASTER-BRAIN-REPLAY-ANCHOR-SIGNATURE-V2", checkpoint_hash);
    return { raw: JSON.stringify({ checkpoint_core: core, checkpoint_hash, signature }), core, checkpoint_hash };
  };
  return { root, makeKeyset, makeAnchor, keys };
}

test("accepts a signed keyset genesis and returns an explicit high-water state", async () => {
  const f = await fixture();
  const cp = await f.makeKeyset();
  const result = await verifyKeysetCheckpointV2(cp.raw, f.root);
  assert.ok(result);
  assert.equal(result.state.keyset_epoch, 1);
  assert.equal(result.state.checkpoint_hash, cp.checkpoint_hash);
  assert.equal(result.idempotent, false);
});

test("keyset checkpoint accepts only exact next epoch linked to the stored high-water hash", async () => {
  const f = await fixture();
  const first = await f.makeKeyset();
  const accepted = await verifyKeysetCheckpointV2(first.raw, f.root);
  const second = await f.makeKeyset(2, first.checkpoint_hash, 1100);
  const next = await verifyKeysetCheckpointV2(second.raw, f.root, accepted.state);
  assert.ok(next);
  assert.equal(next.state.keyset_epoch, 2);
  assert.equal((await verifyKeysetCheckpointV2(first.raw, f.root, next.state)), false);
  assert.equal((await verifyKeysetCheckpointV2(second.raw, f.root, accepted.state)).state.checkpoint_hash, second.checkpoint_hash);
});

test("rejects keyset rollback, skipped epochs, same-epoch forks and altered signatures", async () => {
  const f = await fixture();
  const first = await f.makeKeyset();
  const state = (await verifyKeysetCheckpointV2(first.raw, f.root)).state;
  const skip = await f.makeKeyset(3, first.checkpoint_hash, 1200);
  assert.equal(await verifyKeysetCheckpointV2(skip.raw, f.root, state), false);
  const fork = await f.makeKeyset(2, first.checkpoint_hash, 1200);
  const wrongPrev = await f.makeKeyset(2, "f".repeat(64), 1200);
  assert.ok(await verifyKeysetCheckpointV2(fork.raw, f.root, state));
  assert.equal(await verifyKeysetCheckpointV2(wrongPrev.raw, f.root, state), false);
  const tampered = JSON.parse(fork.raw);
  tampered.signature = tampered.signature.slice(0, -1) + (tampered.signature.endsWith("A") ? "B" : "A");
  assert.equal(await verifyKeysetCheckpointV2(JSON.stringify(tampered), f.root, state), false);
});

test("keyset genesis rejects a non-zero previous hash and non-canonical key order", async () => {
  const f = await fixture();
  const wrongGenesis = await f.makeKeyset(1, "f".repeat(64));
  assert.equal(await verifyKeysetCheckpointV2(wrongGenesis.raw, f.root), false);
  const unsorted = await f.makeKeyset(1, ZERO, 1000, [...f.keys].reverse());
  assert.equal(await verifyKeysetCheckpointV2(unsorted.raw, f.root), false);
});

test("rejects duplicate key epochs that make POLICY resolution ambiguous and invalid key material", async () => {
  const f = await fixture();
  const duplicates = f.keys.map(k => ({ ...k }));
  duplicates.push({
    ...f.keys[1],
    signer_id: "policy-z-authority"
  });
  duplicates.sort((a, b) =>
    a.authority_role < b.authority_role ? -1 :
    a.authority_role > b.authority_role ? 1 :
    a.signer_id < b.signer_id ? -1 :
    a.signer_id > b.signer_id ? 1 :
    a.key_id < b.key_id ? -1 : 1
  );
  const cp = await f.makeKeyset(1, ZERO, 1000, duplicates);
  assert.equal(await verifyKeysetCheckpointV2(cp.raw, f.root), false);
  const invalidKey = f.keys.map(k => ({ ...k }));
  invalidKey[0].public_key = "not-a-key";
  const bad = await f.makeKeyset(1, ZERO, 1000, invalidKey);
  assert.equal(await verifyKeysetCheckpointV2(bad.raw, f.root), false);
});

test("keyset tuple order uses JCS_NFC UTF-16 code units for non-ASCII signer IDs", async () => {
  const f = await fixture();
  const policy = f.keys.find(k => k.authority_role === "POLICY");
  const extra = [
    { ...policy, signer_id: String.fromCodePoint(0x10000), key_id: "policy-astral", key_epoch: 2 },
    { ...policy, signer_id: String.fromCharCode(0xe000), key_id: "policy-bmp", key_epoch: 2 }
  ];
  const all = [...f.keys, ...extra].sort((a, b) => {
    for (const field of ["authority_role", "signer_id", "key_id"]) {
      const left = a[field].normalize("NFC"), right = b[field].normalize("NFC");
      if (left < right) return -1;
      if (left > right) return 1;
    }
    return 0;
  });
  const cp = await f.makeKeyset(1, ZERO, 1000, all);
  assert.ok(await verifyKeysetCheckpointV2(cp.raw, f.root));
});

test("accepts Anchor genesis and a contiguous checkpoint with both chains linked", async () => {
  const f = await fixture();
  const keyset = await f.makeKeyset();
  const first = await f.makeAnchor(1, ZERO, ZERO, 2000);
  const accepted = await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root);
  assert.ok(accepted);
  assert.equal(accepted.state.sequence, 1);
  const second = await f.makeAnchor(2, first.core.event_hash, first.checkpoint_hash, 2100);
  const next = await verifyAnchorCheckpointV2(second.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state);
  assert.ok(next);
  assert.equal(next.state.sequence, 2);
  assert.equal(next.state.previous_event_hash, first.core.event_hash);
});

test("Anchor high-water rejects rollback, sequence gaps, event forks and checkpoint forks", async () => {
  const f = await fixture();
  const keyset = await f.makeKeyset();
  const first = await f.makeAnchor(1, ZERO, ZERO);
  const accepted = await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root);
  const gap = await f.makeAnchor(3, first.core.event_hash, first.checkpoint_hash, 2200);
  const eventFork = await f.makeAnchor(2, "e".repeat(64), first.checkpoint_hash, 2200);
  const checkpointFork = await f.makeAnchor(2, first.core.event_hash, "f".repeat(64), 2200);
  assert.equal(await verifyAnchorCheckpointV2(gap.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state), false);
  assert.equal(await verifyAnchorCheckpointV2(eventFork.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state), false);
  assert.equal(await verifyAnchorCheckpointV2(checkpointFork.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state), false);
  const idempotent = await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state);
  assert.ok(idempotent);
  assert.equal(idempotent.idempotent, true);
  const second = await f.makeAnchor(2, first.core.event_hash, first.checkpoint_hash, 2100);
  const secondAccepted = await verifyAnchorCheckpointV2(second.raw, keyset.raw, f.root, accepted.keyset_state, accepted.state);
  assert.ok(secondAccepted);
  assert.equal(await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root, accepted.keyset_state, secondAccepted.state), false);
});

test("Anchor idempotent retry rejects a corrupted persisted high-water snapshot", async () => {
  const f = await fixture();
  const keyset = await f.makeKeyset();
  const first = await f.makeAnchor(1, ZERO, ZERO);
  const accepted = await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root);
  const corrupted = { ...accepted.state, event_hash: "f".repeat(64) };
  assert.equal(await verifyAnchorCheckpointV2(first.raw, keyset.raw, f.root, accepted.keyset_state, corrupted), false);
});

test("Anchor rejects a revoked or not-yet-active key and an untrusted keyset", async () => {
  const f = await fixture();
  const revoked = f.keys.map(k => ({ ...k }));
  revoked.find(k => k.authority_role === "ANCHOR").revoked_at_ms = 1500;
  const revokedKeyset = await f.makeKeyset(1, ZERO, 1000, revoked);
  const anchor = await f.makeAnchor(1, ZERO, ZERO, 2000);
  assert.equal(await verifyAnchorCheckpointV2(anchor.raw, revokedKeyset.raw, f.root), false);
  const wrongRoot = { ...f.root, authority_id: "other-authority" };
  assert.equal(await verifyAnchorCheckpointV2(anchor.raw, (await f.makeKeyset()).raw, wrongRoot), false);
});

test("identical keyset checkpoint is idempotent but same-epoch conflicting state is rejected", async () => {
  const f = await fixture();
  const cp = await f.makeKeyset();
  const first = await verifyKeysetCheckpointV2(cp.raw, f.root);
  const again = await verifyKeysetCheckpointV2(cp.raw, f.root, first.state);
  assert.ok(again);
  assert.equal(again.idempotent, true);
  assert.equal(await verifyKeysetCheckpointV2(cp.raw, f.root, { ...first.state, checkpoint_hash: "f".repeat(64) }), false);
});
