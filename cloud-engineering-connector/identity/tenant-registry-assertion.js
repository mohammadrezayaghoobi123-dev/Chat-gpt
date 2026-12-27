const ISSUER = "tenant-registry-control-plane";
const AUDIENCE = "tenant-registry";
const PURPOSE = "tenant-registry-mutation";
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const MAX_VERIFY_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX_KEY = /^(?:[a-fA-F0-9]{2}){32,64}$/;
const ENVIRONMENTS = new Set(["staging", "production"]);
const SUBJECT_OPERATIONS = Object.freeze({
  "tenant-registry-provisioner": new Set([
    "registerTenant",
    "transitionTenant",
    "suspendTenant",
    "resumeTenant",
    "retireTenant",
  ]),
  "tenant-registry-permit-admitter": new Set(["reservePermitAdmission"]),
});
const CLAIM_KEYS = [
  "aud", "env", "exp", "iat", "iss", "jti", "op", "purpose",
  "sub", "targetDigest", "tenantId", "v",
];

function reject() {
  return Object.assign(new Error("Tenant Registry assertion rejected."), {
    code: "TENANT_REGISTRY_ASSERTION_REJECTED",
  });
}

function compareCanonicalKeys(left, right) {
  // UTF-16 code-unit ordering is deterministic and matches the repository's JCS-style canonicalization.
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value) {
  const keys = Object.keys(value).sort(compareCanonicalKeys);
  return "{" + keys.map(key => JSON.stringify(key) + ":" + JSON.stringify(value[key])).join(",") + "}";
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw reject();
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function loadKeys(keySet) {
  let parsed;
  try { parsed = typeof keySet === "string" ? JSON.parse(keySet) : keySet; } catch { throw reject(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw reject();
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > 2) throw reject();
  const keys = new Map();
  for (const [kid, value] of entries) {
    if (!KID.test(kid) || typeof value !== "string" || !HEX_KEY.test(value)) throw reject();
    keys.set(kid, Uint8Array.from(value.match(/.{2}/g), pair => Number.parseInt(pair, 16)));
  }
  return keys;
}

function loadVerificationPolicy(keys, policyValue, nowMs) {
  let policy;
  try { policy = typeof policyValue === "string" ? JSON.parse(policyValue) : policyValue; } catch { throw reject(); }
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).sort(compareCanonicalKeys).join(",") !== "activeKid,verifyOnlyUntil" ||
      !KID.test(policy.activeKid ?? "") || !keys.has(policy.activeKid) ||
      !policy.verifyOnlyUntil || typeof policy.verifyOnlyUntil !== "object" ||
      Array.isArray(policy.verifyOnlyUntil)) throw reject();
  const graceEntries = Object.entries(policy.verifyOnlyUntil);
  if (graceEntries.length !== keys.size - 1) throw reject();
  const verifyOnlyUntil = new Map();
  for (const [kid, until] of graceEntries) {
    if (!keys.has(kid) || kid === policy.activeKid || !Number.isSafeInteger(until) ||
        until <= nowMs || until > nowMs + MAX_VERIFY_OVERLAP_MS) throw reject();
    verifyOnlyUntil.set(kid, until);
  }
  return { activeKid: policy.activeKid, verifyOnlyUntil };
}

function validateScope(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !IDENTIFIER.test(value.subject ?? "") ||
      !SUBJECT_OPERATIONS[value.subject]?.has(value.operation) ||
      !ENVIRONMENTS.has(value.environment) ||
      !IDENTIFIER.test(value.tenantId ?? "") ||
      !Number.isSafeInteger(value.nowMs) || value.nowMs < 1) throw reject();
}

async function fingerprintTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target) ||
      (Object.getPrototypeOf(target) !== Object.prototype && Object.getPrototypeOf(target) !== null)) {
    throw reject();
  }
  const keys = Reflect.ownKeys(target);
  if (keys.length < 1 || keys.length > 16 || keys.some(key => typeof key !== "string" || !IDENTIFIER.test(key))) {
    throw reject();
  }
  for (const key of keys) {
    const value = target[key];
    if (!(value === null || typeof value === "boolean" ||
        (typeof value === "string" && value.length <= 1024) ||
        (typeof value === "number" && Number.isSafeInteger(value)))) throw reject();
  }
  const canonical = canonicalJson(target);
  if (new TextEncoder().encode(canonical).byteLength > 4096) throw reject();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function createTenantRegistryAssertion(keySet, activeKid, expected) {
  try {
    validateScope(expected);
    const keys = loadKeys(keySet);
    if (!KID.test(activeKid ?? "") || !keys.has(activeKid)) throw reject();
    const targetDigest = await fingerprintTarget(expected.target);
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const claims = {
      v: 1,
      iss: ISSUER,
      aud: AUDIENCE,
      purpose: PURPOSE,
      sub: expected.subject,
      op: expected.operation,
      env: expected.environment,
      tenantId: expected.tenantId,
      targetDigest,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "tr-admin-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(24))),
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v1." + activeKid + "." + payload;
    const key = await crypto.subtle.importKey("raw", keys.get(activeKid), {
      name: "HMAC", hash: "SHA-256",
    }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign(
      "HMAC", key, new TextEncoder().encode(signingInput),
    ));
    return signingInput + "." + encodeBase64Url(signature);
  } catch {
    throw reject();
  }
}

export async function verifyTenantRegistryAssertion(keySet, token, expected, keyPolicy) {
  try {
    validateScope(expected);
    if (typeof token !== "string" || token.length > 4096) throw reject();
    const expectedTargetDigest = await fingerprintTarget(expected.target);
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v1" || !KID.test(parts[1])) throw reject();

    const keys = loadKeys(keySet);
    const policy = loadVerificationPolicy(keys, keyPolicy, expected.nowMs);
    const keyBytes = keys.get(parts[1]);
    if (!keyBytes) throw reject();
    if (parts[1] !== policy.activeKid) {
      const verifyOnlyUntil = policy.verifyOnlyUntil.get(parts[1]);
      if (!Number.isSafeInteger(verifyOnlyUntil) || verifyOnlyUntil <= expected.nowMs) throw reject();
    }

    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        canonicalJson(claims) !== payloadText) throw reject();
    const claimKeys = Object.keys(claims).sort(compareCanonicalKeys);
    if (claimKeys.length !== CLAIM_KEYS.length ||
        claimKeys.some((key, index) => key !== CLAIM_KEYS[index])) throw reject();

    if (claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.purpose !== PURPOSE || claims.sub !== expected.subject ||
        claims.op !== expected.operation || claims.env !== expected.environment ||
        claims.tenantId !== expected.tenantId || claims.targetDigest !== expectedTargetDigest ||
        typeof claims.jti !== "string" || !/^tr-admin-[A-Za-z0-9_-]{32}$/.test(claims.jti) ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();

    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
        claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
        claims.exp < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();

    const suppliedSignature = decodeBase64Url(parts[3]);
    if (suppliedSignature.byteLength !== 32) throw reject();
    const key = await crypto.subtle.importKey("raw", keyBytes, {
      name: "HMAC", hash: "SHA-256",
    }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "HMAC", key, suppliedSignature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();

    return Object.freeze({
      jti: claims.jti,
      subject: claims.sub,
      operation: claims.op,
      environment: claims.env,
      tenantId: claims.tenantId,
      targetDigest: claims.targetDigest,
      kid: parts[1],
      issuedAt: claims.iat,
      expiresAt: claims.exp,
    });
  } catch {
    throw reject();
  }
}
