const EVENT_DOMAIN = "master-brain-replay-event-hash-v1\0";
const SIGNATURE_DOMAIN = "master-brain-replay-event-signature-v1\0";
const EVENT_KEYS = [
  "schema_version", "namespace", "shard_map_version", "shard_id", "epoch",
  "sequence", "previous_event_hash", "operation_id", "identity",
  "record_sha256", "outcome", "signer_id", "key_id"
];
const IDENTITY_KEYS = [
  "issuer", "workflow_identity", "repository_id", "run_id", "run_attempt"
];
const ENVELOPE_KEYS = ["event", "event_hash", "signature"];
const TRUSTED_KEY_KEYS = ["signer_id", "key_id", "public_key"];
const HEX_256 = /^[0-9a-f]{64}$/;
const SHARD_MAP_VERSION = "replay-registry-v1";
const SHARD_ID_PATTERN = /^replay-registry-v1-shard-(0[0-9]|[12][0-9]|3[01])$/;
const GENESIS_EVENT_HASH = "0".repeat(64);
const ASCII_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
const OUTCOMES = new Set(["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"]);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const encoder = new TextEncoder();

function requireExactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(label + " must be an object.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(label + " must be a plain object.");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length ||
      keys.some(key => typeof key !== "string" || !expected.includes(key))) {
    throw new TypeError(label + " field set is invalid.");
  }
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(label + " must contain enumerable data properties only; accessors are rejected.");
    }
  }
}

function isWellFormedText(value, maxBytes) {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return encoder.encode(value).byteLength <= maxBytes;
}

function requireText(value, maxBytes, field) {
  if (!isWellFormedText(value, maxBytes)) {
    throw new TypeError(field + " must be bounded well-formed Unicode without control characters.");
  }
}

function requirePositiveSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_SAFE_INTEGER) {
    throw new TypeError(field + " must be a positive safe integer.");
  }
}

function validateEvent(event) {
  requireExactKeys(event, EVENT_KEYS, "Replay event");
  if (event.schema_version !== 1) {
    throw new TypeError("Replay event schema version is unsupported.");
  }
  requireText(event.namespace, 128, "namespace");
  if (event.shard_map_version !== SHARD_MAP_VERSION) {
    throw new TypeError("shard_map_version is unsupported.");
  }
  if (typeof event.shard_id !== "string" || !SHARD_ID_PATTERN.test(event.shard_id)) {
    throw new TypeError("shard_id is invalid for the pinned v1 shard map.");
  }
  requirePositiveSafeInteger(event.epoch, "epoch");
  requirePositiveSafeInteger(event.sequence, "sequence");
  if (typeof event.previous_event_hash !== "string" || !HEX_256.test(event.previous_event_hash)) {
    throw new TypeError("previous_event_hash must be lowercase SHA-256 hex.");
  }
  if (event.sequence === 1 && event.previous_event_hash !== GENESIS_EVENT_HASH) {
    throw new TypeError("The first event in a shard must reference the fixed genesis hash.");
  }
  if (typeof event.operation_id !== "string" || !OPERATION_ID_PATTERN.test(event.operation_id)) {
    throw new TypeError("operation_id must contain 16 to 128 ASCII identifier characters.");
  }

  requireExactKeys(event.identity, IDENTITY_KEYS, "Replay event identity");
  requireText(event.identity.issuer, 2_048, "identity.issuer");
  requireText(event.identity.workflow_identity, 2_048, "identity.workflow_identity");
  requirePositiveSafeInteger(event.identity.repository_id, "identity.repository_id");
  requirePositiveSafeInteger(event.identity.run_id, "identity.run_id");
  requirePositiveSafeInteger(event.identity.run_attempt, "identity.run_attempt");

  if (typeof event.record_sha256 !== "string" || !HEX_256.test(event.record_sha256)) {
    throw new TypeError("record_sha256 must be lowercase SHA-256 hex.");
  }
  if (typeof event.outcome !== "string" || !OUTCOMES.has(event.outcome)) {
    throw new TypeError("outcome is unsupported.");
  }
  requireText(event.signer_id, 128, "signer_id");
  requireText(event.key_id, 128, "key_id");
}

export function canonicalizeReplayEvent(event) {
  validateEvent(event);
  const tuple = [
    "master-brain-replay-event-v1",
    event.schema_version,
    event.namespace,
    event.shard_map_version,
    event.shard_id,
    event.epoch,
    event.sequence,
    event.previous_event_hash,
    event.operation_id,
    [
      event.identity.issuer,
      event.identity.workflow_identity,
      event.identity.repository_id,
      event.identity.run_id,
      event.identity.run_attempt
    ],
    event.record_sha256,
    event.outcome,
    event.signer_id,
    event.key_id
  ];
  return JSON.stringify(tuple);
}

export async function hashReplayEvent(event) {
  const canonicalBytes = encoder.encode(canonicalizeReplayEvent(event));
  const domainBytes = encoder.encode(EVENT_DOMAIN);
  const input = new Uint8Array(domainBytes.length + canonicalBytes.length);
  input.set(domainBytes, 0);
  input.set(canonicalBytes, domainBytes.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Url(value, expectedLength) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (bytes.length !== expectedLength) return null;
  const canonical = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return canonical === value ? bytes : null;
}

export async function verifyReplayEventEnvelope(envelope, trustedKey) {
  try {
    requireExactKeys(envelope, ENVELOPE_KEYS, "Replay event envelope");
    requireExactKeys(trustedKey, TRUSTED_KEY_KEYS, "Trusted replay key");
    validateEvent(envelope.event);
    if (trustedKey.signer_id !== envelope.event.signer_id ||
        trustedKey.key_id !== envelope.event.key_id ||
        typeof envelope.event_hash !== "string" ||
        !HEX_256.test(envelope.event_hash)) {
      return false;
    }

    const calculatedHash = await hashReplayEvent(envelope.event);
    if (calculatedHash !== envelope.event_hash) return false;

    const rawPublicKey = decodeBase64Url(trustedKey.public_key, 32);
    const signature = decodeBase64Url(envelope.signature, 64);
    if (!rawPublicKey || !signature) return false;

    const hashBytes = Uint8Array.from(
      envelope.event_hash.match(/../g),
      pair => Number.parseInt(pair, 16)
    );
    const domainBytes = encoder.encode(SIGNATURE_DOMAIN);
    const signedMessage = new Uint8Array(domainBytes.length + hashBytes.length);
    signedMessage.set(domainBytes, 0);
    signedMessage.set(hashBytes, domainBytes.length);

    const publicKey = await crypto.subtle.importKey(
      "raw",
      rawPublicKey,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      signedMessage
    );
  } catch {
    return false;
  }
}
