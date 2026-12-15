import { compareJcsPropertyNames } from "./security-gate-jcs-key-order.js";
const CHECKPOINT_DOMAIN = new TextEncoder().encode("MBREG1-WITNESS-CHECKPOINT-V1\0");
const SAFE_INTEGER_MAX = Number.MAX_SAFE_INTEGER;
const HEX_256 = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CHECKPOINT_FIELDS = [
  "protocol", "protocolVersion", "registryId", "trustDomain", "witnessId",
  "logId", "treeSize", "treeRootHash", "sequence", "revision", "issuedAt",
  "previousCheckpointDigest", "payloadDigest", "signingKeyId", "signature",
];
const ENVELOPE_FIELDS = [
  "checkpoint", "inclusionProof", "consistencyProof", "eventPayload",
  "serviceIdentity", "correlationId",
];
const IDENTITY_FIELDS = ["witnessId", "logId", "registryId", "trustDomain"];
const transportObservedEndpoints = new WeakSet();
const verifiedHeads = new WeakSet();

export class WitnessProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WitnessProtocolError";
    this.code = code;
  }
}

function observeWitnessEndpointTransport({ witnessId, logId, registryId, trustDomain, endpointOrigin }) {
  const identity = Object.freeze({ witnessId, logId, registryId, trustDomain, endpointOrigin });
  transportObservedEndpoints.add(identity);
  return identity;
}

export function isVerifiedWitnessHead(value) {
  return Boolean(value && verifiedHeads.has(value));
}

function fail(code, message) {
  throw new WitnessProtocolError(code, message);
}

function exactKeys(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort(compareJcsPropertyNames);
  const expected = [...fields].sort(compareJcsPropertyNames);
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("NON_CANONICAL_JSON", "Witness JSON numbers must be safe integers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort(compareJcsPropertyNames);
    return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  fail("NON_CANONICAL_JSON", "Witness JSON contains an unsupported value");
}

const utf8 = value => new TextEncoder().encode(value);
const concat = (...parts) => {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

async function sha256(value) {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", value));
}
const hex = value => [...value].map(byte => byte.toString(16).padStart(2, "0")).join("");
function fromHex(value, field) {
  if (typeof value !== "string" || !HEX_256.test(value)) fail("DIGEST_INVALID", field + " must be lowercase SHA-256 hex");
  return Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
}
function decodeBase64Url(value, field, length) {
  if (typeof value !== "string" || !value || !BASE64URL.test(value) || value.length % 4 === 1) {
    fail("BASE64URL_INVALID", field + " is not canonical unpadded Base64URL");
  }
  let raw;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
    raw = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
  } catch {
    fail("BASE64URL_INVALID", field + " is invalid Base64URL");
  }
  const canonical = btoa(String.fromCharCode(...raw)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  if (raw.length !== length || canonical !== value) fail("BASE64URL_INVALID", field + " has an invalid length or encoding");
  return raw;
}
function safeInteger(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum || value > SAFE_INTEGER_MAX) {
    fail("INTEGER_INVALID", field + " is outside the interoperable safe-integer range");
  }
  return value;
}
function parseTimestamp(value) {
  const match = typeof value === "string" &&
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
  if (!match) fail("TIMESTAMP_INVALID", "issuedAt must be a UTC RFC 3339 timestamp");
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const [year, month, day, hour, minute, second] =
    [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59) {
    fail("TIMESTAMP_INVALID", "issuedAt contains an out-of-range calendar component");
  }
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 ||
      calendar.getUTCDate() !== day || calendar.getUTCHours() !== hour ||
      calendar.getUTCMinutes() !== minute || calendar.getUTCSeconds() !== second) {
    fail("TIMESTAMP_INVALID", "issuedAt is not a real UTC calendar timestamp");
  }
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) fail("TIMESTAMP_INVALID", "issuedAt is malformed");
  return epoch;
}

async function nodeHash(left, right) {
  return sha256(concat(new Uint8Array([1]), left, right));
}

export async function verifyMerkleInclusion(leafHash, leafIndex, treeSize, auditPath, expectedRoot) {
  if (!Number.isSafeInteger(treeSize) || treeSize < 1 || !Number.isSafeInteger(leafIndex) ||
      leafIndex < 0 || leafIndex >= treeSize || !Array.isArray(auditPath)) return false;
  let fn = leafIndex, sn = treeSize - 1, value = leafHash;
  for (const sibling of auditPath) {
    if (fn & 1 || fn === sn) {
      value = await nodeHash(sibling, value);
      while (fn !== 0 && (fn & 1) === 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
    } else {
      value = await nodeHash(value, sibling);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && hex(value) === hex(expectedRoot);
}

export async function verifyMerkleConsistency(oldSize, newSize, oldRoot, newRoot, proof) {
  const emptyRoot = await sha256(new Uint8Array());
  if (oldSize === 0) return hex(oldRoot) === hex(emptyRoot) && proof.length === 0;
  if (oldSize > newSize || newSize === 0) return false;
  if (oldSize === newSize) return hex(oldRoot) === hex(newRoot) && proof.length === 0;
  if (proof.length === 0) return false;
  let fn = oldSize - 1, sn = newSize - 1;
  while (fn & 1) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
  let first, second, offset;
  if (fn === 0) { first = oldRoot; second = oldRoot; offset = 0; }
  else { first = proof[0]; second = proof[0]; offset = 1; }
  for (const item of proof.slice(offset)) {
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      first = await nodeHash(item, first);
      second = await nodeHash(item, second);
      while (fn !== 0 && (fn & 1) === 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
    } else {
      second = await nodeHash(second, item);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return hex(first) === hex(oldRoot) && hex(second) === hex(newRoot) && sn === 0;
}

function parseHashList(value, field) {
  if (!Array.isArray(value) || value.length > 64) fail("MERKLE_PROOF_INVALID", field + " must be a bounded hash array");
  return value.map(item => fromHex(item, field + " member"));
}


function validateEventHistory(payload, checkpointSequence, checkpointRevision, scope) {
  if (!exactKeys(payload, ["events"]) || !Array.isArray(payload.events) ||
      payload.events.length < 1 || payload.events.length > 4096 ||
      payload.events.length !== checkpointSequence) {
    fail("EVENT_HISTORY_INVALID", "eventPayload must contain the complete bounded events array");
  }
  const rotationFields = [
    "protocol", "registryId", "trustDomain", "revision", "payloadDigest",
    "requestId", "predecessorCheckpointDigest", "predecessorWitnessSequence",
    "rootKeyId", "nextRootKeyId", "activationRevision", "rotationProofDigest",
    "adminAuthorizationDigest", "policyId",
  ];
  let previousRevision = 0;
  payload.events.forEach((event, index) => {
    if (!exactKeys(event, ["sequence", "revision", "eventType", "payload"])) {
      fail("EVENT_HISTORY_INVALID", "event entry has missing or unknown fields");
    }
    const sequence = safeInteger(event.sequence, "event sequence", 1);
    const revision = safeInteger(event.revision, "event revision", 0);
    if (sequence !== index + 1 || revision < previousRevision || revision > checkpointRevision ||
        typeof event.eventType !== "string" || !event.eventType ||
        !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
      fail("EVENT_HISTORY_INVALID", "event sequence has a gap or event revision/scope is invalid");
    }
    if (event.eventType === "REGISTRY_EVENT") {
      const item = event.payload;
      if (!exactKeys(item, ["protocol", "registryId", "trustDomain", "revision", "payloadDigest"]) ||
          item.protocol !== scope[0] || item.registryId !== scope[1] ||
          item.trustDomain !== scope[2] || item.revision !== revision ||
          typeof item.payloadDigest !== "string" || !HEX_256.test(item.payloadDigest)) {
        fail("EVENT_HISTORY_INVALID", "REGISTRY_EVENT payload violates scope or revision invariants");
      }
    } else if (event.eventType === "ROOT_KEY_ROTATED") {
      const item = event.payload;
      if (!exactKeys(item, rotationFields) ||
          item.protocol !== scope[0] || item.registryId !== scope[1] ||
          item.trustDomain !== scope[2] || item.revision !== revision ||
          item.predecessorWitnessSequence !== sequence - 1 ||
          !Number.isSafeInteger(item.activationRevision) || item.activationRevision <= revision ||
          typeof item.rootKeyId !== "string" || !item.rootKeyId ||
          typeof item.nextRootKeyId !== "string" || !item.nextRootKeyId ||
          item.rootKeyId === item.nextRootKeyId ||
          typeof item.requestId !== "string" || !item.requestId ||
          typeof item.policyId !== "string" || !item.policyId) {
        fail("EVENT_HISTORY_INVALID", "ROOT_KEY_ROTATED payload violates scope or transition invariants");
      }
      for (const field of ["payloadDigest", "predecessorCheckpointDigest", "rotationProofDigest", "adminAuthorizationDigest"]) {
        if (typeof item[field] !== "string" || !HEX_256.test(item[field])) {
          fail("EVENT_HISTORY_INVALID", "ROOT_KEY_ROTATED " + field + " is malformed");
        }
      }
    } else {
      fail("EVENT_HISTORY_INVALID", "unsupported event type in Witness history");
    }
    previousRevision = revision;
  });
  if (payload.events[payload.events.length - 1].revision !== checkpointRevision) {
    fail("EVENT_HISTORY_INVALID", "last event revision does not match signed checkpoint revision");
  }
  const bytes = utf8(canonicalJson(payload));
  if (bytes.byteLength > 128 * 1024) fail("EVENT_HISTORY_INVALID", "event history exceeds the v1 payload size bound");
  return bytes;
}

function validatePolicy(policy) {
  const scope = [policy?.protocol, policy?.registryId, policy?.trustDomain, policy?.witnessId, policy?.logId];
  if (scope.some(value => typeof value !== "string" || !value || value.trim() !== value)) {
    fail("TRUST_POLICY_INVALID", "Witness trust scope is malformed");
  }
  if (policy.protocolVersion !== 1 || !policy.signingKeys || typeof policy.signingKeys !== "object" ||
      Object.keys(policy.signingKeys).length === 0 ||
      !Number.isSafeInteger(policy.maxCheckpointAgeSeconds) || policy.maxCheckpointAgeSeconds < 1 ||
      !Number.isSafeInteger(policy.maxFutureSkewSeconds) || policy.maxFutureSkewSeconds < 0) {
    fail("TRUST_POLICY_INVALID", "Witness trust policy is malformed");
  }
  if (typeof policy.endpointUrl !== "string" || !policy.endpointUrl) {
    fail("TRUST_POLICY_INVALID", "an exact HTTPS Witness endpoint URL must be pinned");
  }
  let endpoint;
  try { endpoint = new URL(policy.endpointUrl); } catch { fail("TRUST_POLICY_INVALID", "pinned Witness endpoint URL is invalid"); }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.href !== policy.endpointUrl) {
    fail("TRUST_POLICY_INVALID", "Witness endpoint must be a canonical HTTPS URL without credentials, query or fragment");
  }
  return scope;
}


export async function fetchWitnessProof(endpointUrl, trustPolicy) {
  validatePolicy(trustPolicy);
  if (endpointUrl !== trustPolicy.endpointUrl) {
    fail("WITNESS_IDENTITY_MISMATCH", "requested Witness endpoint differs from the pinned endpoint URL");
  }
  if (typeof globalThis.fetch !== "function" || typeof globalThis.AbortSignal?.timeout !== "function") {
    fail("WITNESS_TRANSPORT_UNAVAILABLE", "bounded HTTPS fetch is unavailable");
  }
  let response;
  try {
    response = await globalThis.fetch(endpointUrl, {
      method: "GET", redirect: "error", cache: "no-store",
      credentials: "omit", headers: { accept: "application/json" },
      signal: globalThis.AbortSignal.timeout(10_000),
    });
  } catch {
    fail("WITNESS_TRANSPORT_UNAVAILABLE", "pinned Witness HTTPS request failed or timed out");
  }
  if (!response || response.ok !== true || response.url !== endpointUrl) {
    fail("WITNESS_TRANSPORT_UNAVAILABLE", "Witness endpoint returned an error or changed URL");
  }
  const contentType = response.headers?.get?.("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    fail("WITNESS_TRANSPORT_INVALID", "Witness endpoint did not return application/json");
  }
  const contentLength = response.headers?.get?.("content-length");
  if (contentLength && Number(contentLength) > 256 * 1024) {
    fail("WITNESS_TRANSPORT_INVALID", "Witness response exceeds the transport size bound");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    fail("WITNESS_TRANSPORT_INVALID", "Witness response streaming body is unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > 256 * 1024) {
        await reader.cancel();
        fail("WITNESS_TRANSPORT_INVALID", "Witness response exceeds the transport size bound");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WitnessProtocolError) throw error;
    fail("WITNESS_TRANSPORT_UNAVAILABLE", "Witness response stream failed or timed out");
  }
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(concat(...chunks));
  } catch {
    fail("WITNESS_TRANSPORT_INVALID", "Witness response is not valid UTF-8");
  }
  let envelope;
  try { envelope = JSON.parse(raw); } catch {
    fail("WITNESS_TRANSPORT_INVALID", "Witness response is not valid JSON");
  }
  if (canonicalJson(envelope) !== raw) {
    fail("WITNESS_TRANSPORT_INVALID", "Witness response is not canonical JSON or contains duplicate members");
  }
  // fetch() performs standard TLS CA-chain and hostname validation; this token
  // represents that endpoint identity, not a certificate/SPKI fingerprint pin.
  const endpointOrigin = new URL(endpointUrl).origin;
  const transportObservedEndpoint = observeWitnessEndpointTransport({
    witnessId: trustPolicy.witnessId, logId: trustPolicy.logId,
    registryId: trustPolicy.registryId, trustDomain: trustPolicy.trustDomain,
    endpointOrigin,
  });
  return Object.freeze({ envelope, transportObservedEndpoint });
}

export async function verifyWitnessProof(envelope, trustPolicy, anchorStore, {
  transportObservedEndpoint, now = new Date(),
} = {}) {
  const scope = validatePolicy(trustPolicy);
  if (!anchorStore || typeof anchorStore.readAnchor !== "function" ||
      typeof anchorStore.compareAndSwap !== "function") {
    fail("ANCHOR_UNAVAILABLE", "an external CAS anchor store is required");
  }
  if (!transportObservedEndpoint || !transportObservedEndpoints.has(transportObservedEndpoint) ||
      transportObservedEndpoint.witnessId !== scope[3] ||
      transportObservedEndpoint.logId !== scope[4] ||
      transportObservedEndpoint.registryId !== scope[1] ||
      transportObservedEndpoint.trustDomain !== scope[2] ||
      transportObservedEndpoint.endpointOrigin !== new URL(trustPolicy.endpointUrl).origin) {
    fail("WITNESS_IDENTITY_MISMATCH", "Witness TLS identity is not authenticated for the pinned scope");
  }
  if (!exactKeys(envelope, ENVELOPE_FIELDS)) fail("ENVELOPE_SCHEMA_INVALID", "Witness proof envelope has missing or unknown fields");
  const checkpoint = envelope.checkpoint;
  if (!exactKeys(checkpoint, CHECKPOINT_FIELDS)) fail("CHECKPOINT_SCHEMA_INVALID", "signed checkpoint has missing or unknown fields");
  if (typeof envelope.correlationId !== "string" || !envelope.correlationId) fail("ENVELOPE_SCHEMA_INVALID", "provider correlationId is required");
  if (!exactKeys(envelope.serviceIdentity, IDENTITY_FIELDS) ||
      envelope.serviceIdentity.witnessId !== scope[3] ||
      envelope.serviceIdentity.logId !== scope[4] ||
      envelope.serviceIdentity.registryId !== scope[1] ||
      envelope.serviceIdentity.trustDomain !== scope[2]) {
    fail("WITNESS_IDENTITY_MISMATCH", "proof envelope identity differs from authenticated TLS identity");
  }
  const checkpointScope = [
    checkpoint.protocol, checkpoint.registryId, checkpoint.trustDomain,
    checkpoint.witnessId, checkpoint.logId,
  ];
  if (checkpointScope.some((value, index) => value !== [scope[0], scope[1], scope[2], scope[3], scope[4]][index]) ||
      checkpoint.protocolVersion !== trustPolicy.protocolVersion) {
    fail("CHECKPOINT_SCOPE_MISMATCH", "checkpoint identity or protocol version does not match pinned scope");
  }

  const treeSize = safeInteger(checkpoint.treeSize, "treeSize", 1);
  const sequence = safeInteger(checkpoint.sequence, "sequence", 1);
  const revision = safeInteger(checkpoint.revision, "revision", 0);
  const treeRoot = fromHex(checkpoint.treeRootHash, "treeRootHash");
  const payloadDigest = fromHex(checkpoint.payloadDigest, "payloadDigest");
  const previousDigest = fromHex(checkpoint.previousCheckpointDigest, "previousCheckpointDigest");
  const issuedEpoch = parseTimestamp(checkpoint.issuedAt);
  const nowEpoch = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowEpoch)) fail("CLOCK_UNTRUSTED", "verification clock is invalid");
  const age = (nowEpoch - issuedEpoch) / 1000;
  if (age > trustPolicy.maxCheckpointAgeSeconds) fail("CHECKPOINT_STALE", "Witness checkpoint exceeds the maximum accepted age");
  if (age < -trustPolicy.maxFutureSkewSeconds) fail("CHECKPOINT_FUTURE", "Witness checkpoint is too far in the future");

  const signingKey = trustPolicy.signingKeys[checkpoint.signingKeyId];
  if (!signingKey || signingKey.keyId !== checkpoint.signingKeyId) fail("SIGNING_KEY_UNPINNED", "checkpoint signing key is not independently pinned");
  if (signingKey.status !== "ACTIVE" || !(signingKey.publicKey instanceof Uint8Array) ||
      signingKey.publicKey.length !== 32 || !Number.isSafeInteger(signingKey.notBefore) ||
      !Number.isSafeInteger(signingKey.notAfter) || issuedEpoch / 1000 < signingKey.notBefore ||
      issuedEpoch / 1000 >= signingKey.notAfter) {
    fail("SIGNING_KEY_INVALID", "Witness signing key is inactive or outside its validity interval");
  }
  const signature = decodeBase64Url(checkpoint.signature, "checkpoint signature", 64);
  const unsigned = Object.fromEntries(Object.entries(checkpoint).filter(([key]) => key !== "signature"));
  const message = concat(CHECKPOINT_DOMAIN, utf8(canonicalJson(unsigned)));
  let key;
  try {
    key = await globalThis.crypto.subtle.importKey("raw", signingKey.publicKey, { name: "Ed25519" }, false, ["verify"]);
  } catch {
    fail("SIGNING_KEY_INVALID", "Witness Ed25519 public key could not be imported");
  }
  const signatureValid = await globalThis.crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  if (!signatureValid) fail("CHECKPOINT_SIGNATURE_INVALID", "Witness checkpoint signature is invalid");

  let payloadBytes = utf8(canonicalJson(envelope.eventPayload));
  if (hex(await sha256(payloadBytes)) !== hex(payloadDigest)) fail("PAYLOAD_DIGEST_MISMATCH", "event payload digest does not match signed checkpoint");
  payloadBytes = validateEventHistory(envelope.eventPayload, sequence, revision, scope);
  const leafHash = await sha256(concat(new Uint8Array([0]), payloadBytes));
  if (!exactKeys(envelope.inclusionProof, ["leafIndex", "auditPath"])) fail("INCLUSION_PROOF_INVALID", "inclusion proof schema is malformed");
  const leafIndex = safeInteger(envelope.inclusionProof.leafIndex, "leafIndex", 0);
  if (leafIndex !== treeSize - 1) fail("INCLUSION_PROOF_INVALID", "inclusion proof must authenticate the latest checkpoint leaf");
  const auditPath = parseHashList(envelope.inclusionProof.auditPath, "inclusion auditPath");
  if (!(await verifyMerkleInclusion(leafHash, leafIndex, treeSize, auditPath, treeRoot))) {
    fail("INCLUSION_PROOF_INVALID", "event payload is not included in the signed Witness tree");
  }

  const anchor = await anchorStore.readAnchor(scope);
  if (!anchor) fail("ANCHOR_MISSING", "independently provisioned Witness anti-rollback anchor is missing");
  const anchorScope = [anchor.protocol, anchor.registryId, anchor.trustDomain, anchor.witnessId, anchor.logId];
  if (anchorScope.some((value, index) => value !== scope[index]) ||
      !Number.isSafeInteger(anchor.treeSize) || anchor.treeSize < 0 ||
      !Number.isSafeInteger(anchor.sequence) || anchor.sequence < 0 ||
      !Number.isSafeInteger(anchor.revision) || anchor.revision < 0 ||
      typeof anchor.token !== "string" || !anchor.token) {
    fail("ANCHOR_CORRUPT", "external anti-rollback anchor is malformed or out of scope");
  }
  const oldRoot = fromHex(anchor.treeRootHash, "anchor treeRootHash");
  const oldDigest = fromHex(anchor.checkpointDigest, "anchor checkpointDigest");
  const checkpointDigest = hex(await sha256(concat(CHECKPOINT_DOMAIN, utf8(canonicalJson(checkpoint)))));
  if (sequence === anchor.sequence && treeSize === anchor.treeSize) {
    if (checkpointDigest === anchor.checkpointDigest && hex(treeRoot) === anchor.treeRootHash && revision === anchor.revision) {
      const result = Object.freeze({
        protocol: scope[0], registryId: scope[1], trustDomain: scope[2],
        witnessId: scope[3], logId: scope[4], treeSize, treeRootHash: hex(treeRoot),
        sequence, revision, checkpointDigest, payloadDigest: hex(payloadDigest), issuedAt: checkpoint.issuedAt, eventPayloadBytes: payloadBytes,
      });
      verifiedHeads.add(result);
      return result;
    }
    fail("WITNESS_FORK", "same-size Witness head conflicts with the durable anchor");
  }
  if (treeSize <= anchor.treeSize || sequence <= anchor.sequence || revision < anchor.revision) {
    fail("WITNESS_ROLLBACK", "Witness tree, sequence or revision rolled back");
  }
  if (hex(previousDigest) !== hex(oldDigest)) fail("CHECKPOINT_CHAIN_BREAK", "checkpoint does not extend the anchored checkpoint digest");
  if (!exactKeys(envelope.consistencyProof, ["fromTreeSize", "proof"])) fail("CONSISTENCY_PROOF_INVALID", "consistency proof schema is malformed");
  const fromSize = safeInteger(envelope.consistencyProof.fromTreeSize, "fromTreeSize", 0);
  const consistencyProof = parseHashList(envelope.consistencyProof.proof, "consistency proof");
  if (fromSize !== anchor.treeSize ||
      !(await verifyMerkleConsistency(anchor.treeSize, treeSize, oldRoot, treeRoot, consistencyProof))) {
    fail("CONSISTENCY_PROOF_INVALID", "Witness tree is not consistent with the anchored tree head");
  }

  const replacement = Object.freeze({
    protocol: scope[0], registryId: scope[1], trustDomain: scope[2],
    witnessId: scope[3], logId: scope[4], treeSize, treeRootHash: hex(treeRoot),
    sequence, revision, checkpointDigest, issuedAt: checkpoint.issuedAt,
    token: hex(await sha256(utf8(anchor.token + checkpointDigest))),
  });
  let advanced;
  try {
    advanced = await anchorStore.compareAndSwap(scope, anchor.token, replacement);
  } catch {
    fail("ANCHOR_UNAVAILABLE", "external anti-rollback anchor CAS failed");
  }
  if (advanced !== true) fail("ANCHOR_CAS_CONFLICT", "external anti-rollback anchor changed concurrently; reread and reverify");
  const result = Object.freeze({
    protocol: scope[0], registryId: scope[1], trustDomain: scope[2],
    witnessId: scope[3], logId: scope[4], treeSize, treeRootHash: hex(treeRoot),
    sequence, revision, checkpointDigest, payloadDigest: hex(payloadDigest), issuedAt: checkpoint.issuedAt,
    eventPayloadBytes: payloadBytes,
  });
  verifiedHeads.add(result);
  return result;
}

export const WITNESS_CHECKPOINT_DOMAIN = CHECKPOINT_DOMAIN;
