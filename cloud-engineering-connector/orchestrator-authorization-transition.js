import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_REGISTRY_BYTES = 8192;
const MAX_TOKEN_BYTES = 8192;
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;

const CLAIM_KEYS = [
  "aud", "exp", "iat", "iss", "jti", "membershipId",
  "nextAuthorizationEpoch", "nextMembershipVersion", "op",
  "previousAuthorizationEpoch", "previousMembershipVersion",
  "principalId", "tenantId", "transitionId", "v",
].sort();

function reject() {
  return Object.assign(new TypeError("Tenant authorization transition rejected."), {
    code: "TENANT_AUTHORIZATION_TRANSITION_REJECTED",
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
  if (encodeBase64Url(decoded) !== value) throw reject();
  return decoded;
}

function registryEntry(registryText, kid, nowSeconds) {
  if (typeof registryText !== "string" || registryText.length < 2 ||
      registryText.length > MAX_REGISTRY_BYTES) throw reject();
  let registry;
  try { registry = JSON.parse(registryText); } catch { throw reject(); }
  if (!registry || typeof registry !== "object" || Array.isArray(registry) ||
      Object.keys(registry).length < 1 || Object.keys(registry).length > 16 ||
      canonicalJson(registry) !== registryText ||
      Object.keys(registry).some(key => !KID.test(key))) throw reject();
  const entry = registry[kid];
  const expectedKeys = ["notAfter", "notBefore", "publicKey", "purpose", "status"];
  if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join(",") !== expectedKeys.join(",") ||
      entry.purpose !== "tenant-authorization-transition" ||
      entry.status !== "ACTIVE" ||
      !Number.isSafeInteger(entry.notBefore) || !Number.isSafeInteger(entry.notAfter) ||
      entry.notBefore < 1 || entry.notAfter <= entry.notBefore ||
      nowSeconds < entry.notBefore || nowSeconds > entry.notAfter) throw reject();
  const publicKey = decodeBase64Url(entry.publicKey);
  if (publicKey.byteLength !== 32) throw reject();
  return publicKey;
}

function validateClaims(claims, nowSeconds) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw reject();
  const keys = Object.keys(claims).sort();
  if (keys.length !== CLAIM_KEYS.length ||
      keys.some((key, index) => key !== CLAIM_KEYS[index])) throw reject();
  if (claims.v !== 1 || claims.iss !== "tenant-directory-authorization" ||
      claims.aud !== "orchestrator-ledger" || claims.op !== "revokeMembership" ||
      !ID.test(claims.tenantId) || !ID.test(claims.principalId) ||
      !ID.test(claims.membershipId) || !ID.test(claims.transitionId) ||
      !ID.test(claims.jti) || claims.jti.length < 22 ||
      !Number.isSafeInteger(claims.previousMembershipVersion) ||
      claims.previousMembershipVersion < 1 ||
      !Number.isSafeInteger(claims.nextMembershipVersion) ||
      claims.nextMembershipVersion !== claims.previousMembershipVersion + 1 ||
      !Number.isSafeInteger(claims.previousAuthorizationEpoch) ||
      claims.previousAuthorizationEpoch < 0 ||
      !Number.isSafeInteger(claims.nextAuthorizationEpoch) ||
      claims.nextAuthorizationEpoch !== claims.previousAuthorizationEpoch + 1 ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      claims.exp < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
}


/**
 * Sign a short-lived revocation transition inside TenantDirectory.
 * The private key is supplied only through the dedicated Worker secret binding;
 * callers receive the signed assertion, never key material.
 */
export async function createMembershipRevocationTransitionAssertion({
  keyId,
  privateKeyPkcs8B64Url,
  transition,
  nowMs = Date.now(),
} = {}) {
  let privateKeyBytes;
  try {
    if (!KID.test(keyId ?? "") ||
        typeof privateKeyPkcs8B64Url !== "string" || privateKeyPkcs8B64Url.length > 128 ||
        !Number.isSafeInteger(nowMs) || nowMs < 1 ||
        !transition || typeof transition !== "object" || Array.isArray(transition)) {
      throw reject();
    }
    const issuedAt = Math.floor(nowMs / 1000);
    const claims = {
      ...transition,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "revocation-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    };
    validateClaims(claims, issuedAt);
    privateKeyBytes = decodeBase64Url(privateKeyPkcs8B64Url);
    if (privateKeyBytes.byteLength !== 48) throw reject();
    const privateKey = await crypto.subtle.importKey(
      "pkcs8", privateKeyBytes, { name: "Ed25519" }, false, ["sign"],
    );
    privateKeyBytes.fill(0);
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "t1." + keyId + "." + payload;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, privateKey, new TextEncoder().encode(signingInput),
    ));
    if (signature.byteLength !== 64) throw reject();
    const token = signingInput + "." + encodeBase64Url(signature);
    if (token.length > MAX_TOKEN_BYTES) throw reject();
    return token;
  } catch {
    throw reject();
  } finally {
    privateKeyBytes?.fill(0);
  }
}

export async function verifyMembershipRevocationTransition(registryText, token, nowMs) {
  try {
    if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
        typeof token !== "string" || token.length > MAX_TOKEN_BYTES) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "t1" || !KID.test(parts[1])) throw reject();
    const nowSeconds = Math.floor(nowMs / 1000);
    const publicKey = registryEntry(registryText, parts[1], nowSeconds);
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 4096) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (canonicalJson(claims) !== payloadText) throw reject();
    validateClaims(claims, nowSeconds);
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64) throw reject();
    const key = await crypto.subtle.importKey(
      "raw", publicKey, { name: "Ed25519" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature,
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();
    return Object.freeze({ ...claims, kid: parts[1] });
  } catch {
    throw reject();
  }
}
