const encoder = new TextEncoder();

export const REPLAY_EVENT_SCHEMA_VERSION = "master-brain-replay-event/v1";
export const REPLAY_EVENT_HASH_DOMAIN = "MASTER_BRAIN_REPLAY_EVENT_V1\0";
export const REPLAY_EVENT_SIGNATURE_DOMAIN = "MASTER_BRAIN_REPLAY_EVENT_SIGNATURE_V1\0";

const SHARD_MAP_VERSION = "replay-registry-v1";
const GENESIS_EVENT_HASH = "0".repeat(64);
const EVENT_KEYS = Object.freeze([
  "schema_version",
  "namespace",
  "shard_map_version",
  "shard_id",
  "epoch",
  "sequence",
  "previous_event_hash",
  "operation_id",
  "identity",
  "record_sha256",
  "outcome",
  "signer_id",
  "key_id"
]);
const IDENTITY_KEYS = Object.freeze([
  "issuer",
  "workflow_identity",
  "repository_id",
  "run_id",
  "run_attempt"
]);
const LOWER_HEX_256 = /^[0-9a-f]{64}$/;
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SHARD_PATTERN = /^replay-registry-v1-shard-(0[0-9]|[12][0-9]|3[01])$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const AUTHORITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function compareUtf16(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("Canonical JSON strings must contain well-formed Unicode.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("Canonical JSON strings must contain well-formed Unicode.");
    }
  }
}

function canonicalizeValue(value, ancestors) {
  if (value === null) return "null";

  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }

  if (typeof value === "boolean") return value ? "true" : "false";

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON numbers must be finite IEEE-754 values.");
    }
    return JSON.stringify(value);
  }

  if (typeof value !== "object") {
    throw new TypeError("Canonical JSON accepts only JSON data values.");
  }

  if (ancestors.has(value)) {
    throw new TypeError("Canonical JSON cannot contain cyclic references.");
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new TypeError("Canonical JSON arrays must use the standard Array prototype.");
      }

      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length !== value.length + 1 ||
          ownKeys.some(key => typeof key !== "string" || (key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)))) {
        throw new TypeError("Canonical JSON arrays cannot contain symbols or extra properties.");
      }

      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
          throw new TypeError("Canonical JSON arrays must be dense data arrays without accessors.");
        }
        items.push(canonicalizeValue(descriptor.value, ancestors));
      }
      return "[" + items.join(",") + "]";
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Canonical JSON objects must be plain objects.");
    }

    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some(key => typeof key !== "string")) {
      throw new TypeError("Canonical JSON objects cannot contain symbol keys.");
    }

    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of ownKeys) {
      assertWellFormedUnicode(key);
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
        throw new TypeError("Canonical JSON objects must contain enumerable data properties only.");
      }
    }

    const sortedKeys = ownKeys.sort(compareUtf16);
    return "{" + sortedKeys.map(key =>
      JSON.stringify(key) + ":" + canonicalizeValue(descriptors[key].value, ancestors)
    ).join(",") + "}";
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Serialize JSON data according to RFC 8785 (JCS).
 * Non-JSON JavaScript values and ambiguous object shapes are rejected.
 */
export function canonicalizeJcs(value) {
  return canonicalizeValue(value, new Set());
}

function assertExactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(label + " must be an object.");
  }
  const actual = Object.keys(value).sort(compareUtf16);
  const expected = [...expectedKeys].sort(compareUtf16);
  if (actual.length !== expected.length ||
      actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(label + " contains missing or unexpected fields.");
  }
}

function assertNonEmptyString(value, label, maximumLength) {
  if (typeof value !== "string" || value.length === 0 || value.length > maximumLength) {
    throw new TypeError(label + " must be a non-empty bounded string.");
  }
}

function assertPositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(label + " must be a positive safe integer.");
  }
}

function validateReplayEvent(event) {
  // Validate JSON shape before inspecting fields, preventing getters and exotic objects.
  canonicalizeJcs(event);
  assertExactKeys(event, EVENT_KEYS, "Replay event");

  if (event.schema_version !== REPLAY_EVENT_SCHEMA_VERSION) {
    throw new TypeError("Replay event schema version is unsupported.");
  }
  if (typeof event.namespace !== "string" || !NAMESPACE_PATTERN.test(event.namespace)) {
    throw new TypeError("Replay event namespace is invalid.");
  }
  if (event.shard_map_version !== SHARD_MAP_VERSION ||
      typeof event.shard_id !== "string" || !SHARD_PATTERN.test(event.shard_id)) {
    throw new TypeError("Replay event shard mapping is unsupported.");
  }
  assertPositiveSafeInteger(event.epoch, "Replay event epoch");
  assertPositiveSafeInteger(event.sequence, "Replay event sequence");
  if (typeof event.previous_event_hash !== "string" || !LOWER_HEX_256.test(event.previous_event_hash)) {
    throw new TypeError("Replay event previous hash is invalid.");
  }
  if (event.sequence === 1 && event.previous_event_hash !== GENESIS_EVENT_HASH) {
    throw new TypeError("The first event in a shard must reference the fixed genesis hash.");
  }
  if (typeof event.operation_id !== "string" || !OPERATION_ID_PATTERN.test(event.operation_id)) {
    throw new TypeError("Replay event operation ID is invalid.");
  }

  assertExactKeys(event.identity, IDENTITY_KEYS, "Replay event identity");
  assertNonEmptyString(event.identity.issuer, "Replay event issuer", 2048);
  assertNonEmptyString(event.identity.workflow_identity, "Replay event workflow identity", 2048);
  assertPositiveSafeInteger(event.identity.repository_id, "Replay event repository ID");
  assertPositiveSafeInteger(event.identity.run_id, "Replay event run ID");
  assertPositiveSafeInteger(event.identity.run_attempt, "Replay event run attempt");

  if (typeof event.record_sha256 !== "string" || !LOWER_HEX_256.test(event.record_sha256)) {
    throw new TypeError("Replay event record digest is invalid.");
  }
  if (!["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"].includes(event.outcome)) {
    throw new TypeError("Replay event outcome is unsupported.");
  }
  if (typeof event.signer_id !== "string" || !AUTHORITY_ID_PATTERN.test(event.signer_id)) {
    throw new TypeError("Replay event signer ID is invalid.");
  }
  if (typeof event.key_id !== "string" || !AUTHORITY_ID_PATTERN.test(event.key_id)) {
    throw new TypeError("Replay event key ID is invalid.");
  }
}

function toLowerHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function requireWebCrypto() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error("WebCrypto is unavailable; receipt verification must fail closed.");
  }
}

/**
 * Hash the canonical event core. Signature and Anchor attestation are deliberately
 * outside this object to avoid circular hashing and to keep trust domains separate.
 */
export async function computeReplayEventHash(event) {
  validateReplayEvent(event);
  requireWebCrypto();
  const canonicalBytes = encoder.encode(REPLAY_EVENT_HASH_DOMAIN + canonicalizeJcs(event));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", canonicalBytes);
  return toLowerHex(new Uint8Array(digest));
}

/**
 * Verify the TRA's Ed25519 signature over the canonical event plus its computed hash.
 * Inputs are raw Ed25519 key/signature bytes (32 and 64 bytes respectively).
 * Malformed event envelopes throw TypeError; malformed byte lengths return false.
 */
export async function verifyReplayEventSignature(event, signature, publicKey) {
  validateReplayEvent(event);
  if (!(signature instanceof Uint8Array) || signature.byteLength !== 64 ||
      !(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
    return false;
  }

  requireWebCrypto();
  const eventHash = await computeReplayEventHash(event);
  const signedPayload = {
    ...event,
    event_hash: eventHash
  };
  const message = encoder.encode(
    REPLAY_EVENT_SIGNATURE_DOMAIN + canonicalizeJcs(signedPayload)
  );
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    publicKey,
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  return globalThis.crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    signature,
    message
  );
}
