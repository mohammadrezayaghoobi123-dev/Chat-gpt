import { canonicalJson } from "./orchestrator-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CLAIM_KEYS = [
  "aud", "authorizationEpoch", "exp", "iat", "iss", "jti",
  "membershipId", "membershipVersion", "principalId", "status",
  "tenantId", "v",
].sort();

function reject() {
  return Object.assign(new TypeError("Tenant membership assertion rejected."), {
    code: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED",
  });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(decoded) !== value) throw reject();
  return decoded;
}

function readPublicKey(registryText, kid, nowSeconds) {
  if (typeof registryText !== "string" || registryText.length < 2 || registryText.length > 8192) throw reject();
  let registry;
  try { registry = JSON.parse(registryText); } catch { throw reject(); }
  if (!registry || typeof registry !== "object" || Array.isArray(registry) ||
      Object.keys(registry).length < 1 || Object.keys(registry).length > 16 ||
      canonicalJson(registry) !== registryText ||
      Object.keys(registry).some(key => !KID.test(key))) throw reject();
  const entry = registry[kid];
  const expected = ["notAfter", "notBefore", "publicKey", "purpose", "status"];
  if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join(",") !== expected.join(",") ||
      entry.purpose !== "tenant-membership-authority" || entry.status !== "ACTIVE" ||
      !Number.isSafeInteger(entry.notBefore) || !Number.isSafeInteger(entry.notAfter) ||
      entry.notBefore < 1 || entry.notAfter <= entry.notBefore ||
      nowSeconds < entry.notBefore || nowSeconds > entry.notAfter) throw reject();
  const bytes = decodeBase64Url(entry.publicKey);
  if (bytes.byteLength !== 32) throw reject();
  return bytes;
}

export async function verifyTenantMembershipAssertion(registryText, token, expected, nowMs) {
  try {
    if (!Number.isSafeInteger(nowMs) || nowMs < 1 || typeof token !== "string" || token.length > 8192 ||
        !expected || !ID.test(expected.tenantId) || !ID.test(expected.principalId) ||
        !ID.test(expected.membershipId) || !Number.isSafeInteger(expected.membershipVersion) ||
        expected.membershipVersion < 1 || !Number.isSafeInteger(expected.authorizationEpoch) ||
        expected.authorizationEpoch < 0) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "m1" || !KID.test(parts[1])) throw reject();
    const nowSeconds = Math.floor(nowMs / 1000);
    const publicKey = readPublicKey(registryText, parts[1], nowSeconds);
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    const keys = Object.keys(claims ?? {}).sort();
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        keys.length !== CLAIM_KEYS.length || keys.some((key, index) => key !== CLAIM_KEYS[index]) ||
        canonicalJson(claims) !== payloadText ||
        claims.v !== 1 || claims.iss !== "tenant-directory-membership" ||
        claims.aud !== "orchestrator-ledger" || claims.status !== "ACTIVE" ||
        claims.tenantId !== expected.tenantId || claims.principalId !== expected.principalId ||
        claims.membershipId !== expected.membershipId ||
        claims.membershipVersion !== expected.membershipVersion ||
        claims.authorizationEpoch !== expected.authorizationEpoch ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        claims.exp <= claims.iat || claims.exp - claims.iat > 60 ||
        claims.iat > nowSeconds + 5 || claims.exp < nowSeconds - 5 ||
        !ID.test(claims.jti) || claims.jti.length < 22) throw reject();
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64) throw reject();
    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
    if (!await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    )) throw reject();
    return Object.freeze({ ...claims, kid: parts[1] });
  } catch {
    throw reject();
  }
}
