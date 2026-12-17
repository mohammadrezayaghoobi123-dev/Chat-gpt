const ISSUER = "master-brain-validation-authority";
const AUDIENCE = "orchestrator-ledger";
const PURPOSE = "quarantine-release-validation";
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const MAX_VERIFY_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KID = /^[A-Za-z0-9_-]{1,32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ENVIRONMENTS = new Set(["staging", "production"]);
const SCOPE_KEYS = Object.freeze([
  "environment", "evidenceDigest", "leaseGeneration", "membershipRevision",
  "projectId", "registryRevision", "result", "taskId", "taskVersion", "tenantId",
]);

function reject() {
  return Object.assign(new Error("Validation Receipt rejected."), {
    code: "VALIDATION_RECEIPT_REJECTED",
  });
}

function compareCanonicalKeys(left, right) {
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

function validateScope(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) throw reject();
  const keys = Object.keys(scope).sort(compareCanonicalKeys);
  if (keys.length !== SCOPE_KEYS.length ||
      keys.some((key, index) => key !== SCOPE_KEYS[index])) throw reject();
  if (!ENVIRONMENTS.has(scope.environment) ||
      !IDENTIFIER.test(scope.taskId ?? "") ||
      !IDENTIFIER.test(scope.tenantId ?? "") ||
      !IDENTIFIER.test(scope.projectId ?? "") ||
      !Number.isSafeInteger(scope.taskVersion) || scope.taskVersion < 1 ||
      !Number.isSafeInteger(scope.leaseGeneration) || scope.leaseGeneration < 0 ||
      !DIGEST.test(scope.evidenceDigest ?? "") ||
      !Number.isSafeInteger(scope.registryRevision) || scope.registryRevision < 0 ||
      !Number.isSafeInteger(scope.membershipRevision) || scope.membershipRevision < 0 ||
      scope.result !== "VALID") throw reject();
}

function validateNow(nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
}

function validatePrivateKey(privateKey) {
  if (!privateKey || privateKey.type !== "private" ||
      privateKey.algorithm?.name !== "Ed25519" ||
      !Array.isArray(privateKey.usages) || !privateKey.usages.includes("sign")) throw reject();
}

function loadPublicKeys(keySet) {
  if (!keySet || typeof keySet !== "object" || Array.isArray(keySet)) throw reject();
  const entries = Object.entries(keySet);
  if (entries.length < 1 || entries.length > 2) throw reject();
  const keys = new Map();
  for (const [kid, key] of entries) {
    if (!KID.test(kid) || !key || key.type !== "public" ||
        key.algorithm?.name !== "Ed25519" ||
        !Array.isArray(key.usages) || !key.usages.includes("verify")) throw reject();
    keys.set(kid, key);
  }
  return keys;
}

function loadKeyPolicy(keys, value, nowMs) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort(compareCanonicalKeys).join(",") !== "activeKid,revision,verifyOnlyUntil" ||
      !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !KID.test(value.activeKid ?? "") || !keys.has(value.activeKid) ||
      !value.verifyOnlyUntil || typeof value.verifyOnlyUntil !== "object" ||
      Array.isArray(value.verifyOnlyUntil)) throw reject();
  const graceEntries = Object.entries(value.verifyOnlyUntil);
  if (graceEntries.length !== keys.size - 1) throw reject();
  const grace = new Map();
  for (const [kid, until] of graceEntries) {
    if (!keys.has(kid) || kid === value.activeKid || !Number.isSafeInteger(until) ||
        until <= nowMs || until > nowMs + MAX_VERIFY_OVERLAP_MS) throw reject();
    grace.set(kid, until);
  }
  return { activeKid: value.activeKid, revision: value.revision, verifyOnlyUntil: grace };
}

function validateClaims(claims) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw reject();
  const expectedKeys = [
    "aud", "env", "evidenceDigest", "exp", "iat", "iss", "jti", "leaseGeneration",
    "membershipRevision", "projectId", "purpose", "registryRevision", "result",
    "taskId", "taskVersion", "tenantId", "v",
  ];
  const keys = Object.keys(claims).sort(compareCanonicalKeys);
  if (keys.length !== expectedKeys.length ||
      keys.some((key, index) => key !== expectedKeys[index])) throw reject();
  if (claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.purpose !== PURPOSE || typeof claims.jti !== "string" ||
      !/^mbv-[A-Za-z0-9_-]{32}$/.test(claims.jti) ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
  validateScope({
    environment: claims.env,
    evidenceDigest: claims.evidenceDigest,
    leaseGeneration: claims.leaseGeneration,
    membershipRevision: claims.membershipRevision,
    projectId: claims.projectId,
    registryRevision: claims.registryRevision,
    result: claims.result,
    taskId: claims.taskId,
    taskVersion: claims.taskVersion,
    tenantId: claims.tenantId,
  });
}

export async function createValidationReceipt(privateKey, kid, scope, nowMs) {
  try {
    validatePrivateKey(privateKey);
    if (!KID.test(kid ?? "")) throw reject();
    validateScope(scope);
    validateNow(nowMs);
    const issuedAt = Math.floor(nowMs / 1000);
    const claims = {
      v: 1,
      iss: ISSUER,
      aud: AUDIENCE,
      purpose: PURPOSE,
      env: scope.environment,
      taskId: scope.taskId,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      taskVersion: scope.taskVersion,
      leaseGeneration: scope.leaseGeneration,
      evidenceDigest: scope.evidenceDigest,
      registryRevision: scope.registryRevision,
      membershipRevision: scope.membershipRevision,
      result: scope.result,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "mbv-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(24))),
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v1." + kid + "." + payload;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, privateKey, new TextEncoder().encode(signingInput),
    ));
    return signingInput + "." + encodeBase64Url(signature);
  } catch {
    throw reject();
  }
}

export async function verifyValidationReceipt(keySet, token, expected, keyPolicy) {
  try {
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) throw reject();
    const { nowMs, ...expectedScope } = expected;
    validateScope(expectedScope);
    validateNow(nowMs);
    if (typeof token !== "string" || token.length > 8192) throw reject();
    const keys = loadPublicKeys(keySet);
    const policy = loadKeyPolicy(keys, keyPolicy, nowMs);
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v1" || !KID.test(parts[1])) throw reject();
    const publicKey = keys.get(parts[1]);
    if (!publicKey) throw reject();
    if (parts[1] !== policy.activeKid) {
      const verifyOnlyUntil = policy.verifyOnlyUntil.get(parts[1]);
      if (!Number.isSafeInteger(verifyOnlyUntil) || verifyOnlyUntil <= nowMs) throw reject();
    }
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 4096) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (canonicalJson(claims) !== payloadText) throw reject();
    validateClaims(claims);
    const nowSeconds = Math.floor(nowMs / 1000);
    if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
        claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
        claims.exp < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
    const expectedClaims = {
      env: expectedScope.environment,
      taskId: expectedScope.taskId,
      tenantId: expectedScope.tenantId,
      projectId: expectedScope.projectId,
      taskVersion: expectedScope.taskVersion,
      leaseGeneration: expectedScope.leaseGeneration,
      evidenceDigest: expectedScope.evidenceDigest,
      registryRevision: expectedScope.registryRevision,
      membershipRevision: expectedScope.membershipRevision,
      result: expectedScope.result,
    };
    for (const [key, value] of Object.entries(expectedClaims)) {
      if (claims[key] !== value) throw reject();
    }
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64) throw reject();
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();
    return Object.freeze({
      jti: claims.jti,
      issuer: claims.iss,
      audience: claims.aud,
      purpose: claims.purpose,
      environment: claims.env,
      taskId: claims.taskId,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskVersion: claims.taskVersion,
      leaseGeneration: claims.leaseGeneration,
      evidenceDigest: claims.evidenceDigest,
      registryRevision: claims.registryRevision,
      membershipRevision: claims.membershipRevision,
      result: claims.result,
      kid: parts[1],
      keyPolicyRevision: policy.revision,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
    });
  } catch {
    throw reject();
  }
}
