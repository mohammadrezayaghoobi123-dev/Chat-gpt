import { canonicalizeReplayV2, parseReplayV2Json } from "./replay-receipt-v2.js";

const enc = new TextEncoder();
const ZERO = "0".repeat(64);
const HASH = /^[0-9a-f]{64}$/;
const ROLES = new Set(["THIRD_DOMAIN", "ROUTING"]);
const ENVELOPE = ["keyset_core", "keyset_hash", "signature"];
const CORE = ["schema_version", "authority_id", "authority_role", "bootstrap_key_id", "keyset_epoch", "previous_checkpoint_hash", "issued_at_ms", "keys"];
const KEY = ["signer_id", "key_id", "algorithm", "public_key", "key_epoch", "activated_at_ms", "revoked_at_ms"];
const ROOT = ["authority_id", "authority_role", "bootstrap_key_id", "public_key"];
const STATE = ["authority_id", "authority_role", "bootstrap_key_id", "bootstrap_root_digest", "keyset_epoch", "keyset_hash", "issued_at_ms", "key_epoch_high_water"];
const HIGH = KEY;

function exact(value, fields, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(label + " must be an object");
  const proto = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value);
  if ((proto !== Object.prototype && proto !== null) || keys.length !== fields.length ||
      keys.some(key => typeof key !== "string" || !fields.includes(key))) throw new TypeError(label + " field set is invalid");
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) throw new TypeError(label + " must use data properties");
  }
}
function text(value, label) {
  if (typeof value !== "string" || !value.length || enc.encode(value).length > 128) throw new TypeError(label + " is invalid");
  canonicalizeReplayV2(value);
}
function integer(value, minimum, label) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError(label + " is invalid");
}
function hash(value, label) {
  if (typeof value !== "string" || !HASH.test(value)) throw new TypeError(label + " is invalid");
}
function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function decodeBase64Url(value, size) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    return bytes.length === size && encodeBase64Url(bytes) === value ? bytes : null;
  } catch { return null; }
}
function compareBytes(a, b) {
  const left = enc.encode(a.normalize("NFC")), right = enc.encode(b.normalize("NFC"));
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}
function comparePair(a, b) {
  return compareBytes(a.signer_id, b.signer_id) || compareBytes(a.key_id, b.key_id);
}
function compareHistory(a, b) {
  return comparePair(a, b) || a.key_epoch - b.key_epoch;
}
function validateRoot(root) {
  exact(root, ROOT, "bootstrap root");
  text(root.authority_id, "root authority_id");
  text(root.bootstrap_key_id, "root bootstrap_key_id");
  if (!ROLES.has(root.authority_role) || !decodeBase64Url(root.public_key, 32)) throw new TypeError("bootstrap root is invalid");
}
function validateKey(key) {
  exact(key, KEY, "transition authority key");
  text(key.signer_id, "signer_id");
  text(key.key_id, "key_id");
  if (key.algorithm !== "Ed25519" || !decodeBase64Url(key.public_key, 32)) throw new TypeError("key algorithm or public key is invalid");
  integer(key.key_epoch, 1, "key_epoch");
  integer(key.activated_at_ms, 0, "activated_at_ms");
  integer(key.revoked_at_ms, 0, "revoked_at_ms");
  if (key.revoked_at_ms !== 0 && key.revoked_at_ms <= key.activated_at_ms) throw new TypeError("key validity interval is invalid");
}
function validateKeyHistory(history, bootstrapPublicKey) {
  if (!Array.isArray(history) || history.length === 0) throw new TypeError("key epoch history is invalid");
  const publicKeys = new Set();
  let previous = null;
  for (const key of history) {
    validateKey(key);
    if (key.public_key === bootstrapPublicKey || publicKeys.has(key.public_key)) {
      throw new TypeError("bootstrap or duplicate public key material is forbidden");
    }
    publicKeys.add(key.public_key);
    if (previous) {
      const pairOrder = comparePair(previous, key);
      if (pairOrder > 0 || (pairOrder === 0 && key.key_epoch !== previous.key_epoch + 1) ||
          (pairOrder < 0 && key.key_epoch !== 1)) {
        throw new TypeError("key epoch history ordering or continuity is invalid");
      }
    } else if (key.key_epoch !== 1) {
      throw new TypeError("key epoch history must begin at epoch one");
    }
    previous = key;
  }
}
function validateState(state, bootstrapRoot, bootstrapRootDigest) {
  exact(state, STATE, "keyset state");
  text(state.authority_id, "state authority_id");
  text(state.bootstrap_key_id, "state bootstrap_key_id");
  if (!ROLES.has(state.authority_role)) throw new TypeError("state role is invalid");
  hash(state.bootstrap_root_digest, "state bootstrap_root_digest");
  if (state.authority_id.normalize("NFC") !== bootstrapRoot.authority_id.normalize("NFC") ||
      state.authority_role !== bootstrapRoot.authority_role ||
      state.bootstrap_key_id.normalize("NFC") !== bootstrapRoot.bootstrap_key_id.normalize("NFC") ||
      state.bootstrap_root_digest !== bootstrapRootDigest) throw new TypeError("bootstrap root continuity mismatch");
  integer(state.keyset_epoch, 1, "state keyset_epoch");
  hash(state.keyset_hash, "state keyset_hash");
  integer(state.issued_at_ms, 1, "state issued_at_ms");
  validateKeyHistory(state.key_epoch_high_water, bootstrapRoot.public_key);
}
async function digest(domain, value) {
  const prefix = enc.encode(domain + "\0");
  const body = enc.encode(canonicalizeReplayV2(value));
  const input = new Uint8Array(prefix.length + body.length);
  input.set(prefix); input.set(body, prefix.length);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", input))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}
async function verifyRootSignature(root, signatureText, keysetHash) {
  const key = await crypto.subtle.importKey("raw", decodeBase64Url(root.public_key, 32), { name: "Ed25519" }, false, ["verify"]);
  const prefix = enc.encode("MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-SIGNATURE-V1\0");
  const digestBytes = Uint8Array.from(keysetHash.match(/../g), pair => parseInt(pair, 16));
  const message = new Uint8Array(prefix.length + digestBytes.length);
  message.set(prefix); message.set(digestBytes, prefix.length);
  return crypto.subtle.verify({ name: "Ed25519" }, key, decodeBase64Url(signatureText, 64), message);
}
function pairId(key) {
  return JSON.stringify([key.signer_id.normalize("NFC"), key.key_id.normalize("NFC")]);
}
function versionId(key) {
  return JSON.stringify([key.signer_id.normalize("NFC"), key.key_id.normalize("NFC"), key.key_epoch]);
}
function mergeHistory(previousHistory, currentKeys, issuedAtMs) {
  const history = previousHistory.map(key => ({ ...key }));
  const versionsByPair = new Map();
  const indexByVersion = new Map();
  for (let index = 0; index < history.length; index++) {
    const item = history[index], id = pairId(item);
    if (!versionsByPair.has(id)) versionsByPair.set(id, []);
    versionsByPair.get(id).push(item);
    indexByVersion.set(versionId(item), index);
  }
  const currentPairs = new Set(currentKeys.map(pairId));
  for (const [id, versions] of versionsByPair) {
    const latest = versions.at(-1);
    if (!currentPairs.has(id) && (latest.revoked_at_ms === 0 || latest.revoked_at_ms > issuedAtMs)) {
      throw new TypeError("key cannot disappear before its explicit revocation is effective");
    }
  }
  for (const key of currentKeys) {
    const id = pairId(key), versions = versionsByPair.get(id);
    const latest = versions?.at(-1);
    if (!latest) {
      const copy = { ...key };
      history.push(copy);
      versionsByPair.set(id, [copy]);
      indexByVersion.set(versionId(copy), history.length - 1);
      continue;
    }
    if (key.key_epoch < latest.key_epoch) throw new TypeError("key epoch rollback");
    if (key.key_epoch === latest.key_epoch) {
      if (key.public_key !== latest.public_key || key.activated_at_ms !== latest.activated_at_ms ||
          (latest.revoked_at_ms !== 0 && key.revoked_at_ms !== latest.revoked_at_ms)) {
        throw new TypeError("key material changed without a new epoch or revocation is reversed");
      }
      if (key.revoked_at_ms !== latest.revoked_at_ms) {
        const index = indexByVersion.get(versionId(key));
        history[index] = { ...key };
        versions[versions.length - 1] = history[index];
      }
      continue;
    }
    if (latest.revoked_at_ms === 0 || key.activated_at_ms < latest.revoked_at_ms ||
        versions.some(item => item.public_key === key.public_key)) {
      throw new TypeError("new key epoch requires prior revocation, later activation and fresh key material");
    }
    const copy = { ...key };
    history.push(copy);
    versions.push(copy);
    indexByVersion.set(versionId(copy), history.length - 1);
  }
  return history.sort(compareHistory);
}
export function validateTransitionAuthorityTrustRoots(roots) {
  try {
    if (!Array.isArray(roots) || roots.length !== 2) return false;
    const authorities = new Set(), publicKeys = new Set(), bootstrapIds = new Set(), roles = new Set();
    for (const root of roots) {
      validateRoot(root);
      const authorityId = root.authority_id.normalize("NFC");
      const bootstrapId = root.bootstrap_key_id.normalize("NFC");
      if (authorities.has(authorityId) || publicKeys.has(root.public_key) ||
          bootstrapIds.has(bootstrapId) || roles.has(root.authority_role)) return false;
      authorities.add(authorityId); publicKeys.add(root.public_key);
      bootstrapIds.add(bootstrapId); roles.add(root.authority_role);
    }
    return roles.has("THIRD_DOMAIN") && roles.has("ROUTING");
  } catch { return false; }
}

/**
 * Pure verifier only. The caller must persist the returned state using durable
 * compare-and-swap against the authoritative previous checkpoint. This function
 * alone does not provide anti-rollback, atomic persistence, or admin independence.
 */
export async function verifyTransitionAuthorityKeysetV1(rawEnvelope, bootstrapRoot, previousState = null) {
  try {
    if (typeof rawEnvelope !== "string") return false;
    validateRoot(bootstrapRoot);
    const bootstrapRootDigest = await digest("MASTER-BRAIN-TRANSITION-AUTHORITY-BOOTSTRAP-ROOT-V1", {
      authority_id: bootstrapRoot.authority_id.normalize("NFC"),
      authority_role: bootstrapRoot.authority_role,
      bootstrap_key_id: bootstrapRoot.bootstrap_key_id.normalize("NFC"),
      public_key: bootstrapRoot.public_key
    });
    const envelope = parseReplayV2Json(rawEnvelope);
    exact(envelope, ENVELOPE, "transition authority keyset envelope");
    const core = envelope.keyset_core;
    exact(core, CORE, "transition authority keyset core");
    if (core.schema_version !== 1) return false;
    text(core.authority_id, "authority_id");
    text(core.bootstrap_key_id, "bootstrap_key_id");
    if (!ROLES.has(core.authority_role) || core.authority_role !== bootstrapRoot.authority_role ||
        core.authority_id.normalize("NFC") !== bootstrapRoot.authority_id.normalize("NFC") ||
        core.bootstrap_key_id.normalize("NFC") !== bootstrapRoot.bootstrap_key_id.normalize("NFC")) return false;
    integer(core.keyset_epoch, 1, "keyset_epoch");
    hash(core.previous_checkpoint_hash, "previous_checkpoint_hash");
    integer(core.issued_at_ms, 1, "issued_at_ms");
    if (!Array.isArray(core.keys) || core.keys.length === 0) return false;
    const currentPublicKeys = new Set();
    for (let i = 0; i < core.keys.length; i++) {
      validateKey(core.keys[i]);
      if (core.keys[i].public_key === bootstrapRoot.public_key || currentPublicKeys.has(core.keys[i].public_key)) return false;
      currentPublicKeys.add(core.keys[i].public_key);
      if (core.keys[i].activated_at_ms > core.issued_at_ms ||
          core.keys[i].public_key === bootstrapRoot.public_key ||
          (i && comparePair(core.keys[i - 1], core.keys[i]) >= 0)) return false;
    }
    hash(envelope.keyset_hash, "keyset_hash");
    if (await digest("MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-V1", core) !== envelope.keyset_hash ||
        !decodeBase64Url(envelope.signature, 64) ||
        !await verifyRootSignature(bootstrapRoot, envelope.signature, envelope.keyset_hash)) return false;

    let history = [];
    if (previousState === null) {
      if (core.keyset_epoch !== 1 || core.previous_checkpoint_hash !== ZERO) return false;
    } else {
      validateState(previousState, bootstrapRoot, bootstrapRootDigest);
      if (previousState.authority_id.normalize("NFC") !== core.authority_id.normalize("NFC") ||
          previousState.authority_role !== core.authority_role) return false;
      if (core.keyset_epoch === previousState.keyset_epoch &&
          envelope.keyset_hash === previousState.keyset_hash &&
          core.issued_at_ms === previousState.issued_at_ms) {
        const retriedHistory = mergeHistory(previousState.key_epoch_high_water, core.keys, core.issued_at_ms);
        if (canonicalizeReplayV2(retriedHistory) !== canonicalizeReplayV2(previousState.key_epoch_high_water)) return false;
        return { keyset_hash: envelope.keyset_hash, core, state: previousState, idempotent: true };
      }
      if (core.keyset_epoch !== previousState.keyset_epoch + 1 ||
          core.previous_checkpoint_hash !== previousState.keyset_hash ||
          core.issued_at_ms < previousState.issued_at_ms) return false;
      history = previousState.key_epoch_high_water;
    }
    history = mergeHistory(history, core.keys, core.issued_at_ms);
    validateKeyHistory(history, bootstrapRoot.public_key);
    return {
      keyset_hash: envelope.keyset_hash,
      core,
      state: {
        authority_id: core.authority_id.normalize("NFC"),
        authority_role: core.authority_role,
        bootstrap_key_id: bootstrapRoot.bootstrap_key_id.normalize("NFC"),
        bootstrap_root_digest: bootstrapRootDigest,
        keyset_epoch: core.keyset_epoch,
        keyset_hash: envelope.keyset_hash,
        issued_at_ms: core.issued_at_ms,
        key_epoch_high_water: history
      },
      idempotent: false
    };
  } catch { return false; }
}
