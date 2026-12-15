const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HEX_256 = /^[a-f0-9]{64}$/;

function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("payload contains an invalid Unicode surrogate sequence.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("payload contains an invalid Unicode surrogate sequence.");
    }
  }
}

function compareJcsPropertyNames(left, right) {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

export function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("payload contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    // RFC 8785 orders property names by UTF-16 code units; localeCompare is locale-sensitive and non-compliant.
    const keys = Object.keys(value).sort(compareJcsPropertyNames);
    for (const key of keys) assertWellFormedUnicode(key);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError("payload contains an unsupported JSON value.");
}

export function decodeCanonicalBase64Url(segment, label) {
  if (typeof segment !== "string" || !BASE64URL.test(segment) || segment.length % 4 === 1) {
    throw new TypeError(`${label} must use canonical unpadded base64url.`);
  }
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new TypeError(`${label} base64url is malformed.`);
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  let canonical = "";
  for (const byte of bytes) canonical += String.fromCharCode(byte);
  const encoded = btoa(canonical).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  if (encoded !== segment) throw new TypeError(`${label} base64url is not canonical.`);
  return bytes;
}

const SIGNATURE_DOMAIN = new TextEncoder().encode("MB-SECURITY-GATE-MBTG1\0");

export function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

/**
 * Verifies only the Ed25519 signature over the AT-03B mbtg1 signing input.
 * The caller must obtain publicKeyRaw from a separately trusted, purpose-
 * scoped registry. This function does not establish key trust or authorize.
 */
export async function verifyMbtg1EnvelopeSignature(envelope, publicKeyRaw) {
  if (typeof envelope !== "string") {
    throw new TypeError("envelope must be a string.");
  }
  const envelopeBytes = new TextEncoder().encode(envelope);
  if (envelopeBytes.byteLength === 0 || envelopeBytes.byteLength > 24 * 1024) {
    throw new TypeError("envelope size is outside the allowed bound.");
  }
  if (!(publicKeyRaw instanceof Uint8Array) || publicKeyRaw.byteLength !== 32) {
    throw new TypeError("Ed25519 public key must be exactly 32 raw bytes.");
  }

  const segments = envelope.split(".");
  if (segments.length !== 4 || segments[0] !== "mbtg1" || !KEY_ID.test(segments[1])) {
    throw new TypeError("envelope must use the four-segment mbtg1 format and a canonical kid.");
  }
  const payloadBytes = decodeCanonicalBase64Url(segments[2], "payload");
  if (payloadBytes.byteLength === 0 || payloadBytes.byteLength > 16 * 1024) {
    throw new TypeError("decoded payload size is outside the allowed bound.");
  }
  const signature = decodeCanonicalBase64Url(segments[3], "signature");
  if (signature.byteLength !== 64) {
    throw new TypeError("Ed25519 signature must be exactly 64 bytes.");
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable.");
  const key = await subtle.importKey("raw", publicKeyRaw, { name: "Ed25519" }, false, ["verify"]);
  const signingInput = concatBytes(
    SIGNATURE_DOMAIN,
    new TextEncoder().encode(segments[1]),
    new Uint8Array([0]),
    payloadBytes,
  );
  return subtle.verify({ name: "Ed25519" }, key, signature, signingInput);
}

/**
 * Checks consistency between the signed mbtg1 payload and durable Security
 * Gate admission fields. This is NOT signature verification or authorization.
 */
export function validateMbtg1LedgerConsistency(envelope, expected) {
  if (typeof envelope !== "string" || new TextEncoder().encode(envelope).byteLength > 24 * 1024) {
    throw new TypeError("envelope must be a string no larger than 24 KiB.");
  }
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new TypeError("expected ledger fields are required.");
  }
  if (typeof expected.correlationId !== "string" || expected.correlationId.length === 0 ||
      expected.correlationId.length > 128 || expected.correlationId.trim() !== expected.correlationId ||
      /[\u0000-\u001f\u007f]/.test(expected.correlationId)) {
    throw new TypeError("expected correlationId must be a non-empty bounded identifier.");
  }
  if (typeof expected.nonceHash !== "string" || !HEX_256.test(expected.nonceHash)) {
    throw new TypeError("expected nonceHash must be 64 lowercase hexadecimal characters.");
  }
  if (!Number.isSafeInteger(expected.expiresAt) || expected.expiresAt <= 0) {
    throw new TypeError("expected expiresAt must be a positive safe integer in milliseconds.");
  }

  const segments = envelope.split(".");
  if (segments.length !== 4 || segments[0] !== "mbtg1" || !KEY_ID.test(segments[1])) {
    throw new TypeError("envelope must use the four-segment mbtg1 format.");
  }
  const signature = decodeCanonicalBase64Url(segments[3], "signature");
  if (signature.byteLength !== 64) throw new TypeError("Ed25519 signature must be exactly 64 bytes.");
  const bytes = decodeCanonicalBase64Url(segments[2], "payload");
  if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1024) {
    throw new TypeError("decoded payload size is outside the allowed bound.");
  }
  let payloadText;
  try {
    payloadText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TypeError("payload must be valid UTF-8.");
  }

  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    throw new TypeError("payload must be valid JSON.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("payload must be a JSON object.");
  }
  if (canonicalJson(payload) !== payloadText) {
    throw new TypeError("payload must use canonical JSON without duplicate keys.");
  }
  if (typeof payload.correlation_id !== "string" || payload.correlation_id.length === 0 ||
      payload.correlation_id.length > 128 || payload.correlation_id.trim() !== payload.correlation_id ||
      /[\u0000-\u001f\u007f]/.test(payload.correlation_id) ||
      payload.correlation_id !== expected.correlationId) {
    throw new TypeError("envelope correlation_id does not match the durable ledger row.");
  }
  if (payload.nonce_hash !== expected.nonceHash || !HEX_256.test(payload.nonce_hash ?? "")) {
    throw new TypeError("envelope nonce_hash does not match the durable ledger row.");
  }
  if (!Number.isSafeInteger(payload.exp) || payload.exp <= 0 ||
      !Number.isSafeInteger(payload.exp * 1000) || payload.exp * 1000 !== expected.expiresAt) {
    throw new TypeError("envelope exp does not match the durable ledger expiry.");
  }

  return Object.freeze({
    keyId: segments[1],
    correlationId: payload.correlation_id,
    nonceHash: payload.nonce_hash,
    expiresAt: payload.exp * 1000,
    signaturePresent: true,
    signatureVerified: false,
  });
}
