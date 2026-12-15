const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const HEX_256 = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const REQUEST_DOMAIN = encoder.encode("MBREG1-TBFW-REQUEST-V1\0");
const EVENT_DOMAIN = encoder.encode("MBREG1-TBFW-EVENT-V1\0");
const EVENT_SIGNATURE_DOMAIN = encoder.encode("MBREG1-TBFW-EVENT-SIGNATURE-V1\0");
const TBA_SIGNATURE_DOMAIN = encoder.encode("MBREG1-TRUST-BUNDLE-AUTH-V1\0");
const ENVELOPE_FIELDS = ["payload", "signature"];
const PAYLOAD_FIELDS = [
  "schemaVersion", "bundleId", "version", "authorityId", "scope",
  "issuedAt", "expiresAt", "keys", "policyId",
];
const SCOPE_FIELDS = ["protocol", "registryId", "trustDomain"];
const KEY_FIELDS = [
  "keyId", "algorithm", "publicKey", "fingerprint", "role", "status",
  "notBefore", "notAfter", "scopes",
];
const KEY_SCOPE_FIELDS = ["registryId", "trustDomain"];
const HEAD_FIELDS = [
  "authorityId", "protocol", "registryId", "trustDomain", "policyId",
  "version", "payloadDigest", "sequence", "predecessorEventDigest", "eventDigest",
];
const EVENT_BASE_FIELDS = [
  "partition", "version", "payloadDigest", "sequence", "predecessorEventDigest",
  "requestId", "requestDigest", "tbaKeyId", "tbaSignatureDigest", "tbfwKeyId",
];
const EVENT_FIELDS = [...EVENT_BASE_FIELDS, "eventDigest", "tbfwSignature"];
const REQUEST_FIELDS = [
  "partition", "candidateEnvelope", "requestId", "requestDigest",
  "expectedHead", "expectedCheckpointProofDigest",
];

export class TbfwError extends Error {
  constructor(message) {
    super(message);
    this.name = "TbfwError";
  }
}

export class TrustBundleVerificationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TrustBundleVerificationError";
    this.code = code;
  }
}

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("JSON contains an invalid Unicode surrogate sequence.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("JSON contains an invalid Unicode surrogate sequence.");
    }
  }
}

function compareUtf16(left, right) {
  const size = Math.min(left.length, right.length);
  for (let index = 0; index < size; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference) return difference;
  }
  return left.length - right.length;
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("JSON numbers must be safe integers.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort(compareUtf16);
    for (const key of keys) assertWellFormedUnicode(key);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError("JSON contains an unsupported value.");
}

function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError(`${field} is not a valid identifier.`);
  }
  return value;
}

function safeInteger(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${field} must be a safe integer >= ${minimum}.`);
  }
  return value;
}

function decodeBase64Url(value, label, expectedLength) {
  if (typeof value !== "string" || !value || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw new TypeError(`${label} must use canonical unpadded Base64URL.`);
  }
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - value.length % 4) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new TypeError(`${label} is malformed Base64URL.`);
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) {
    throw new TypeError(`${label} must decode to exactly ${expectedLength} bytes.`);
  }
  if (encodeBase64Url(bytes) !== value) {
    throw new TypeError(`${label} is not canonical Base64URL.`);
  }
  return bytes;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

function concatBytes(...parts) {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

async function sha256(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable.");
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function verifyEd25519(publicKeyRaw, message, signature) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable.");
  const key = await subtle.importKey("raw", publicKeyRaw, { name: "Ed25519" }, false, ["verify"]);
  return subtle.verify({ name: "Ed25519" }, key, signature, message);
}


function normalizePartition(value) {
  const fields = ["authorityId", "protocol", "registryId", "trustDomain", "policyId"];
  if (!exactKeys(value, fields)) throw new TbfwError("partition must contain exactly five pinned fields.");
  const partition = Object.fromEntries(fields.map(field => [field, identifier(value[field], field)]));
  if (partition.protocol !== "MBREG1") throw new TbfwError("partition protocol must be MBREG1.");
  return Object.freeze(partition);
}

function headFromEvent(event, partition) {
  if (!event || typeof event !== "object" || !event.partition) {
    throw new TbfwError("pending event is malformed.");
  }
  return normalizeHead({
    ...event.partition,
    version: event.version,
    payloadDigest: event.payloadDigest,
    sequence: event.sequence,
    predecessorEventDigest: event.predecessorEventDigest,
    eventDigest: event.eventDigest,
  }, partition);
}

function normalizeHead(value, partition) {
  if (!exactKeys(value, HEAD_FIELDS)) throw new TbfwError("head tuple has missing or unknown fields.");
  for (const field of ["authorityId", "protocol", "registryId", "trustDomain", "policyId"]) {
    if (value[field] !== partition[field]) throw new TbfwError("head tuple partition mismatch.");
  }
  safeInteger(value.version, "head.version", 1);
  safeInteger(value.sequence, "head.sequence", 0);
  for (const field of ["payloadDigest", "predecessorEventDigest", "eventDigest"]) {
    if (typeof value[field] !== "string" || !HEX_256.test(value[field])) {
      throw new TbfwError(`head.${field} must be lowercase SHA-256 hex.`);
    }
  }
  return Object.freeze({ ...value });
}

function result(outcome, options = {}) {
  return Object.freeze({
    outcome,
    authorizationAllowed: false,
    failClosed: options.failClosed ?? true,
    ...(options.currentHead ? { currentHead: options.currentHead } : {}),
    ...(options.receipt ? { receipt: options.receipt } : {}),
    ...(options.mutationCount !== undefined ? { mutationCount: options.mutationCount } : {}),
  });
}

function deepFreezeKey(item, validNow) {
  const scopes = Object.freeze(item.scopes.map(scope => Object.freeze({ ...scope })));
  return Object.freeze({ ...item, validNow, scopes });
}

async function verifyKeyRecords(keys, partition, nowEpoch) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 256) {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "keys must be a non-empty bounded array.");
  }
  const seenIds = new Set();
  const seenFingerprints = new Set();
  const resultKeys = [];
  for (let index = 0; index < keys.length; index += 1) {
    const item = keys[index];
    if (!exactKeys(item, KEY_FIELDS)) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", `keys[${index}] has missing or unknown fields.`);
    }
    const keyId = identifier(item.keyId, `keys[${index}].keyId`);
    if (seenIds.has(keyId)) {
      throw new TrustBundleVerificationError("KEY_DUPLICATE", "duplicate keyId.");
    }
    seenIds.add(keyId);
    if (item.algorithm !== "Ed25519" || item.role !== "MBREG1_ROOT" ||
        !["PREAUTHORIZED", "ACTIVE", "REVOKED"].includes(item.status)) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", "unsupported key algorithm, role, or status.");
    }
    let publicKey;
    try {
      publicKey = decodeBase64Url(item.publicKey, `keys[${index}].publicKey`, 32);
    } catch (error) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", error.message);
    }
    if (typeof item.fingerprint !== "string" || !HEX_256.test(item.fingerprint) ||
        await sha256(publicKey) !== item.fingerprint) {
      throw new TrustBundleVerificationError("KEY_FINGERPRINT_MISMATCH", "key fingerprint does not match public key.");
    }
    if (seenFingerprints.has(item.fingerprint)) {
      throw new TrustBundleVerificationError("KEY_DUPLICATE", "duplicate public-key fingerprint.");
    }
    seenFingerprints.add(item.fingerprint);
    const notBefore = safeInteger(item.notBefore, `keys[${index}].notBefore`);
    const notAfter = safeInteger(item.notAfter, `keys[${index}].notAfter`, 1);
    if (notBefore >= notAfter) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", "key validity interval is invalid.");
    }
    if (!Array.isArray(item.scopes) || item.scopes.length === 0) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", "key scopes must be a non-empty array.");
    }
    const seenScopes = new Set();
    const scopes = item.scopes.map(scope => {
      if (!exactKeys(scope, KEY_SCOPE_FIELDS)) {
        throw new TrustBundleVerificationError("SCHEMA_INVALID", "key scope pair has missing or unknown fields.");
      }
      const pair = {
        registryId: identifier(scope.registryId, "key scope registryId"),
        trustDomain: identifier(scope.trustDomain, "key scope trustDomain"),
      };
      const token = JSON.stringify([pair.registryId, pair.trustDomain]);
      if (seenScopes.has(token)) throw new TrustBundleVerificationError("SCHEMA_INVALID", "duplicate key scope pair.");
      seenScopes.add(token);
      if (pair.registryId !== partition.registryId || pair.trustDomain !== partition.trustDomain) {
        throw new TrustBundleVerificationError("SCOPE_POLICY_MISMATCH", "key scope is outside the exact partition.");
      }
      return pair;
    });
    resultKeys.push(deepFreezeKey({
      keyId,
      algorithm: "Ed25519",
      publicKey: item.publicKey,
      fingerprint: item.fingerprint,
      role: "MBREG1_ROOT",
      status: item.status,
      notBefore,
      notAfter,
      scopes,
    }, notBefore <= nowEpoch && nowEpoch < notAfter));
  }
  return Object.freeze(resultKeys);
}

export async function verifyTrustBundleEnvelope(rawEnvelope, {
  trustedAuthorityId,
  trustedAuthorityKeyId,
  trustedAuthorityPublicKeyRaw,
  expectedPartition,
  nowEpoch,
} = {}) {
  let partition;
  try {
    partition = normalizePartition(expectedPartition);
    if (identifier(trustedAuthorityId, "trustedAuthorityId") !== partition.authorityId) {
      throw new TrustBundleVerificationError("AUTHORITY_UNPINNED", "partition authority does not match pinned TBA.");
    }
    identifier(trustedAuthorityKeyId, "trustedAuthorityKeyId");
    if (!(trustedAuthorityPublicKeyRaw instanceof Uint8Array) ||
        trustedAuthorityPublicKeyRaw.byteLength !== 32) {
      throw new TrustBundleVerificationError("AUTHORITY_UNPINNED", "pinned TBA public key must be 32 raw bytes.");
    }
    safeInteger(nowEpoch, "nowEpoch");
  } catch (error) {
    if (error instanceof TrustBundleVerificationError) throw error;
    throw new TrustBundleVerificationError("SCHEMA_INVALID", error.message);
  }
  if (typeof rawEnvelope !== "string") {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "envelope must be UTF-8 text.");
  }
  const rawBytes = encoder.encode(rawEnvelope);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > 128 * 1024) {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "envelope is empty or exceeds size bound.");
  }
  let envelope;
  try {
    envelope = JSON.parse(decoder.decode(rawBytes));
    if (canonicalJson(envelope) !== rawEnvelope) {
      throw new TrustBundleVerificationError("SCHEMA_INVALID", "envelope is not canonical JSON or contains duplicate members.");
    }
  } catch (error) {
    if (error instanceof TrustBundleVerificationError) throw error;
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "envelope is not strict canonical JSON.");
  }
  if (!exactKeys(envelope, ENVELOPE_FIELDS) || !exactKeys(envelope.payload, PAYLOAD_FIELDS)) {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "envelope or payload has missing or unknown fields.");
  }
  const payload = envelope.payload;
  if (payload.schemaVersion !== 1) {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "schemaVersion must equal 1.");
  }
  const bundleId = identifier(payload.bundleId, "bundleId");
  const version = safeInteger(payload.version, "version", 1);
  const authorityId = identifier(payload.authorityId, "authorityId");
  if (authorityId !== trustedAuthorityId) {
    throw new TrustBundleVerificationError("AUTHORITY_UNPINNED", "bundle authority is not independently pinned.");
  }
  if (!exactKeys(payload.scope, SCOPE_FIELDS) ||
      payload.scope.protocol !== partition.protocol ||
      payload.scope.registryId !== partition.registryId ||
      payload.scope.trustDomain !== partition.trustDomain ||
      payload.policyId !== partition.policyId) {
    throw new TrustBundleVerificationError("SCOPE_POLICY_MISMATCH", "bundle scope or policy does not match exact partition.");
  }
  const issuedAt = safeInteger(payload.issuedAt, "issuedAt");
  const expiresAt = safeInteger(payload.expiresAt, "expiresAt", 1);
  if (issuedAt >= expiresAt) {
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "bundle validity interval is invalid.");
  }
  if (nowEpoch < issuedAt) {
    throw new TrustBundleVerificationError("BUNDLE_NOT_YET_VALID", "bundle is not yet valid.");
  }
  if (nowEpoch >= expiresAt) {
    throw new TrustBundleVerificationError("BUNDLE_EXPIRED", "bundle has expired.");
  }
  const signature = decodeBase64Url(envelope.signature, "TBA signature", 64);
  const payloadBytes = encoder.encode(canonicalJson(payload));
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable.");
    const key = await subtle.importKey("raw", trustedAuthorityPublicKeyRaw, { name: "Ed25519" }, false, ["verify"]);
    const valid = await subtle.verify(
      { name: "Ed25519" },
      key,
      signature,
      concatBytes(TBA_SIGNATURE_DOMAIN, payloadBytes),
    );
    if (!valid) throw new TrustBundleVerificationError("SIGNATURE_INVALID", "TBA signature is invalid.");
  } catch (error) {
    if (error instanceof TrustBundleVerificationError) throw error;
    throw new TrustBundleVerificationError("SIGNATURE_INVALID", "TBA signature verification failed.");
  }
  let keys;
  try {
    keys = await verifyKeyRecords(payload.keys, partition, nowEpoch);
  } catch (error) {
    if (error instanceof TrustBundleVerificationError) throw error;
    throw new TrustBundleVerificationError("SCHEMA_INVALID", "Trust Bundle key records are invalid.");
  }
  return Object.freeze({
    authorityId,
    authorityKeyId: trustedAuthorityKeyId,
    signatureDigest: await sha256(signature),
    bundleId,
    version,
    payloadDigest: await sha256(payloadBytes),
    policyId: payload.policyId,
    issuedAt,
    expiresAt,
    keys,
  });
}

async function validateState(store, partition) {
  const state = await store.load(partition);
  if (!state || typeof state !== "object" || Array.isArray(state) ||
      typeof state.frozen !== "boolean" ||
      !(state.pending === null || (state.pending && typeof state.pending === "object" && !Array.isArray(state.pending))) ||
      !state.requests || typeof state.requests !== "object" || Array.isArray(state.requests) ||
      typeof state.checkpointProofDigest !== "string" || !HEX_256.test(state.checkpointProofDigest)) {
    throw new TbfwError("TBFW store state is malformed or incomplete.");
  }
  const normalized = { ...state, head: normalizeHead(state.head, partition) };
  if (state.pending !== null) {
    const pending = state.pending;
    if (typeof pending.requestId !== "string" || !IDENTIFIER.test(pending.requestId) ||
        typeof pending.requestDigest !== "string" || !HEX_256.test(pending.requestDigest) ||
        typeof pending.expectedCheckpointProofDigest !== "string" ||
        !HEX_256.test(pending.expectedCheckpointProofDigest) ||
        !pending.event || typeof pending.event !== "object" || Array.isArray(pending.event) ||
        !pending.receipt || typeof pending.receipt !== "object" || Array.isArray(pending.receipt)) {
      throw new TbfwError("pending TBFW transaction is malformed.");
    }
    if (!exactKeys(pending.event, EVENT_FIELDS) ||
        !exactKeys(pending.event.partition, Object.keys(partition))) {
      throw new TbfwError("pending event has missing or unknown fields.");
    }
    normalized.pending = {
      ...pending,
      expectedHead: normalizeHead(pending.expectedHead, partition),
      eventHead: headFromEvent(pending.event, partition),
    };
  }
  return normalized;
}

async function safeFreeze(store, partition, reason) {
  try {
    await store.freeze({ partition, reason });
  } catch {
    // The result remains fail-closed even if the freeze acknowledgement is lost.
  }
}

function mapTrustError(error) {
  const mapping = {
    AUTHORITY_UNPINNED: "AUTHORITY_UNPINNED",
    SIGNATURE_INVALID: "SIGNATURE_INVALID",
    SCOPE_POLICY_MISMATCH: "SCOPE_POLICY_MISMATCH",
    BUNDLE_EXPIRED: "TRUST_BUNDLE_EXPIRED",
    BUNDLE_NOT_YET_VALID: "TRUST_BUNDLE_NOT_YET_VALID",
    SCHEMA_INVALID: "SCHEMA_INVALID",
    KEY_DUPLICATE: "TRUST_BUNDLE_KEY_DUPLICATE",
    KEY_FINGERPRINT_MISMATCH: "TRUST_BUNDLE_KEY_FINGERPRINT_MISMATCH",
  };
  return mapping[error?.code] ?? "SIGNATURE_INVALID";
}

export function createTbfwAdapter({
  partition: partitionInput,
  store,
  monitor,
  trustedAuthorityId,
  trustedAuthorityKeyId,
  trustedAuthorityPublicKeyRaw,
  trustedTbfwPublicKeyRaw,
  clock,
  signEvent,
  tbfwKeyId = "tbfw-key",
} = {}) {
  const partition = normalizePartition(partitionInput);
  for (const [object, method, label] of [
    [store, "load", "store"], [store, "compareAndSwap", "store"],
    [store, "markWitnessed", "store"], [store, "freeze", "store"],
    [monitor, "readCheckpoint", "monitor"], [monitor, "publish", "monitor"],
    [monitor, "verify", "monitor"], [monitor, "verifyCheckpoint", "monitor"],
  ]) {
    if (!object || typeof object[method] !== "function") {
      throw new TbfwError(`${label} must implement ${method}().`);
    }
  }
  if (trustedAuthorityId !== partition.authorityId ||
      typeof trustedAuthorityKeyId !== "string" || !IDENTIFIER.test(trustedAuthorityKeyId) ||
      !(trustedAuthorityPublicKeyRaw instanceof Uint8Array) || trustedAuthorityPublicKeyRaw.byteLength !== 32 ||
      !(trustedTbfwPublicKeyRaw instanceof Uint8Array) || trustedTbfwPublicKeyRaw.byteLength !== 32) {
    throw new TbfwError("independently pinned TBA identity and Ed25519 key are required.");
  }
  const pinnedTbaPublicKey = new Uint8Array(trustedAuthorityPublicKeyRaw);
  const pinnedTbfwPublicKey = new Uint8Array(trustedTbfwPublicKeyRaw);
  if (typeof clock !== "function" || typeof signEvent !== "function" ||
      typeof tbfwKeyId !== "string" || !IDENTIFIER.test(tbfwKeyId)) {
    throw new TbfwError("trusted clock, event signer, and pinned TBFW key ID are required.");
  }

  async function verifyTbfwEventSignature(event) {
    try {
      if (!exactKeys(event, EVENT_FIELDS) ||
          !exactKeys(event.partition, Object.keys(partition)) ||
          Object.keys(partition).some(key => event.partition[key] !== partition[key]) ||
          !Number.isSafeInteger(event.version) || event.version < 1 ||
          !Number.isSafeInteger(event.sequence) || event.sequence < 1 ||
          typeof event.payloadDigest !== "string" || !HEX_256.test(event.payloadDigest) ||
          typeof event.predecessorEventDigest !== "string" || !HEX_256.test(event.predecessorEventDigest) ||
          typeof event.requestId !== "string" || !IDENTIFIER.test(event.requestId) ||
          typeof event.requestDigest !== "string" || !HEX_256.test(event.requestDigest) ||
          typeof event.tbaKeyId !== "string" || !IDENTIFIER.test(event.tbaKeyId) ||
          typeof event.tbaSignatureDigest !== "string" || !HEX_256.test(event.tbaSignatureDigest) ||
          event.tbfwKeyId !== tbfwKeyId ||
          typeof event.eventDigest !== "string" || !HEX_256.test(event.eventDigest) ||
          !exactKeys(event.tbfwSignature, ["keyId", "algorithm", "signature"]) ||
          event.tbfwSignature.keyId !== tbfwKeyId ||
          event.tbfwSignature.algorithm !== "Ed25519") return false;
      const { eventDigest, tbfwSignature, ...eventBase } = event;
      if (await sha256(concatBytes(
        EVENT_DOMAIN,
        encoder.encode(canonicalJson(eventBase)),
      )) !== eventDigest) return false;
      const signatureBytes = decodeBase64Url(tbfwSignature.signature, "TBFW signature", 64);
      const message = concatBytes(
        EVENT_SIGNATURE_DOMAIN,
        encoder.encode(canonicalJson({ ...eventBase, eventDigest })),
      );
      return (await verifyEd25519(pinnedTbfwPublicKey, message, signatureBytes)) === true;
    } catch {
      return false;
    }
  }

  async function finalizePending(pending, proof) {
    try {
      if (!(await verifyTbfwEventSignature(pending.event)) ||
          !proof || proof.sequence !== pending.event.sequence ||
          proof.eventDigest !== pending.event.eventDigest ||
          typeof proof.proofDigest !== "string" || !HEX_256.test(proof.proofDigest) ||
          (await monitor.verify({ partition, event: pending.event, proof })) !== true) {
        throw new Error("TBFW event or monitor proof verification failed.");
      }
    } catch {
      await safeFreeze(store, partition, "pending event or monitor proof failed independent verification");
      return result("UNKNOWN", {
        currentHead: pending.eventHead,
        receipt: { ...pending.receipt, status: "PENDING" },
        mutationCount: 1,
      });
    }
    const marked = await store.markWitnessed({
      partition,
      requestId: pending.requestId,
      requestDigest: pending.requestDigest,
      proof,
    });
    if (marked !== true) {
      await safeFreeze(store, partition, "witness receipt could not be durably associated");
      return result("UNKNOWN", {
        currentHead: pending.eventHead,
        receipt: { ...pending.receipt, status: "PENDING" },
        mutationCount: 1,
      });
    }
    let state;
    let checkpoint;
    try {
      state = await validateState(store, partition);
      checkpoint = await monitor.readCheckpoint(partition);
      if (!checkpoint || canonicalJson(checkpoint.head) !== canonicalJson(state.head) ||
          checkpoint.proofDigest !== state.checkpointProofDigest ||
          (await monitor.verifyCheckpoint({ partition, head: state.head, checkpoint })) !== true) {
        await safeFreeze(store, partition, "post-witness head is not bound to current monitor checkpoint");
        return result("DIVERGENCE", {
          currentHead: state.head,
          receipt: { ...pending.receipt, status: "WITNESSED", monitorProof: proof },
          mutationCount: 1,
        });
      }
    } catch {
      await safeFreeze(store, partition, "witnessed state or current checkpoint could not be re-read");
      return result("FRESHNESS_PROOF_UNAVAILABLE", {
        currentHead: pending.eventHead,
        receipt: { ...pending.receipt, status: "WITNESSED", monitorProof: proof },
        mutationCount: 1,
      });
    }
    const receipt = { ...pending.receipt, status: "WITNESSED", monitorProof: proof };
    if (state.head.eventDigest !== pending.event.eventDigest) {
      return result("COMMITTED_SUPERSEDED", {
        currentHead: state.head, receipt, mutationCount: 1, failClosed: false,
      });
    }
    return result("ACCEPTED", {
      currentHead: state.head, receipt, mutationCount: 1, failClosed: false,
    });
  }

  async function publishPending(pending) {
    if (!(await verifyTbfwEventSignature(pending.event))) {
      await safeFreeze(store, partition, "pending TBFW event signature is invalid");
      return result("UNKNOWN", { currentHead: pending.eventHead, mutationCount: 1 });
    }
    let proof;
    try {
      proof = await monitor.publish({ partition, event: pending.event });
    } catch {
      await safeFreeze(store, partition, "monitor quorum could not witness the committed event");
      return result("COMMITTED_UNWITNESSED", {
        currentHead: pending.eventHead,
        receipt: { ...pending.receipt, status: "PENDING" },
        mutationCount: 1,
      });
    }
    return finalizePending(pending, proof);
  }

  async function advance(request) {
    if (!exactKeys(request, REQUEST_FIELDS)) return result("SCHEMA_INVALID");
    if (!exactKeys(request.partition, Object.keys(partition)) ||
        Object.keys(partition).some(key => request.partition[key] !== partition[key])) {
      return result("SCOPE_POLICY_MISMATCH");
    }
    if (typeof request.requestId !== "string" || !IDENTIFIER.test(request.requestId) ||
        typeof request.requestDigest !== "string" || !HEX_256.test(request.requestDigest) ||
        typeof request.candidateEnvelope !== "string" ||
        typeof request.expectedCheckpointProofDigest !== "string" ||
        !HEX_256.test(request.expectedCheckpointProofDigest)) {
      return result("SCHEMA_INVALID");
    }
    let canonicalRequest;
    try {
      const { requestDigest: _omitted, ...requestWithoutDigest } = request;
      canonicalRequest = encoder.encode(canonicalJson(requestWithoutDigest));
    } catch {
      return result("REQUEST_DIGEST_MISMATCH");
    }
    if (await sha256(concatBytes(REQUEST_DOMAIN, canonicalRequest)) !== request.requestDigest) {
      return result("REQUEST_DIGEST_MISMATCH");
    }
    let state;
    try {
      state = await validateState(store, partition);
    } catch {
      await safeFreeze(store, partition, "stored TBFW state or pending event is malformed");
      return result("UNKNOWN");
    }
    let currentCheckpoint;
    try {
      currentCheckpoint = await monitor.readCheckpoint(partition);
      if (!currentCheckpoint) throw new Error("monitor checkpoint is absent");
      if (state.pending) {
        const predecessorMatches =
          canonicalJson(currentCheckpoint.head) === canonicalJson(state.pending.expectedHead) &&
          currentCheckpoint.proofDigest === state.pending.expectedCheckpointProofDigest &&
          (await monitor.verifyCheckpoint({
            partition,
            head: state.pending.expectedHead,
            checkpoint: currentCheckpoint,
          })) === true;
        const committedEventMatches =
          canonicalJson(currentCheckpoint.head) === canonicalJson(state.pending.eventHead) &&
          typeof currentCheckpoint.proofDigest === "string" &&
          HEX_256.test(currentCheckpoint.proofDigest) &&
          currentCheckpoint.proof?.proofDigest === currentCheckpoint.proofDigest &&
          (await monitor.verifyCheckpoint({
            partition,
            head: state.pending.eventHead,
            checkpoint: currentCheckpoint,
          })) === true;
        if (!predecessorMatches && committedEventMatches) {
          return finalizePending(state.pending, currentCheckpoint.proof);
        }
        if (!predecessorMatches) {
          await safeFreeze(store, partition, "pending transaction is not reconciled with the independent checkpoint");
          return result("DIVERGENCE", { currentHead: state.head });
        }
      } else if (canonicalJson(currentCheckpoint.head) !== canonicalJson(state.head) ||
          currentCheckpoint.proofDigest !== state.checkpointProofDigest ||
          (await monitor.verifyCheckpoint({
            partition,
            head: state.head,
            checkpoint: currentCheckpoint,
          })) !== true) {
        await safeFreeze(store, partition, "local head does not match independent checkpoint");
        return result("DIVERGENCE", { currentHead: state.head });
      }
    } catch {
      return result("FRESHNESS_PROOF_UNAVAILABLE", { currentHead: state.head });
    }
    const prior = state.requests[request.requestId];
    if (prior !== undefined) {
      if (!prior || prior.requestDigest !== request.requestDigest) return result("REQUEST_ID_COLLISION");
      if (prior.receipt?.status === "WITNESSED") {
        if (state.head.eventDigest !== prior.receipt.event?.eventDigest) {
          return result("COMMITTED_SUPERSEDED", {
            currentHead: state.head, receipt: prior.receipt, failClosed: false,
          });
        }
        return result("IDEMPOTENT_RETRY", {
          currentHead: state.head, receipt: prior.receipt, failClosed: false,
        });
      }
      if (state.pending?.requestId === request.requestId &&
          state.pending?.requestDigest === request.requestDigest) {
        return publishPending(state.pending);
      }
      return result("UNKNOWN", { currentHead: state.head });
    }
    if (state.frozen || state.pending) return result("UNKNOWN", { currentHead: state.head });
    if (typeof request.candidateEnvelope !== "string" || request.candidateEnvelope.length === 0) {
      return result("SCHEMA_INVALID");
    }
    let verified;
    try {
      verified = await verifyTrustBundleEnvelope(request.candidateEnvelope, {
        trustedAuthorityId,
        trustedAuthorityKeyId,
        trustedAuthorityPublicKeyRaw: pinnedTbaPublicKey,
        expectedPartition: partition,
        nowEpoch: clock(),
      });
    } catch (error) {
      return result(mapTrustError(error), { currentHead: state.head });
    }
    if (verified.version < state.head.version) return result("VERSION_ROLLBACK", { currentHead: state.head });
    if (verified.version === state.head.version) {
      if (verified.payloadDigest === state.head.payloadDigest) {
        return result("IDEMPOTENT", { currentHead: state.head, failClosed: false });
      }
      await safeFreeze(store, partition, "equal-version Trust Bundle digest equivocation");
      return result("VERSION_EQUIVOCATION", { currentHead: state.head });
    }
    if (canonicalJson(request.expectedHead) !== canonicalJson(state.head) ||
        request.expectedCheckpointProofDigest !== state.checkpointProofDigest) {
      return result("CAS_CONFLICT", { currentHead: state.head, failClosed: false });
    }
    let eventBase;
    try {
      eventBase = {
        partition,
        version: verified.version,
        payloadDigest: verified.payloadDigest,
        sequence: state.head.sequence + 1,
        predecessorEventDigest: state.head.eventDigest,
        requestId: request.requestId,
        requestDigest: request.requestDigest,
        tbaKeyId: verified.authorityKeyId,
        tbaSignatureDigest: verified.signatureDigest,
        tbfwKeyId,
      };
      const eventDigest = await sha256(concatBytes(EVENT_DOMAIN, encoder.encode(canonicalJson(eventBase))));
      const signingMessage = concatBytes(
        EVENT_SIGNATURE_DOMAIN,
        encoder.encode(canonicalJson({ ...eventBase, eventDigest })),
      );
      const signatureMetadata = await signEvent(signingMessage);
      if (!exactKeys(signatureMetadata, ["keyId", "algorithm", "signature"]) ||
          signatureMetadata.keyId !== tbfwKeyId ||
          signatureMetadata.algorithm !== "Ed25519") {
        return result("UNKNOWN", { currentHead: state.head });
      }
      const tbfwSignature = decodeBase64Url(signatureMetadata.signature, "TBFW signature", 64);
      if (!(await verifyEd25519(
        pinnedTbfwPublicKey,
        signingMessage,
        tbfwSignature,
      ))) {
        return result("UNKNOWN", { currentHead: state.head });
      }
      const event = Object.freeze({
        ...eventBase,
        eventDigest,
        tbfwSignature: Object.freeze({ ...signatureMetadata }),
      });
      const committed = await store.compareAndSwap({
        partition,
        expectedHead: state.head,
        expectedCheckpointProofDigest: state.checkpointProofDigest,
        event,
        requestId: request.requestId,
        requestDigest: request.requestDigest,
      });
      if (committed !== true) return result("CAS_CONFLICT", { currentHead: state.head, failClosed: false });
      const postCommit = await validateState(store, partition);
      if (!postCommit.pending ||
          postCommit.pending.requestId !== request.requestId ||
          postCommit.pending.requestDigest !== request.requestDigest) {
        await safeFreeze(store, partition, "committed TBFW event has no matching pending receipt");
        return result("UNKNOWN", { mutationCount: 1 });
      }
      return publishPending(postCommit.pending);
    } catch {
      return result("UNKNOWN", { currentHead: state.head });
    }
  }

  return Object.freeze({ advance });
}
