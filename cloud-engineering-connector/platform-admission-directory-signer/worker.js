import { compareCanonicalStrings } from "../orchestrator-protocol.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import {
  taskAdmissionProofDigest,
  verifyPlatformSchedulerAssertion,
} from "../orchestrator-admission.js";

const MAX_JSON_BYTES = 12_288;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ED25519 = Object.freeze({ name: "Ed25519" });
const EXPECTED_KEYS = Object.freeze([
  "action", "admissionId", "idempotencyKeyDigest", "inputHash", "principalId",
  "projectId", "resourceDigest", "taskDigest", "taskId", "tenantId",
]);

function jsonError(status, code, message) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(
    atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)),
    character => character.charCodeAt(0),
  );
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    bytes.fill(0);
    throw new TypeError("Invalid decoded length.");
  }
  return bytes;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (isRecord(value)) {
    return "{" + Object.keys(value).sort(compareCanonicalStrings).map(key =>
      JSON.stringify(key) + ":" + canonicalJson(value[key]),
    ).join(",") + "}";
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Invalid number.");
  return JSON.stringify(value);
}

async function readJsonLimited(request) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number(contentLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_JSON_BYTES) {
      throw Object.assign(new Error("Request too large."), { status: 413 });
    }
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BYTES) {
    throw Object.assign(new Error("Request too large."), { status: 413 });
  }
  let body;
  try { body = JSON.parse(raw); } catch { throw Object.assign(new Error("Invalid JSON."), { status: 400 }); }
  if (!isRecord(body)) throw Object.assign(new Error("Object required."), { status: 400 });
  return body;
}

function isAdmissionProofKeyUsableAt(status, nowMs) {
  return status?.status === "active" ||
    (status?.status === "verify_only" &&
      Number.isSafeInteger(status.verifyOnlyUntil) &&
      status.verifyOnlyUntil > nowMs);
}

function validateExpected(expected) {
  if (!isRecord(expected) ||
      Object.keys(expected).length !== EXPECTED_KEYS.length ||
      Object.keys(expected).some(key => !EXPECTED_KEYS.includes(key))) {
    throw new TypeError("Invalid authorization scope.");
  }
  for (const key of ["principalId", "projectId", "taskId", "action", "admissionId"]) {
    if (typeof expected[key] !== "string" || !IDENTIFIER.test(expected[key])) {
      throw new TypeError("Invalid authorization identifier.");
    }
  }
  if (typeof expected.tenantId !== "string" ||
      expected.tenantId.length > 128 ||
      !IDENTIFIER.test(expected.tenantId)) {
    throw new TypeError("Invalid tenant identifier.");
  }
  for (const key of ["taskDigest", "resourceDigest", "idempotencyKeyDigest", "inputHash"]) {
    if (typeof expected[key] !== "string" || !SHA256.test(expected[key])) {
      throw new TypeError("Invalid authorization digest.");
    }
  }
}

function loadDirectorySigningKey(env, nowMs) {
  let privateKeys;
  let statuses;
  try {
    privateKeys = JSON.parse(env?.PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS);
    statuses = JSON.parse(env?.PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS);
  } catch {
    throw new Error("Directory signing configuration is unavailable.");
  }
  const activeKid = env?.PLATFORM_ADMISSION_DIRECTORY_ACTIVE_KID;
  if (!isRecord(privateKeys) || !isRecord(statuses) ||
      Object.keys(privateKeys).length !== 1 ||
      Object.keys(statuses).length < 1 || Object.keys(statuses).length > 4 ||
      !KEY_ID.test(activeKid ?? "") ||
      Object.keys(privateKeys)[0] !== activeKid ||
      Object.keys(statuses).some(key => !KEY_ID.test(key)) ||
      Object.keys(statuses).filter(key => statuses[key]?.status === "active").length !== 1 ||
      statuses[activeKid]?.status !== "active" ||
      Object.entries(statuses).some(([key, entry]) =>
        !isRecord(entry) ||
        (entry.status === "active" && Object.keys(entry).length !== 1) ||
        (entry.status === "revoked" && Object.keys(entry).length !== 2) ||
        (entry.status === "verify_only" &&
          (Object.keys(entry).length !== 2 ||
           !Number.isSafeInteger(entry.verifyOnlyUntil) ||
           entry.verifyOnlyUntil <= 0 ||
           entry.verifyOnlyUntil > nowMs + 30 * 24 * 60 * 60 * 1000)) ||
        !["active", "verify_only", "revoked"].includes(entry.status))) {
    throw new Error("Directory signing key policy is invalid.");
  }
  if (typeof env?.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION !== "string" ||
      !/^[1-9][0-9]{0,14}$/.test(env.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION)) {
    throw new Error("Directory keyset version is invalid.");
  }
  const privateJwk = privateKeys[activeKid];
  if (!isRecord(privateJwk) || privateJwk.kty !== "OKP" ||
      privateJwk.crv !== "Ed25519" ||
      typeof privateJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw new Error("Directory signing key material is invalid.");
  }
  return { activeKid, privateJwk, keysetVersion: Number(env.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION) };
}

async function signReceipt(privateJwk, kid, claims) {
  const key = await crypto.subtle.importKey("jwk", privateJwk, ED25519, false, ["sign"]);
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "pdr1." + kid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    ED25519, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

async function authorizeAndSign(body, env) {
  const nowMs = Date.now();
  const signingKey = loadDirectorySigningKey(env, nowMs);
  const scheduler = await verifyPlatformSchedulerAssertion(
    body.schedulerAssertion,
    body.expected,
    env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
    nowMs,
    { keyStatusSet: env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS },
  );
  const schedulerKid = body.schedulerAssertion.split(".")[1];
  const schedulerKeyStatus = JSON.parse(env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS)[schedulerKid];

  let directory;
  let membership;
  try {
    directory = createTenantDirectoryAdapters(env?.TENANT_DIRECTORY, body.expected.tenantId);
    membership = await directory.membershipStore.getActiveMembership({
      tenantId: body.expected.tenantId,
      principalId: body.expected.principalId,
    });
  } catch {
    throw Object.assign(new Error("TenantDirectory membership lookup failed."), {
      status: 503,
      code: "TENANT_DIRECTORY_UNAVAILABLE",
    });
  }
  if (!membership || membership.status !== "active" ||
      membership.tenantId !== body.expected.tenantId ||
      membership.principalId !== body.expected.principalId ||
      !IDENTIFIER.test(membership.membershipId ?? "") ||
      !Number.isSafeInteger(membership.version) || membership.version < 1) {
    throw Object.assign(new Error("Active tenant membership is required."), { status: 403, code: "TENANT_MEMBERSHIP_REQUIRED" });
  }

  let decision;
  try {
    decision = await directory.authorizationStore.authorizeProjectAction({
      tenantId: body.expected.tenantId,
      projectId: body.expected.projectId,
      principalId: body.expected.principalId,
      action: body.expected.action,
      resourceDigest: body.expected.resourceDigest,
      expectedMembershipVersion: membership.version,
    });
  } catch (error) {
    if (error?.code === "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE") {
      throw Object.assign(new Error("Tenant membership changed during authorization."), { status: 409, code: "TENANT_MEMBERSHIP_STALE" });
    }
    throw Object.assign(new Error("TenantDirectory policy evaluation failed."), { status: 503, code: "TENANT_DIRECTORY_UNAVAILABLE" });
  }

  if (!decision || decision.effect !== "allow") {
    throw Object.assign(new Error("TenantDirectory denied task creation."), { status: 403, code: "PROJECT_ACCESS_DENIED" });
  }
  if (decision.principalId !== body.expected.principalId ||
      decision.tenantId !== body.expected.tenantId ||
      decision.projectId !== body.expected.projectId ||
      decision.action !== body.expected.action ||
      decision.resourceDigest !== body.expected.resourceDigest ||
      decision.membershipId !== membership.membershipId ||
      decision.membershipVersion !== membership.version ||
      !Number.isSafeInteger(decision.policyScopeEpoch) || decision.policyScopeEpoch < 1 ||
      !Number.isSafeInteger(decision.policyRuleVersion) || decision.policyRuleVersion < 1 ||
      !IDENTIFIER.test(decision.decisionId ?? "") ||
      typeof decision.policyRuleResourceDigest !== "string" ||
      (decision.policyRuleResourceDigest !== "*" &&
       decision.policyRuleResourceDigest !== body.expected.resourceDigest)) {
    throw Object.assign(new Error("TenantDirectory decision scope is inconsistent."), { status: 503, code: "TENANT_DIRECTORY_INCONSISTENT" });
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = Math.min(scheduler.claims.exp, issuedAt + 120);
  if (expiresAt <= issuedAt) {
    throw Object.assign(new Error("Scheduler proof expired before Directory receipt issuance."), { status: 401, code: "SCHEDULER_ASSERTION_EXPIRED" });
  }
  const claims = {
    v: 1,
    iss: "tenant-directory",
    aud: "platform-admission-signer",
    decision: "allow",
    principalId: body.expected.principalId,
    tenantId: body.expected.tenantId,
    projectId: body.expected.projectId,
    action: body.expected.action,
    resourceDigest: body.expected.resourceDigest,
    taskDigest: body.expected.taskDigest,
    requestDigest: scheduler.requestDigest,
    membershipId: decision.membershipId,
    membershipVersion: decision.membershipVersion,
    policyScopeEpoch: decision.policyScopeEpoch,
    policyRuleVersion: decision.policyRuleVersion,
    policyRuleResourceDigest: decision.policyRuleResourceDigest,
    policyDecisionId: decision.decisionId,
    jti: "directory-proof-" + crypto.randomUUID(),
    iat: issuedAt,
    exp: expiresAt,
  };
  const directoryReceipt = await signReceipt(signingKey.privateJwk, signingKey.activeKid, claims);
  const directoryReceiptDigest = await taskAdmissionProofDigest(directoryReceipt);

  // Directory lookups and Ed25519 signing are asynchronous. Recheck both the
  // Scheduler proof expiry and its key grace after all async work so a stale
  // verification cannot produce a receipt after the trust window closes.
  const finalNowMs = Date.now();
  const finalNowSeconds = Math.floor(finalNowMs / 1000);
  if (scheduler.claims.exp <= finalNowSeconds || expiresAt <= finalNowSeconds) {
    throw Object.assign(new Error("Scheduler proof expired before Directory receipt response."), {
      status: 401,
      code: "SCHEDULER_ASSERTION_EXPIRED",
    });
  }
  if (!isAdmissionProofKeyUsableAt(schedulerKeyStatus, finalNowMs)) {
    throw Object.assign(new Error("Scheduler proof key is no longer trusted."), {
      status: 401,
      code: "SCHEDULER_PROOF_KEY_UNUSABLE",
    });
  }
  return {
    issuer: "tenant-directory",
    keyId: signingKey.activeKid,
    keysetVersion: signingKey.keysetVersion,
    directoryReceipt,
    directoryReceiptDigest,
    policyDecisionId: decision.decisionId,
    membershipId: decision.membershipId,
    membershipVersion: decision.membershipVersion,
    policyScopeEpoch: decision.policyScopeEpoch,
    policyRuleVersion: decision.policyRuleVersion,
    policyRuleResourceDigest: decision.policyRuleResourceDigest,
    expiresAt,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/internal/v1/authorize") return jsonError(404, "NOT_FOUND", "Route not found.");
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
    }
    let body;
    try {
      body = await readJsonLimited(request);
      if (Object.keys(body).length !== 2 ||
          Object.keys(body).some(key => !["expected", "schedulerAssertion"].includes(key)) ||
          typeof body.schedulerAssertion !== "string") throw new TypeError("Invalid request.");
      validateExpected(body.expected);
    } catch (error) {
      return jsonError(error?.status ?? 400, "INVALID_DIRECTORY_AUTHORIZATION_REQUEST",
        error?.status === 413 ? "Request too large." : "Request schema is invalid.");
    }
    try {
      const result = await authorizeAndSign(body, env);
      return Response.json(result, {
        status: 201,
        headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 401;
      const code = typeof error?.code === "string" ? error.code : "DIRECTORY_AUTHORIZATION_REJECTED";
      const message = status === 401 ? "Scheduler proof is invalid, expired, or its key is no longer trusted."
        : status === 403 ? "TenantDirectory denied the requested scope."
        : status === 409 ? "Tenant membership changed during authorization."
        : "Directory authorization service is unavailable.";
      return jsonError(status, code, message);
    }
  },
};
