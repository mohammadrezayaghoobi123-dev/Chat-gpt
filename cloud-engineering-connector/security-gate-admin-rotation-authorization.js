import { validateRotationStatement } from "./security-gate-rotation-statement.js";
import { isValidatedTrustBundle } from "./security-gate-trust-bundle.js";

const REQUEST_DOMAIN = new TextEncoder().encode("MBREG1-ROOT-ROTATION-REQUEST-v1\0");
const AUTH_DOMAIN = new TextEncoder().encode("MBREG1-ROOT-ROTATION-ADMIN-AUTH-v1\0");
const MAX_AUTHORIZATION_BYTES = 16 * 1024;
const INTENT_FIELDS = [
  "version", "protocol", "registry_id", "trust_domain", "policy_id", "admin_key_id",
  "old_root_key_id", "new_root_key_id", "activation_revision", "bundle_digest",
  "rotation_statement_digest", "expected_previous_checkpoint_digest",
];
const AUTHORIZATION_FIELDS = [...INTENT_FIELDS, "request_id"];
const HEX_256 = /^[0-9a-f]{64}$/;
const verifiedWitnessHeads = new WeakSet();
const verifiedAdminRotationAuthorizations = new WeakSet();

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort(), wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError("R3 contains malformed Unicode");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new TypeError("R3 contains malformed Unicode");
  }
}
function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") { assertWellFormedUnicode(value); return JSON.stringify(value); }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("R3 numbers must be safe integers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    for (const key of keys) assertWellFormedUnicode(key);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError("R3 canonical JSON contains unsupported data");
}
function assertDigest(value, field) {
  if (typeof value !== "string" || !HEX_256.test(value)) throw new TypeError(`${field} must be 64 lowercase hexadecimal characters`);
  return value;
}
function encodeUtf8(value) { return new TextEncoder().encode(value); }
function concatBytes(...parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function decodeBase64Url(value) {
  if (typeof value !== "string" || !value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("admin signature must be canonical unpadded Base64URL");
  }
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
  let binary;
  try { binary = atob(padded); } catch { throw new TypeError("admin signature is invalid Base64URL"); }
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const canonical = btoa(raw).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  if (bytes.length !== 64 || canonical !== value) throw new TypeError("admin signature has invalid length or encoding");
  return bytes;
}
async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function deriveRotationRequestId(intent) {
  if (!exactKeys(intent, INTENT_FIELDS)) throw new TypeError("rotation intent has missing or unknown fields");
  return sha256Hex(concatBytes(REQUEST_DOMAIN, encodeUtf8(canonicalJson(intent))));
}


export async function verifyWitnessHead(checkpoint, validatedBundle, verifyCheckpoint) {
  if (!isValidatedTrustBundle(validatedBundle)) throw new TypeError("a validated Trust Bundle is required for Witness-head verification");
  if (!checkpoint || typeof checkpoint !== "object" || typeof verifyCheckpoint !== "function") {
    throw new TypeError("a checkpoint and trusted Witness checkpoint verifier are required");
  }
  const checkpointBytes = encodeUtf8(canonicalJson(checkpoint));
  const checkpointSnapshot = JSON.parse(new TextDecoder().decode(checkpointBytes));
  if (checkpointSnapshot.protocol !== validatedBundle.protocol
      || checkpointSnapshot.registryId !== validatedBundle.registryId
      || checkpointSnapshot.trustDomain !== validatedBundle.trustDomain) {
    throw new TypeError("Witness checkpoint scope does not match the validated bundle");
  }
  if (!Number.isSafeInteger(checkpointSnapshot.revision) || checkpointSnapshot.revision < 0
      || !Number.isSafeInteger(checkpointSnapshot.sequence) || checkpointSnapshot.sequence < 0) {
    throw new TypeError("Witness checkpoint revision and sequence must be non-negative safe integers");
  }
  const checkpointDigest = assertDigest(checkpointSnapshot.checkpointDigest, "Witness checkpoint digest");
  const payloadDigest = assertDigest(checkpointSnapshot.payloadDigest, "Witness payload digest");
  if (typeof checkpointSnapshot.rootKeyId !== "string" || !checkpointSnapshot.rootKeyId) throw new TypeError("Witness checkpoint rootKeyId is required");
  const eventType = checkpointSnapshot.eventType ?? null;
  const requestId = checkpointSnapshot.requestId ?? null;
  const nextRootKeyId = checkpointSnapshot.nextRootKeyId ?? null;
  const activationRevision = checkpointSnapshot.activationRevision ?? null;
  const rotationProofDigest = checkpointSnapshot.rotationProofDigest ?? null;
  const adminAuthorizationDigest = checkpointSnapshot.adminAuthorizationDigest ?? null;
  const policyId = checkpointSnapshot.policyId ?? null;
  if (eventType !== null && typeof eventType !== "string") throw new TypeError("Witness checkpoint eventType is malformed");
  if (eventType === "ROOT_KEY_ROTATED") {
    if (typeof requestId !== "string" || !HEX_256.test(requestId)) throw new TypeError("ROOT_KEY_ROTATED checkpoint requestId is malformed");
    if (typeof nextRootKeyId !== "string" || !nextRootKeyId || nextRootKeyId === checkpointSnapshot.rootKeyId) throw new TypeError("ROOT_KEY_ROTATED checkpoint nextRootKeyId is malformed");
    if (!Number.isSafeInteger(activationRevision) || activationRevision <= checkpointSnapshot.revision) throw new TypeError("ROOT_KEY_ROTATED activationRevision must exceed current revision");
    assertDigest(rotationProofDigest, "ROOT_KEY_ROTATED rotationProofDigest");
    assertDigest(adminAuthorizationDigest, "ROOT_KEY_ROTATED adminAuthorizationDigest");
    if (typeof policyId !== "string" || !policyId) throw new TypeError("ROOT_KEY_ROTATED policyId is required");
  }
  let verified = false;
  try { verified = await verifyCheckpoint(checkpointBytes, validatedBundle); }
  catch { throw new TypeError("Witness checkpoint verification failed"); }
  if (verified !== true) throw new TypeError("Witness checkpoint verification failed");
  const head = Object.freeze({
    protocol: validatedBundle.protocol,
    registryId: validatedBundle.registryId,
    trustDomain: validatedBundle.trustDomain,
    revision: checkpointSnapshot.revision,
    sequence: checkpointSnapshot.sequence,
    checkpointDigest,
    rootKeyId: checkpointSnapshot.rootKeyId,
    payloadDigest,
    eventType,
    requestId,
    nextRootKeyId,
    activationRevision,
    rotationProofDigest,
    adminAuthorizationDigest,
    policyId,
  });
  verifiedWitnessHeads.add(head);
  return head;
}

export function isVerifiedWitnessHead(value) { return Boolean(value && verifiedWitnessHeads.has(value)); }

export function isVerifiedAdminRotationAuthorization(value) { return Boolean(value && verifiedAdminRotationAuthorizations.has(value)); }

export async function verifyAdminRotationAuthorization(
  signedRotationStatement, validatedBundle, trustedPolicy, verifiedWitnessHead, signedAuthorization
) {
  const policySnapshot = trustedPolicy && typeof trustedPolicy === "object" ? {
    policyId: trustedPolicy.policyId,
    adminKeyId: trustedPolicy.adminKeyId,
    publicKeyBytes: trustedPolicy.publicKeyBytes instanceof Uint8Array
      ? new Uint8Array(trustedPolicy.publicKeyBytes) : trustedPolicy.publicKeyBytes,
    protocol: trustedPolicy.protocol,
    registryId: trustedPolicy.registryId,
    trustDomain: trustedPolicy.trustDomain,
    enabled: trustedPolicy.enabled,
    revoked: trustedPolicy.revoked,
  } : trustedPolicy;
  const rotation = await validateRotationStatement(signedRotationStatement, validatedBundle);
  if (!policySnapshot || typeof policySnapshot !== "object") throw new TypeError("trusted pinned administrative policy is required");
  if (policySnapshot.enabled !== true || policySnapshot.revoked !== false) {
    throw new TypeError("pinned administrative key is disabled or revoked");
  }
  if (!(policySnapshot.publicKeyBytes instanceof Uint8Array) || policySnapshot.publicKeyBytes.length !== 32) {
    throw new TypeError("pinned administrative Ed25519 public key must be exactly 32 bytes");
  }
  if (policySnapshot.protocol !== validatedBundle.protocol
      || policySnapshot.registryId !== validatedBundle.registryId
      || policySnapshot.trustDomain !== validatedBundle.trustDomain) {
    throw new TypeError("pinned administrative policy scope does not match the validated bundle");
  }
  if (typeof policySnapshot.policyId !== "string" || !policySnapshot.policyId
      || typeof policySnapshot.adminKeyId !== "string" || !policySnapshot.adminKeyId) {
    throw new TypeError("pinned administrative policy identity is malformed");
  }
  if (!verifiedWitnessHead || !verifiedWitnessHeads.has(verifiedWitnessHead)) {
    throw new TypeError("a process-verified Witness head is required");
  }
  if (verifiedWitnessHead.protocol !== validatedBundle.protocol
      || verifiedWitnessHead.registryId !== validatedBundle.registryId
      || verifiedWitnessHead.trustDomain !== validatedBundle.trustDomain) {
    throw new TypeError("verified Witness head scope does not match the validated bundle");
  }
  if (rotation.oldRootKeyId !== verifiedWitnessHead.rootKeyId) {
    throw new TypeError("R2 old root key does not match the active Witness checkpoint root key");
  }
  const currentRevision = verifiedWitnessHead.revision;
  const previousDigest = assertDigest(verifiedWitnessHead.checkpointDigest, "expected previous checkpoint digest");
  if (!exactKeys(signedAuthorization, ["authorization", "signature"])) {
    throw new TypeError("admin authorization envelope has missing or unknown fields");
  }
  const authorization = signedAuthorization.authorization;
  if (!exactKeys(authorization, AUTHORIZATION_FIELDS)) {
    throw new TypeError("admin authorization has missing or unknown fields");
  }
  const activationRevision = authorization.activation_revision;
  if (!Number.isSafeInteger(activationRevision) || activationRevision <= currentRevision || activationRevision <= 0) {
    throw new TypeError("activation revision must be a positive safe integer greater than the current Witness revision");
  }
  const intent = {
    version: 1,
    protocol: validatedBundle.protocol,
    registry_id: validatedBundle.registryId,
    trust_domain: validatedBundle.trustDomain,
    policy_id: policySnapshot.policyId,
    admin_key_id: policySnapshot.adminKeyId,
    old_root_key_id: rotation.oldRootKeyId,
    new_root_key_id: rotation.newRootKeyId,
    activation_revision: activationRevision,
    bundle_digest: assertDigest(validatedBundle.digest, "bundle digest"),
    rotation_statement_digest: assertDigest(rotation.statementDigest, "rotation statement digest"),
    expected_previous_checkpoint_digest: previousDigest,
  };
  const requestId = await deriveRotationRequestId(intent);
  const expectedAuthorization = { ...intent, request_id: requestId };
  if (canonicalJson(authorization) !== canonicalJson(expectedAuthorization)) {
    throw new TypeError("admin authorization fields do not match the reconstructed trusted rotation intent");
  }
  const signature = decodeBase64Url(signedAuthorization.signature);
  const canonicalIntent = encodeUtf8(canonicalJson(intent));
  const canonicalAuthorization = encodeUtf8(canonicalJson(expectedAuthorization));
  if (canonicalAuthorization.length > MAX_AUTHORIZATION_BYTES) throw new TypeError("admin authorization exceeds the configured byte limit");
  const key = await crypto.subtle.importKey("raw", policySnapshot.publicKeyBytes, { name: "Ed25519" }, false, ["verify"]);
  const valid = await crypto.subtle.verify(
    { name: "Ed25519" }, key, signature, concatBytes(AUTH_DOMAIN, canonicalAuthorization)
  );
  if (!valid) throw new TypeError("administrative authorization signature verification failed");
  const authorizationDigest = await sha256Hex(concatBytes(canonicalAuthorization, new Uint8Array([0]), signature));
  const result = Object.freeze({
    requestId,
    policyId: policySnapshot.policyId,
    adminKeyId: policySnapshot.adminKeyId,
    oldRootKeyId: rotation.oldRootKeyId,
    newRootKeyId: rotation.newRootKeyId,
    activationRevision,
    bundleDigest: validatedBundle.digest,
    rotationStatementDigest: rotation.statementDigest,
    expectedPreviousCheckpointDigest: previousDigest,
    authorizationDigest,
    canonicalIntent: new TextDecoder().decode(canonicalIntent),
    canonicalAuthorization: new TextDecoder().decode(canonicalAuthorization),
  });
  verifiedAdminRotationAuthorizations.add(result);
  return result;
}

export async function parseAdminRotationAuthorizationJson(
  raw, signedRotationStatement, validatedBundle, trustedPolicy, verifiedWitnessHead, { maxDepth = 32 } = {}
) {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 128) throw new TypeError("admin authorization JSON depth limit is invalid");
  let source, byteLength;
  if (typeof raw === "string") {
    source = raw;
    byteLength = encodeUtf8(source).length;
  } else if (raw instanceof Uint8Array) {
    byteLength = raw.byteLength;
    try { source = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new TypeError("admin authorization JSON is not valid UTF-8"); }
  } else {
    throw new TypeError("admin authorization JSON must be bytes or text");
  }
  if (byteLength > MAX_AUTHORIZATION_BYTES) throw new TypeError("admin authorization JSON exceeds the configured byte limit");
  let depth = 0, inString = false, escaped = false;
  for (const char of source) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      depth += 1;
      if (depth > maxDepth) throw new TypeError("admin authorization JSON exceeds the nesting limit");
    } else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth < 0) throw new TypeError("admin authorization JSON has invalid structure");
    }
  }
  if (inString || depth !== 0) throw new TypeError("admin authorization JSON has invalid structure");
  // parseStrictJson from the existing Trust Bundle module is not exported.
  // The JSON.parse boundary is retained here only after an independent
  // duplicate-member scanner rejects duplicate decoded object keys.
  const parsed = parseJsonRejectingDuplicates(source);
  return verifyAdminRotationAuthorization(
    signedRotationStatement, validatedBundle, trustedPolicy, verifiedWitnessHead, parsed
  );
}

function parseJsonRejectingDuplicates(source) {
  let index = 0;
  function ws() { while (/\s/.test(source[index] || "")) index += 1; }
  function string() {
    const start = index++;
    let escaped = false;
    while (index < source.length) {
      const ch = source[index++];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') return JSON.parse(source.slice(start, index));
    }
    throw new TypeError("admin authorization JSON has invalid string");
  }
  function value() {
    ws();
    if (source[index] === "{") {
      index++; ws(); const keys = new Set();
      if (source[index] === "}") { index++; return; }
      while (true) {
        ws();
        if (source[index] !== '"') throw new TypeError("admin authorization JSON object key is invalid");
        const key = string();
        if (keys.has(key)) throw new TypeError(`duplicate JSON object member: ${key}`);
        keys.add(key); ws();
        if (source[index++] !== ":") throw new TypeError("admin authorization JSON object separator is invalid");
        value(); ws();
        const ch = source[index++];
        if (ch === "}") return;
        if (ch !== ",") throw new TypeError("admin authorization JSON object delimiter is invalid");
      }
    }
    if (source[index] === "[") {
      index++; ws();
      if (source[index] === "]") { index++; return; }
      while (true) {
        value(); ws();
        const ch = source[index++];
        if (ch === "]") return;
        if (ch !== ",") throw new TypeError("admin authorization JSON array delimiter is invalid");
      }
    }
    if (source[index] === '"') { string(); return; }
    const match = source.slice(index).match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (!match) throw new TypeError("admin authorization JSON value is invalid");
    index += match[0].length;
  }
  value(); ws();
  if (index !== source.length) throw new TypeError("admin authorization JSON has trailing data");
  return JSON.parse(source);
}
