import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_EVIDENCE_LIFETIME_MS = 300_000;
const CLOCK_SKEW_MS = 30_000;
const EVIDENCE_FIELDS = [
  "evidenceId", "expiresAt", "issuedAt", "issuer", "priorGeneration",
  "signature", "taskId",
];

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid reconciliation signature.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(decoded) !== value) {
    throw new TypeError("Non-canonical reconciliation signature encoding.");
  }
  return decoded;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function parseKeySet(keySet) {
  if (typeof keySet !== "string" || keySet.length > 4096) {
    throw new TypeError("Reconciliation key unavailable.");
  }
  const keys = JSON.parse(keySet);
  if (!keys || typeof keys !== "object" || Array.isArray(keys) ||
      Object.keys(keys).length < 1 || Object.keys(keys).length > 4 ||
      Object.keys(keys).some(key => {
        if (!KID.test(key)) return true;
        const entry = keys[key];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
        const fields = Object.keys(entry).sort();
        return fields.length !== 2 || fields[0] !== "issuer" || fields[1] !== "secret" ||
          typeof entry.issuer !== "string" || !ID.test(entry.issuer) ||
          typeof entry.secret !== "string" || !/^[a-f0-9]{64,128}$/.test(entry.secret);
      })) {
    throw new TypeError("Invalid reconciliation key set.");
  }
  const entries = Object.values(keys);
  if (new Set(entries.map(entry => entry.secret)).size !== entries.length) {
    throw new TypeError("Reconciliation KIDs must use distinct secrets.");
  }
  return keys;
}

function loadKey(keySet, kid, expectedIssuer) {
  if (!KID.test(kid)) throw new TypeError("Reconciliation key unavailable.");
  const entry = parseKeySet(keySet)[kid];
  if (!entry || entry.issuer !== expectedIssuer) {
    throw new TypeError("Reconciliation key is not authorized for this issuer.");
  }
  return Uint8Array.from(entry.secret.match(/.{2}/g), pair => Number.parseInt(pair, 16));
}

export function validateReconciliationEvidenceConfig(keySet, issuerPolicy) {
  try {
    const keys = parseKeySet(keySet);
    const issuers = allowedIssuers(issuerPolicy);
    if (Object.values(keys).some(entry => !issuers.has(entry.issuer))) return false;
    return true;
  } catch {
    return false;
  }
}

function allowedIssuers(value) {
  if (typeof value !== "string" || value.length > 2048) throw new TypeError("Issuer policy unavailable.");
  const issuers = JSON.parse(value);
  if (!Array.isArray(issuers) || issuers.length < 1 || issuers.length > 16 ||
      issuers.some(issuer => typeof issuer !== "string" || !ID.test(issuer))) {
    throw new TypeError("Invalid issuer policy.");
  }
  return new Set(issuers);
}

export async function verifyReconciliationEvidence(keySet, issuerPolicy, evidence, expected) {
  try {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
        !expected || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) {
      throw new TypeError("Invalid reconciliation evidence.");
    }
    const keys = Object.keys(evidence).sort();
    const expectedKeys = [...EVIDENCE_FIELDS].sort();
    if (keys.length !== expectedKeys.length ||
        keys.some((key, index) => key !== expectedKeys[index])) {
      throw new TypeError("Unexpected reconciliation evidence fields.");
    }

    const {
      taskId, priorGeneration, evidenceId, issuer, issuedAt, expiresAt, signature,
    } = evidence;
    if (typeof taskId !== "string" || !ID.test(taskId) ||
        (expected.taskId !== undefined && taskId !== expected.taskId) ||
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

    if (!allowedIssuers(issuerPolicy).has(issuer)) throw new TypeError("Unauthorized reconciliation issuer.");

    const parts = signature.split(".");
    if (parts.length !== 3 || parts[0] !== "v1" || !KID.test(parts[1])) {
      throw new TypeError("Invalid reconciliation signature format.");
    }
    const keyBytes = loadKey(keySet, parts[1], issuer);
    const signedPayload = {
      v: 1, taskId, priorGeneration, evidenceId, issuer, issuedAt, expiresAt,
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedPayload)));
    const signingInput = "v1." + parts[1] + "." + payload;
    const supplied = decodeBase64Url(parts[2]);
    if (supplied.byteLength !== 32) throw new TypeError("Invalid reconciliation MAC.");
    const key = await crypto.subtle.importKey(
      "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "HMAC", key, supplied, new TextEncoder().encode(signingInput),
    );
    if (!valid) throw new TypeError("Invalid reconciliation MAC.");

    return Object.freeze({
      taskId, priorGeneration, evidenceId, issuer, issuedAt, expiresAt, kid: parts[1],
    });
  } catch {
    return null;
  }
}
