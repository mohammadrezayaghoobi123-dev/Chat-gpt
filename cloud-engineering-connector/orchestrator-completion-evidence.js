import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_LIFETIME_MS = 300_000;
const CLOCK_SKEW_MS = 30_000;
const MAX_KEY_SET_BYTES = 4096;
const MAX_KEYS = 4;
const MAX_SIGNATURE_TOKEN_LENGTH = 4096;
const CLAIM_FIELDS = [
  "audience", "evidenceId", "expiresAt", "issuedAt", "issuer", "projectId",
  "purpose", "reviewRequestId", "source", "taskId", "tenantId",
];

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function decodeBase64Url(value, maxBytes) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url encoding.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (decoded.byteLength > maxBytes || encodeBase64Url(decoded) !== value) {
    throw new TypeError("Non-canonical base64url encoding.");
  }
  return decoded;
}

const MAX_JSON_NESTING = 16;

function isJsonWhitespaceCode(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipJsonWhitespace(source, cursor) {
  while (cursor < source.length && isJsonWhitespaceCode(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function readJsonString(source, cursor) {
  if (source[cursor] !== '"') throw new TypeError("Invalid JSON string.");
  const start = cursor++;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\\") {
      if (cursor + 1 >= source.length) throw new TypeError("Invalid JSON escape.");
      cursor += 2;
      continue;
    }
    if (character === '"') {
      return { value: JSON.parse(source.slice(start, cursor + 1)), next: cursor + 1 };
    }
    if (source.charCodeAt(cursor) < 0x20) throw new TypeError("Invalid JSON string.");
    cursor += 1;
  }
  throw new TypeError("Unterminated JSON string.");
}

function isJsonValueDelimiter(source, cursor) {
  if (cursor >= source.length) return true;
  const character = source[cursor];
  return isJsonWhitespaceCode(source.charCodeAt(cursor)) ||
    character === "," || character === "}" || character === "]";
}

function scanUniqueJsonValue(source, cursor, depth) {
  if (depth > MAX_JSON_NESTING) throw new TypeError("JSON nesting limit exceeded.");
  cursor = skipJsonWhitespace(source, cursor);
  const marker = source[cursor];
  if (marker === '"') return readJsonString(source, cursor).next;
  if (marker === "{") {
    cursor = skipJsonWhitespace(source, cursor + 1);
    const names = new Set();
    if (source[cursor] === "}") return cursor + 1;
    while (cursor < source.length) {
      if (source[cursor] !== '"') throw new TypeError("Invalid JSON object key.");
      const key = readJsonString(source, cursor);
      if (names.has(key.value)) throw new TypeError("Duplicate JSON object key.");
      names.add(key.value);
      cursor = skipJsonWhitespace(source, key.next);
      if (source[cursor] !== ":") throw new TypeError("Invalid JSON object member.");
      cursor = scanUniqueJsonValue(source, cursor + 1, depth + 1);
      cursor = skipJsonWhitespace(source, cursor);
      if (source[cursor] === "}") return cursor + 1;
      if (source[cursor] !== ",") throw new TypeError("Invalid JSON object delimiter.");
      cursor = skipJsonWhitespace(source, cursor + 1);
    }
    throw new TypeError("Unterminated JSON object.");
  }
  if (marker === "[") {
    cursor = skipJsonWhitespace(source, cursor + 1);
    if (source[cursor] === "]") return cursor + 1;
    while (cursor < source.length) {
      cursor = scanUniqueJsonValue(source, cursor, depth + 1);
      cursor = skipJsonWhitespace(source, cursor);
      if (source[cursor] === "]") return cursor + 1;
      if (source[cursor] !== ",") throw new TypeError("Invalid JSON array delimiter.");
      cursor = skipJsonWhitespace(source, cursor + 1);
    }
    throw new TypeError("Unterminated JSON array.");
  }
  const start = cursor;
  while (cursor < source.length && !isJsonValueDelimiter(source, cursor)) cursor += 1;
  if (cursor === start) throw new TypeError("Invalid JSON value.");
  return cursor;
}

function parseUniqueJson(source) {
  if (typeof source !== "string" || source.length > MAX_KEY_SET_BYTES) {
    throw new TypeError("Invalid key-set encoding.");
  }
  const end = scanUniqueJsonValue(source, 0, 0);
  if (skipJsonWhitespace(source, end) !== source.length) {
    throw new TypeError("Unexpected trailing JSON content.");
  }
  return JSON.parse(source);
}

function parseKeySet(keySet, issuerPolicy) {
  const keys = parseUniqueJson(keySet);
  const issuers = parseUniqueJson(issuerPolicy);
  if (!keys || typeof keys !== "object" || Array.isArray(keys) ||
      !Array.isArray(issuers) || issuers.length < 1 || issuers.length > 16 ||
      issuers.some(issuer => typeof issuer !== "string" || !ID.test(issuer)) ||
      new Set(issuers).size !== issuers.length) {
    throw new TypeError("Invalid completion evidence trust policy.");
  }
  const kids = Object.keys(keys);
  if (kids.length < 1 || kids.length > MAX_KEYS) throw new TypeError("Invalid completion evidence key set.");
  const publicKeys = [];
  for (const kid of kids) {
    const entry = keys[kid];
    if (!KID.test(kid) || !entry || typeof entry !== "object" || Array.isArray(entry) ||
        Object.keys(entry).sort().join(",") !== "issuer,publicKey" ||
        typeof entry.issuer !== "string" || !issuers.includes(entry.issuer)) {
      throw new TypeError("Invalid completion evidence key entry.");
    }
    const raw = decodeBase64Url(entry.publicKey, 32);
    if (raw.byteLength !== 32) throw new TypeError("Invalid Ed25519 public key length.");
    publicKeys.push(encodeBase64Url(raw));
  }
  if (new Set(publicKeys).size !== publicKeys.length) throw new TypeError("Duplicate completion evidence public key.");
  return keys;
}

function exactKeys(value, expected) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

export async function verifyCompletionEvidence(keySet, issuerPolicy, evidence, expected) {
  try {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
        !expected || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !["tenantId", "projectId", "taskId", "reviewRequestId"].every(
          key => typeof expected[key] === "string" && ID.test(expected[key]),
        ) ||
        !exactKeys(evidence, [...CLAIM_FIELDS, "signature"])) {
      throw new TypeError("Invalid completion evidence context.");
    }
    const {
      purpose, audience, tenantId, projectId, taskId, reviewRequestId, evidenceId,
      source, issuer, issuedAt, expiresAt, signature,
    } = evidence;
    if (purpose !== "completion-evidence" ||
        audience !== "orchestrator-ledger-completion-review" ||
        tenantId !== expected.tenantId || projectId !== expected.projectId ||
        taskId !== expected.taskId || reviewRequestId !== expected.reviewRequestId ||
        typeof evidenceId !== "string" || !ID.test(evidenceId) ||
        !source || typeof source !== "object" || Array.isArray(source) ||
        !exactKeys(source, ["locator", "contentDigest"]) ||
        typeof source.locator !== "string" || source.locator.length < 8 ||
        source.locator.length > 2048 || !DIGEST.test(source.contentDigest) ||
        typeof issuer !== "string" || !ID.test(issuer) ||
        !Number.isSafeInteger(issuedAt) || issuedAt < 1 ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt ||
        expiresAt - issuedAt > MAX_LIFETIME_MS ||
        issuedAt > expected.nowMs + CLOCK_SKEW_MS || expiresAt <= expected.nowMs ||
        typeof signature !== "string" || signature.length > MAX_SIGNATURE_TOKEN_LENGTH) {
      throw new TypeError("Invalid completion evidence claims.");
    }
    const keys = parseKeySet(keySet, issuerPolicy);
    const parts = signature.split(".");
    if (parts.length !== 4 || parts[0] !== "v1" || !KID.test(parts[1])) {
      throw new TypeError("Invalid completion evidence signature format.");
    }
    const entry = keys[parts[1]];
    if (!entry || entry.issuer !== issuer) throw new TypeError("Unauthorized completion evidence issuer.");
    const publicBytes = decodeBase64Url(entry.publicKey, 32);
    if (publicBytes.byteLength !== 32) throw new TypeError("Invalid Ed25519 public key.");
    const signedClaims = {
      v: 1, purpose, audience, tenantId, projectId, taskId, reviewRequestId,
      evidenceId, source, issuer, issuedAt, expiresAt,
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
    const signingInput = "v1." + parts[1] + "." + payload;
    if (parts[2] !== payload) throw new TypeError("Completion evidence payload mismatch.");
    const signatureBytes = decodeBase64Url(parts[3], 64);
    if (signatureBytes.byteLength !== 64) throw new TypeError("Invalid Ed25519 signature length.");
    const publicKey = await crypto.subtle.importKey("raw", publicBytes, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, signatureBytes, new TextEncoder().encode(signingInput),
    );
    if (!valid) throw new TypeError("Invalid completion evidence signature.");
    return Object.freeze({
      purpose, audience, tenantId, projectId, taskId, reviewRequestId, evidenceId,
      source: Object.freeze({ locator: source.locator, contentDigest: source.contentDigest }),
      issuer, issuedAt, expiresAt, kid: parts[1],
    });
  } catch {
    return null;
  }
}
