import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_EVIDENCE_LIFETIME_MS = 300_000;
const CLOCK_SKEW_MS = 30_000;
const MAX_KEY_SET_BYTES = 4096;
const MAX_KEYS = 4;
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const EVIDENCE_AUDIENCE = "orchestrator-ledger";
const EVIDENCE_OPERATION = "reconcileExpiredLease";
const EVIDENCE_FIELDS = [
  "audience", "evidenceId", "expiresAt", "issuedAt", "issuer", "operation",
  "previousOwnerId", "priorGeneration", "projectId", "signature", "taskId", "tenantId",
];

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function decodeBase64Url(value, maxBytes) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid reconciliation signature encoding.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (decoded.byteLength > maxBytes || encodeBase64Url(decoded) !== value) {
    throw new TypeError("Non-canonical reconciliation signature encoding.");
  }
  return decoded;
}

const MAX_JSON_NESTING = 16;

function isJsonWhitespaceCode(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipJsonWhitespace(source, cursor) {
  while (cursor < source.length && isJsonWhitespaceCode(source.charCodeAt(cursor))) {
    cursor += 1;
  }
  return cursor;
}

function readJsonString(source, cursor) {
  if (source[cursor] !== '"') throw new TypeError("Invalid JSON string.");
  const start = cursor;
  cursor += 1;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "\\") {
      if (cursor + 1 >= source.length) throw new TypeError("Invalid JSON escape.");
      cursor += 2;
      continue;
    }
    if (character === '"') {
      return {
        value: JSON.parse(source.slice(start, cursor + 1)),
        next: cursor + 1,
      };
    }
    if (source.charCodeAt(cursor) < 0x20) {
      throw new TypeError("Invalid JSON string.");
    }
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
  if (depth > MAX_JSON_NESTING) {
    throw new TypeError("JSON nesting limit exceeded.");
  }
  cursor = skipJsonWhitespace(source, cursor);
  const marker = source[cursor];

  if (marker === '"') {
    return readJsonString(source, cursor).next;
  }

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
  while (cursor < source.length && !isJsonValueDelimiter(source, cursor)) {
    cursor += 1;
  }
  if (cursor === start) throw new TypeError("Invalid JSON value.");
  return cursor;
}

function parseJsonWithUniqueObjectKeys(source) {
  const end = scanUniqueJsonValue(source, 0, 0);
  if (skipJsonWhitespace(source, end) !== source.length) {
    throw new TypeError("Unexpected trailing JSON content.");
  }
  return JSON.parse(source);
}
function parsePublicKeySet(keySet) {
  if (typeof keySet !== "string" || keySet.length > MAX_KEY_SET_BYTES) {
    throw new TypeError("Reconciliation public key set unavailable.");
  }
  const keys = parseJsonWithUniqueObjectKeys(keySet);
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new TypeError("Invalid reconciliation public key set.");
  }
  const kids = Object.keys(keys);
  if (kids.length < 1 || kids.length > MAX_KEYS || kids.some(kid => !KID.test(kid))) {
    throw new TypeError("Invalid reconciliation public key identifiers.");
  }

  const publicKeys = [];
  for (const kid of kids) {
    const entry = keys[kid];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("Invalid reconciliation public key entry.");
    }
    const fields = Object.keys(entry).sort();
    if (fields.length !== 2 || fields[0] !== "issuer" || fields[1] !== "publicKey" ||
        typeof entry.issuer !== "string" || !ID.test(entry.issuer)) {
      throw new TypeError("Invalid reconciliation public key entry.");
    }
    const publicKey = decodeBase64Url(entry.publicKey, PUBLIC_KEY_BYTES);
    if (publicKey.byteLength !== PUBLIC_KEY_BYTES) {
      throw new TypeError("Invalid Ed25519 public key length.");
    }
    publicKeys.push(encodeBase64Url(publicKey));
  }
  if (new Set(publicKeys).size !== publicKeys.length) {
    throw new TypeError("Reconciliation KIDs must use distinct public keys.");
  }
  return keys;
}

function allowedIssuers(value) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new TypeError("Issuer policy unavailable.");
  }
  const issuers = parseJsonWithUniqueObjectKeys(value);
  if (!Array.isArray(issuers) || issuers.length < 1 || issuers.length > 16 ||
      issuers.some(issuer => typeof issuer !== "string" || !ID.test(issuer)) ||
      new Set(issuers).size !== issuers.length) {
    throw new TypeError("Invalid issuer policy.");
  }
  return new Set(issuers);
}

function loadPublicKey(keySet, kid, expectedIssuer) {
  if (!KID.test(kid)) throw new TypeError("Reconciliation public key unavailable.");
  const entry = parsePublicKeySet(keySet)[kid];
  if (!entry || entry.issuer !== expectedIssuer) {
    throw new TypeError("Reconciliation public key is not authorized for this issuer.");
  }
  return decodeBase64Url(entry.publicKey, PUBLIC_KEY_BYTES);
}

export function validateReconciliationEvidenceConfig(keySet, issuerPolicy) {
  try {
    const keys = parsePublicKeySet(keySet);
    const issuers = allowedIssuers(issuerPolicy);
    if (Object.values(keys).some(entry => !issuers.has(entry.issuer))) return false;
    return true;
  } catch {
    return false;
  }
}

export function isReconciliationEvidenceTimeValidAt(evidence, nowMs) {
  return Boolean(
    evidence &&
    Number.isSafeInteger(nowMs) && nowMs >= 1 &&
    Number.isSafeInteger(evidence.issuedAt) &&
    Number.isSafeInteger(evidence.expiresAt) &&
    evidence.expiresAt > evidence.issuedAt &&
    evidence.issuedAt <= nowMs + CLOCK_SKEW_MS &&
    evidence.expiresAt > nowMs
  );
}

export async function verifyReconciliationEvidence(keySet, issuerPolicy, evidence, expected) {
  try {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
        !expected || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        typeof expected.tenantId !== "string" || !ID.test(expected.tenantId) ||
        typeof expected.projectId !== "string" || !ID.test(expected.projectId)) {
      throw new TypeError("Invalid reconciliation evidence context.");
    }
    const keys = Object.keys(evidence).sort();
    const expectedKeys = [...EVIDENCE_FIELDS].sort();
    if (keys.length !== expectedKeys.length ||
        keys.some((key, index) => key !== expectedKeys[index])) {
      throw new TypeError("Unexpected reconciliation evidence fields.");
    }

    const {
      audience, taskId, tenantId, projectId, operation, previousOwnerId, priorGeneration,
      evidenceId, issuer, issuedAt, expiresAt, signature,
    } = evidence;
    if (typeof taskId !== "string" || !ID.test(taskId) ||
        (expected.taskId !== undefined && taskId !== expected.taskId) ||
        tenantId !== expected.tenantId || projectId !== expected.projectId ||
        audience !== EVIDENCE_AUDIENCE || operation !== EVIDENCE_OPERATION ||
        typeof previousOwnerId !== "string" || !ID.test(previousOwnerId) ||
        !Number.isSafeInteger(priorGeneration) || priorGeneration < 1 ||
        typeof evidenceId !== "string" || evidenceId.length < 16 || !ID.test(evidenceId) ||
        typeof issuer !== "string" || !ID.test(issuer) ||
        !Number.isSafeInteger(issuedAt) || issuedAt < 1 ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt ||
        expiresAt - issuedAt > MAX_EVIDENCE_LIFETIME_MS ||
        issuedAt > expected.nowMs + CLOCK_SKEW_MS ||
        expiresAt <= expected.nowMs ||
        typeof signature !== "string" || signature.length > 256) {
      throw new TypeError("Invalid reconciliation evidence claims.");
    }
    if (!allowedIssuers(issuerPolicy).has(issuer)) {
      throw new TypeError("Unauthorized reconciliation issuer.");
    }

    const parts = signature.split(".");
    if (parts.length !== 3 || parts[0] !== "v2" || !KID.test(parts[1])) {
      throw new TypeError("Invalid reconciliation signature format.");
    }
    const rawPublicKey = loadPublicKey(keySet, parts[1], issuer);
    const signedClaims = {
      v: 2, audience, taskId, tenantId, projectId, operation, previousOwnerId, priorGeneration,
      evidenceId, issuer, issuedAt, expiresAt,
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
    const signingInput = "v2." + parts[1] + "." + payload;
    const supplied = decodeBase64Url(parts[2], SIGNATURE_BYTES);
    if (supplied.byteLength !== SIGNATURE_BYTES) {
      throw new TypeError("Invalid Ed25519 reconciliation signature length.");
    }
    const publicKey = await crypto.subtle.importKey(
      "raw", rawPublicKey, { name: "Ed25519" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, supplied, new TextEncoder().encode(signingInput),
    );
    if (!valid) throw new TypeError("Invalid Ed25519 reconciliation signature.");

    return Object.freeze({
      audience, taskId, tenantId, projectId, operation, previousOwnerId, priorGeneration,
      evidenceId, issuer, issuedAt, expiresAt, kid: parts[1],
    });
  } catch {
    return null;
  }
}
