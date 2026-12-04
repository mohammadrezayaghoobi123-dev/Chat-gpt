import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_BYTES = 8192;
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const CLAIM_REVIEWER_CLAIM_KEYS = [
  "aud", "challengeNonce", "commitSha", "evidenceDigest", "exp", "executorId",
  "iat", "iss", "jti", "leaseGeneration", "op", "policyVersion",
  "authorizationEpoch", "membershipId", "membershipVersion",
  "projectId", "reviewRequestId", "role", "sub", "taskId", "taskVersion",
  "tenantId", "v",
].sort();
const SUBMIT_REVIEWER_CLAIM_KEYS = [
  ...CLAIM_REVIEWER_CLAIM_KEYS,
  "reviewOutcome",
  "reviewReportDigest",
].sort();
const REVIEW_OUTCOMES = new Set([
  "SUPPORTED",
  "PROVISIONALLY_SUPPORTED",
  "UNKNOWN",
  "DISPUTED",
  "REJECTED",
]);

function reject() {
  return Object.assign(new Error("Reviewer assertion rejected."), {
    code: "AUTHENTICATED_REVIEWER_REQUIRED",
  });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw reject();
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  // Reject alternate encodings that decode to the same bytes (including
  // non-zero unused trailing bits), so signatures have one wire form.
  if (encodeBase64Url(decoded) !== value) throw reject();
  return decoded;
}

function validateRegistry(registryText, kid, nowSeconds) {
  if (typeof registryText !== "string" || registryText.length < 2 ||
      registryText.length > MAX_TOKEN_BYTES) throw reject();
  let registry;
  try { registry = JSON.parse(registryText); } catch { throw reject(); }
  if (!registry || typeof registry !== "object" || Array.isArray(registry) ||
      Object.keys(registry).length < 1 || Object.keys(registry).length > 16 ||
      canonicalJson(registry) !== registryText ||
      Object.keys(registry).some(key => !KID.test(key))) throw reject();
  const entry = registry[kid];
  const required = ["notAfter", "notBefore", "publicKey", "purpose", "reviewerId", "status"];
  if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().some((key, index) => key !== required[index]) ||
      Object.keys(entry).length !== required.length ||
      !ID.test(entry.reviewerId) || entry.purpose !== "completion-review" ||
      entry.status !== "ACTIVE" ||
      !Number.isSafeInteger(entry.notBefore) || !Number.isSafeInteger(entry.notAfter) ||
      entry.notBefore < 1 || entry.notAfter <= entry.notBefore ||
      nowSeconds < entry.notBefore || nowSeconds > entry.notAfter) throw reject();
  const publicKey = decodeBase64Url(entry.publicKey);
  if (publicKey.byteLength !== 32) throw reject();
  return { reviewerId: entry.reviewerId, publicKey };
}

function validateClaims(claims, expected, nowSeconds) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw reject();
  const operation = expected.operation ?? "claimCompletionReview";
  const expectedKeys = operation === "claimCompletionReview"
    ? CLAIM_REVIEWER_CLAIM_KEYS
    : operation === "submitCompletionReview"
      ? SUBMIT_REVIEWER_CLAIM_KEYS
      : null;
  if (!expectedKeys) throw reject();
  const keys = Object.keys(claims).sort();
  if (keys.length !== expectedKeys.length ||
      keys.some((key, index) => key !== expectedKeys[index])) throw reject();
  if (claims.v !== 1 || claims.iss !== "master-brain-reviewer" ||
      claims.aud !== "orchestrator-ledger" || claims.role !== "reviewer" ||
      claims.op !== operation ||
      claims.sub !== expected.reviewerId || !ID.test(claims.sub) ||
      !ID.test(claims.reviewRequestId) || !ID.test(claims.tenantId) ||
      !ID.test(claims.projectId) || !ID.test(claims.taskId) ||
      !ID.test(claims.executorId) || !ID.test(claims.policyVersion) ||
      claims.executorId === claims.sub ||
      !/^[a-f0-9]{40}$/.test(claims.commitSha ?? "") ||
      !/^[a-f0-9]{64}$/.test(claims.evidenceDigest ?? "") ||
      !Number.isSafeInteger(claims.taskVersion) || claims.taskVersion < 1 ||
      !Number.isSafeInteger(claims.leaseGeneration) || claims.leaseGeneration < 0 ||
      !ID.test(claims.membershipId) ||
      !Number.isSafeInteger(claims.membershipVersion) || claims.membershipVersion < 1 ||
      !Number.isSafeInteger(claims.authorizationEpoch) || claims.authorizationEpoch < 0 ||
      typeof claims.challengeNonce !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(claims.challengeNonce) ||
      !ID.test(claims.jti) || claims.jti.length < 22 ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      claims.exp < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
  if (operation === "submitCompletionReview" &&
      (!REVIEW_OUTCOMES.has(claims.reviewOutcome) ||
       !/^[a-f0-9]{64}$/.test(claims.reviewReportDigest ?? ""))) throw reject();
}

export async function verifyReviewerAssertion(registryText, token, expected) {
  try {
    if (typeof token !== "string" || token.length > MAX_TOKEN_BYTES ||
        !expected || !ID.test(expected.reviewerId) ||
        !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "r1" || !KID.test(parts[1])) throw reject();
    const nowSeconds = Math.floor(expected.nowMs / 1000);
    const registryEntry = validateRegistry(registryText, parts[1], nowSeconds);
    if (registryEntry.reviewerId !== expected.reviewerId) throw reject();
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 4096) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (canonicalJson(claims) !== payloadText) throw reject();
    validateClaims(claims, expected, nowSeconds);
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64) throw reject();
    const key = await crypto.subtle.importKey(
      "raw", registryEntry.publicKey, { name: "Ed25519" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();
    return Object.freeze({ ...claims, kid: parts[1] });
  } catch {
    throw reject();
  }
}
