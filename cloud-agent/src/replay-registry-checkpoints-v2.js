import {
  canonicalizeReplayV2,
  parseReplayV2Json,
  parseAndValidateReplayV2Envelope,
  verifyReplayV2Envelope
} from "./replay-receipt-v2.js";

const encoder = new TextEncoder();
const ZERO = "0".repeat(64);
const HEX = /^[0-9a-f]{64}$/;
const KEYSET_CORE = ["schema_version", "authority_id", "keyset_epoch", "previous_checkpoint_hash", "issued_at_ms", "keys"];
const CHECKPOINT_ENVELOPE = ["checkpoint_core", "checkpoint_hash", "signature"];
const KEY_RECORD = ["authority_role", "signer_id", "key_id", "algorithm", "public_key", "key_epoch", "activated_at_ms", "revoked_at_ms"];
const ROOT = ["authority_id", "signer_id", "key_id", "key_epoch", "public_key"];
const KEYSET_STATE = ["authority_id", "bootstrap_root_key_id", "bootstrap_root_digest", "keyset_epoch", "checkpoint_hash", "issued_at_ms"];
const ANCHOR_CORE = ["schema_version", "namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "previous_event_hash", "event_hash", "archive_identity", "retention_policy_id", "checkpoint_time_ms", "anchor_key_id", "anchor_key_epoch", "previous_checkpoint_hash"];
const ANCHOR_STATE = ["namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "previous_event_hash", "event_hash", "checkpoint_hash", "checkpoint_time_ms"];
const ROLES = new Set(["POLICY", "WITNESS", "ANCHOR"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAP = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX = Number.MAX_SAFE_INTEGER;

function exact(value, fields, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(label + " must be an object");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new TypeError(label + " must be a plain object");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(k => typeof k !== "string" || !fields.includes(k))) throw new TypeError(label + " field set is invalid");
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !Object.hasOwn(d, "value") || !d.enumerable) throw new TypeError(label + " must contain data properties only");
  }
}
function positive(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(label + " must be a positive safe integer");
}
function nonnegative(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(label + " must be a non-negative safe integer");
}
function text(value, limit, label) {
  if (typeof value !== "string" || !value.length || encoder.encode(value).length > limit) throw new TypeError(label + " must be non-empty Unicode within its byte limit");
  canonicalizeReplayV2(value);
}
function hash(value, label) {
  if (typeof value !== "string" || !HEX.test(value)) throw new TypeError(label + " must be lowercase SHA-256 hex");
}
function identifier(value, label) {
  if (typeof value !== "string" || !ID.test(value)) throw new TypeError(label + " is invalid");
}
function shardMap(value) {
  if (typeof value !== "string" || !MAP.test(value)) throw new TypeError("shard_map_version is invalid");
}
function decode(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const raw = atob(padded);
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const canonical = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.length === length && canonical === value ? bytes : null;
  } catch { return null; }
}
function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function compareKey(a, b) {
  const left = [a.authority_role, a.signer_id, a.key_id].map(value => value.normalize("NFC"));
  const right = [b.authority_role, b.signer_id, b.key_id].map(value => value.normalize("NFC"));
  for (let i = 0; i < left.length; i++) {
    const order = compareText(left[i], right[i]);
    if (order !== 0) return order;
  }
  return 0;
}
async function digest(domain, core) {
  const prefix = encoder.encode(domain + "\0");
  const body = encoder.encode(canonicalizeReplayV2(core));
  const input = new Uint8Array(prefix.length + body.length);
  input.set(prefix); input.set(body, prefix.length);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
async function verifySignature(publicText, signatureText, domain, hashValue) {
  const publicBytes = decode(publicText, 32), signature = decode(signatureText, 64);
  if (!publicBytes || !signature) return false;
  const prefix = encoder.encode(domain + "\0");
  const message = new Uint8Array(prefix.length + 32);
  message.set(prefix); message.set(Uint8Array.from(hashValue.match(/../g), x => parseInt(x, 16)), prefix.length);
  const key = await crypto.subtle.importKey("raw", publicBytes, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
}
function stateObject(value, fields, label) {
  exact(value, fields, label);
}
function validAt(key, timestamp) {
  return timestamp >= key.activated_at_ms && (key.revoked_at_ms === 0 || timestamp < key.revoked_at_ms);
}
function validateKeysetCore(core) {
  exact(core, KEYSET_CORE, "keyset checkpoint core");
  if (core.schema_version !== 2) throw new TypeError("keyset schema_version must be 2");
  text(core.authority_id, 128, "authority_id");
  positive(core.keyset_epoch, "keyset_epoch");
  hash(core.previous_checkpoint_hash, "previous_checkpoint_hash");
  positive(core.issued_at_ms, "issued_at_ms");
  if (!Array.isArray(core.keys) || core.keys.length < 3) throw new TypeError("keyset must contain keys for all three authority roles");
  const seenIdentity = new Set(), seenEpoch = new Set(), roles = new Set();
  for (const key of core.keys) {
    exact(key, KEY_RECORD, "key record");
    if (!ROLES.has(key.authority_role)) throw new TypeError("key authority_role is invalid");
    text(key.signer_id, 128, "key signer_id");
    text(key.key_id, 128, "key key_id");
    if (key.algorithm !== "Ed25519" || !decode(key.public_key, 32)) throw new TypeError("key algorithm or public_key is invalid");
    positive(key.key_epoch, "key key_epoch");
    positive(key.activated_at_ms, "key activated_at_ms");
    nonnegative(key.revoked_at_ms, "key revoked_at_ms");
    if (key.revoked_at_ms !== 0 && key.revoked_at_ms <= key.activated_at_ms) throw new TypeError("key revocation must follow activation");
    const identity = [key.authority_role, key.signer_id.normalize("NFC"), key.key_id.normalize("NFC")].join("\0");
    // Role + key ID + epoch is globally unique within a role, so POLICY lookup
    // by the authorization's key ID/epoch cannot become signer-ambiguous.
    const epoch = [key.authority_role, key.key_id.normalize("NFC"), key.key_epoch].join("\0");
    if (seenIdentity.has(identity) || seenEpoch.has(epoch)) throw new TypeError("duplicate key identity or key epoch");
    seenIdentity.add(identity); seenEpoch.add(epoch); roles.add(key.authority_role);
  }
  if (roles.size !== 3) throw new TypeError("keyset must include POLICY, WITNESS, and ANCHOR roles");
  for (let i = 1; i < core.keys.length; i++) if (compareKey(core.keys[i - 1], core.keys[i]) >= 0) throw new TypeError("key records are not in canonical JCS_NFC order");
}
function validateRoot(root) {
  exact(root, ROOT, "bootstrap trust root");
  text(root.authority_id, 128, "root authority_id");
  text(root.signer_id, 128, "root signer_id");
  text(root.key_id, 128, "root key_id");
  positive(root.key_epoch, "root key_epoch");
  if (!decode(root.public_key, 32)) throw new TypeError("root public_key is invalid");
}
function validateKeysetState(state, bootstrapRoot, bootstrapRootDigest) {
  stateObject(state, KEYSET_STATE, "keyset high-water state");
  text(state.authority_id, 128, "state authority_id");
  text(state.bootstrap_root_key_id, 128, "state bootstrap_root_key_id");
  hash(state.bootstrap_root_digest, "state bootstrap_root_digest");
  positive(state.keyset_epoch, "keyset_epoch");
  hash(state.checkpoint_hash, "state checkpoint_hash");
  positive(state.issued_at_ms, "state issued_at_ms");
  if (state.authority_id.normalize("NFC") !== bootstrapRoot.authority_id.normalize("NFC") ||
      state.bootstrap_root_key_id.normalize("NFC") !== bootstrapRoot.key_id.normalize("NFC") ||
      state.bootstrap_root_digest !== bootstrapRootDigest) {
    throw new TypeError("bootstrap root continuity mismatch");
  }
}
function validateAnchorCore(core) {
  exact(core, ANCHOR_CORE, "Anchor checkpoint core");
  if (core.schema_version !== 2) throw new TypeError("Anchor schema_version must be 2");
  text(core.namespace, 128, "Anchor namespace");
  positive(core.authority_epoch, "Anchor authority_epoch");
  shardMap(core.shard_map_version);
  identifier(core.shard_id, "Anchor shard_id");
  positive(core.sequence, "Anchor sequence");
  hash(core.previous_event_hash, "previous_event_hash");
  hash(core.event_hash, "event_hash");
  text(core.archive_identity, 256, "archive_identity");
  text(core.retention_policy_id, 256, "retention_policy_id");
  positive(core.checkpoint_time_ms, "checkpoint_time_ms");
  text(core.anchor_key_id, 128, "anchor_key_id");
  positive(core.anchor_key_epoch, "anchor_key_epoch");
  hash(core.previous_checkpoint_hash, "previous_checkpoint_hash");
}
function resolveKey(core, role, keyId, keyEpoch, signerId, at) {
  const matches = core.keys.filter(k =>
    k.authority_role === role &&
    k.key_id.normalize("NFC") === keyId.normalize("NFC") &&
    k.key_epoch === keyEpoch &&
    (signerId === undefined || k.signer_id.normalize("NFC") === signerId.normalize("NFC"))
  );
  if (matches.length !== 1 || !validAt(matches[0], at)) return null;
  return matches[0];
}
function sameLocator(a, b) {
  // Authority epoch fences writers but does not reset the archive stream sequence.
  return a.namespace.normalize("NFC") === b.namespace.normalize("NFC") &&
    a.shard_map_version === b.shard_map_version && a.shard_id === b.shard_id;
}

export async function verifyKeysetCheckpointV2(rawEnvelope, bootstrapRoot, previousState = null) {
  try {
    if (typeof rawEnvelope !== "string") return false;
    const envelope = parseReplayV2Json(rawEnvelope);
    exact(envelope, CHECKPOINT_ENVELOPE, "keyset checkpoint envelope");
    validateRoot(bootstrapRoot);
    const bootstrapRootDigest = await digest("MASTER-BRAIN-REPLAY-KEYSET-BOOTSTRAP-ROOT-V2", {
      authority_id: bootstrapRoot.authority_id.normalize("NFC"),
      signer_id: bootstrapRoot.signer_id.normalize("NFC"),
      key_id: bootstrapRoot.key_id.normalize("NFC"),
      key_epoch: bootstrapRoot.key_epoch,
      public_key: bootstrapRoot.public_key
    });
    const core = envelope.checkpoint_core;
    validateKeysetCore(core);
    if (core.authority_id.normalize("NFC") !== bootstrapRoot.authority_id.normalize("NFC")) return false;
    hash(envelope.checkpoint_hash, "keyset checkpoint hash");
    if (await digest("MASTER-BRAIN-REPLAY-KEYSET-CHECKPOINT-V2", core) !== envelope.checkpoint_hash) return false;
    if (!await verifySignature(bootstrapRoot.public_key, envelope.signature, "MASTER-BRAIN-REPLAY-KEYSET-SIGNATURE-V2", envelope.checkpoint_hash)) return false;
    if (previousState === null) {
      if (core.keyset_epoch !== 1 || core.previous_checkpoint_hash !== ZERO) return false;
    } else {
      validateKeysetState(previousState, bootstrapRoot, bootstrapRootDigest);
      if (previousState.authority_id.normalize("NFC") !== core.authority_id.normalize("NFC")) return false;
      if (core.keyset_epoch === previousState.keyset_epoch && envelope.checkpoint_hash === previousState.checkpoint_hash) {
        if (core.issued_at_ms !== previousState.issued_at_ms) return false;
        return { checkpoint_hash: envelope.checkpoint_hash, core, state: previousState, idempotent: true };
      }
      if (core.keyset_epoch !== previousState.keyset_epoch + 1 ||
          core.previous_checkpoint_hash !== previousState.checkpoint_hash ||
          core.issued_at_ms < previousState.issued_at_ms) return false;
    }
    const state = {
      authority_id: core.authority_id.normalize("NFC"),
      bootstrap_root_key_id: bootstrapRoot.key_id.normalize("NFC"),
      bootstrap_root_digest: bootstrapRootDigest,
      keyset_epoch: core.keyset_epoch,
      checkpoint_hash: envelope.checkpoint_hash,
      issued_at_ms: core.issued_at_ms
    };
    return { checkpoint_hash: envelope.checkpoint_hash, core, state, idempotent: false };
  } catch { return false; }
}

export async function verifyReplayV2EnvelopeWithKeyset(rawEnvelope, rawKeyset, bootstrapRoot, previousKeysetState = null) {
  try {
    const verifiedKeyset = await verifyKeysetCheckpointV2(rawKeyset, bootstrapRoot, previousKeysetState);
    if (!verifiedKeyset) return false;
    const envelope = parseAndValidateReplayV2Envelope(rawEnvelope);
    const event = envelope.event_core, authorization = envelope.policy_authorization.authorization_core;
    const policyKey = resolveKey(verifiedKeyset.core, "POLICY", authorization.policy_key_id, authorization.policy_epoch, undefined, event.created_at_ms);
    const witnessKey = resolveKey(verifiedKeyset.core, "WITNESS", event.key_id, event.key_epoch, event.signer_id, event.created_at_ms);
    if (!policyKey || !witnessKey) return false;
    const trustedKeys = {
      witness: { signer_id: witnessKey.signer_id, key_id: witnessKey.key_id, key_epoch: witnessKey.key_epoch, public_key: witnessKey.public_key },
      policy: { policy_key_id: policyKey.key_id, policy_epoch: policyKey.key_epoch, public_key: policyKey.public_key }
    };
    if (!await verifyReplayV2Envelope(rawEnvelope, trustedKeys)) return false;
    return { verified: true, event_hash: envelope.event_hash, keyset_state: verifiedKeyset.state };
  } catch { return false; }
}

export async function verifyAnchorCheckpointV2(rawAnchor, rawKeyset, bootstrapRoot, previousKeysetState = null, previousAnchorState = null) {
  try {
    if (typeof rawAnchor !== "string") return false;
    const keyset = await verifyKeysetCheckpointV2(rawKeyset, bootstrapRoot, previousKeysetState);
    if (!keyset) return false;
    const envelope = parseReplayV2Json(rawAnchor);
    exact(envelope, CHECKPOINT_ENVELOPE, "Anchor checkpoint envelope");
    const core = envelope.checkpoint_core;
    validateAnchorCore(core);
    hash(envelope.checkpoint_hash, "Anchor checkpoint hash");
    if (await digest("MASTER-BRAIN-REPLAY-ANCHOR-CHECKPOINT-V2", core) !== envelope.checkpoint_hash) return false;
    const anchorKey = resolveKey(keyset.core, "ANCHOR", core.anchor_key_id, core.anchor_key_epoch, undefined, core.checkpoint_time_ms);
    if (!anchorKey) return false;
    if (!await verifySignature(anchorKey.public_key, envelope.signature, "MASTER-BRAIN-REPLAY-ANCHOR-SIGNATURE-V2", envelope.checkpoint_hash)) return false;
    if (previousAnchorState === null) {
      if (core.sequence !== 1 || core.previous_event_hash !== ZERO || core.previous_checkpoint_hash !== ZERO) return false;
    } else {
      stateObject(previousAnchorState, ANCHOR_STATE, "Anchor high-water state");
      text(previousAnchorState.namespace, 128, "state namespace");
      positive(previousAnchorState.authority_epoch, "state authority_epoch");
      shardMap(previousAnchorState.shard_map_version);
      identifier(previousAnchorState.shard_id, "state shard_id");
      positive(previousAnchorState.sequence, "state sequence");
      hash(previousAnchorState.previous_event_hash, "state previous_event_hash");
      hash(previousAnchorState.event_hash, "state event_hash");
      hash(previousAnchorState.checkpoint_hash, "state checkpoint_hash");
      positive(previousAnchorState.checkpoint_time_ms, "state checkpoint_time_ms");
      if (!sameLocator(core, previousAnchorState) || core.authority_epoch < previousAnchorState.authority_epoch) return false;
      if (core.sequence === previousAnchorState.sequence && envelope.checkpoint_hash === previousAnchorState.checkpoint_hash) {
        if (previousAnchorState.previous_event_hash !== core.previous_event_hash ||
            previousAnchorState.event_hash !== core.event_hash ||
            previousAnchorState.checkpoint_time_ms !== core.checkpoint_time_ms) return false;
        return { verified: true, checkpoint_hash: envelope.checkpoint_hash, state: previousAnchorState, keyset_state: keyset.state, idempotent: true };
      }
      if (core.sequence !== previousAnchorState.sequence + 1 ||
          core.previous_event_hash !== previousAnchorState.event_hash ||
          core.previous_checkpoint_hash !== previousAnchorState.checkpoint_hash ||
          core.checkpoint_time_ms < previousAnchorState.checkpoint_time_ms) return false;
    }
    const state = {
      namespace: core.namespace.normalize("NFC"),
      authority_epoch: core.authority_epoch,
      shard_map_version: core.shard_map_version,
      shard_id: core.shard_id,
      sequence: core.sequence,
      previous_event_hash: core.previous_event_hash,
      event_hash: core.event_hash,
      checkpoint_hash: envelope.checkpoint_hash,
      checkpoint_time_ms: core.checkpoint_time_ms
    };
    return { verified: true, checkpoint_hash: envelope.checkpoint_hash, state, keyset_state: keyset.state, idempotent: false };
  } catch { return false; }
}

export async function verifyAnchoredReplayV2Envelope(
  rawEventEnvelope,
  rawAnchorCheckpoint,
  rawKeysetCheckpoint,
  bootstrapRoot,
  previousKeysetState = null,
  previousAnchorState = null
) {
  try {
    const eventVerification = await verifyReplayV2EnvelopeWithKeyset(
      rawEventEnvelope, rawKeysetCheckpoint, bootstrapRoot, previousKeysetState
    );
    if (!eventVerification) return false;
    const eventEnvelope = parseAndValidateReplayV2Envelope(rawEventEnvelope);
    const anchorEnvelope = parseReplayV2Json(rawAnchorCheckpoint);
    exact(anchorEnvelope, CHECKPOINT_ENVELOPE, "Anchor checkpoint envelope");
    const event = eventEnvelope.event_core;
    const anchor = anchorEnvelope.checkpoint_core;
    if (anchor.namespace.normalize("NFC") !== event.namespace.normalize("NFC") ||
        anchor.authority_epoch !== event.authority_epoch ||
        anchor.shard_map_version !== event.shard_map_version ||
        anchor.shard_id !== event.shard_id ||
        anchor.sequence !== event.sequence ||
        anchor.previous_event_hash !== event.previous_event_hash ||
        anchor.event_hash !== eventEnvelope.event_hash) return false;
    const anchorVerification = await verifyAnchorCheckpointV2(
      rawAnchorCheckpoint, rawKeysetCheckpoint, bootstrapRoot, previousKeysetState, previousAnchorState
    );
    if (!anchorVerification || anchorVerification.keyset_state.checkpoint_hash !== eventVerification.keyset_state.checkpoint_hash) return false;
    return {
      verified: true,
      event_hash: eventEnvelope.event_hash,
      keyset_state: anchorVerification.keyset_state,
      anchor_state: anchorVerification.state,
      idempotent: anchorVerification.idempotent
    };
  } catch { return false; }
}
