import { jsonError, isRecord, decodeBase64Url, encodeBase64Url, readJsonLimited } from "../platform-admission-common.js";
import { canonicalJson, compareCanonicalStrings } from "../orchestrator-protocol.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import {
  taskAdmissionProofDigest,
  taskRegistryLinkageDigest,
  verifyPlatformSchedulerAssertion,
} from "../orchestrator-admission.js";

const MAX_JSON_BYTES = 12_288;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ED25519 = Object.freeze({ name: "Ed25519" });
const MAX_KEY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const EXPECTED_KEYS = Object.freeze([
  "action", "admissionId", "idempotencyKeyDigest", "inputHash", "principalId",
  "projectId", "resourceDigest", "taskDigest", "taskId", "tenantId",
]);

function validateExpected(expected) {
  const keys = isRecord(expected) ? Object.keys(expected) : [];
  if (!isRecord(expected) ||
      keys.some(key => !EXPECTED_KEYS.includes(key) && key !== "registryLinkageDigest") ||
      EXPECTED_KEYS.some(key => !Object.prototype.hasOwnProperty.call(expected, key))) {
    throw new TypeError("Invalid authorization scope.");
  }
  for (const key of ["principalId", "tenantId", "projectId", "taskId", "action", "admissionId"]) {
    if (typeof expected[key] !== "string" || !IDENTIFIER.test(expected[key])) {
      throw new TypeError("Invalid authorization identifier.");
    }
  }
  if (expected.registryLinkageDigest !== undefined && !SHA256.test(expected.registryLinkageDigest ?? "")) {
    throw new TypeError("Invalid Registry linkage digest.");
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
    throw Object.assign(new Error("Directory signing configuration is unavailable."), { status: 503, code: "DIRECTORY_SIGNER_NOT_CONFIGURED" });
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
        (entry.status === "revoked" &&
          (Object.keys(entry).length !== 2 ||
           !Number.isSafeInteger(entry.revokedAt) || entry.revokedAt <= 0)) ||
        (entry.status === "verify_only" &&
          (Object.keys(entry).length !== 2 ||
           !Number.isSafeInteger(entry.verifyOnlyUntil) ||
           entry.verifyOnlyUntil <= 0 ||
           entry.verifyOnlyUntil > nowMs + MAX_KEY_GRACE_MS)) ||
        !["active", "verify_only", "revoked"].includes(entry.status))) {
    throw Object.assign(new Error("Directory signing key policy is invalid."), { status: 503, code: "DIRECTORY_SIGNER_NOT_CONFIGURED" });
  }
  if (typeof env?.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION !== "string" ||
      !/^[1-9][0-9]{0,14}$/.test(env.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION)) {
    throw Object.assign(new Error("Directory keyset version is invalid."), { status: 503, code: "DIRECTORY_SIGNER_NOT_CONFIGURED" });
  }
  const privateJwk = privateKeys[activeKid];
  if (!isRecord(privateJwk) || privateJwk.kty !== "OKP" ||
      privateJwk.crv !== "Ed25519" ||
      typeof privateJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw Object.assign(new Error("Directory signing key material is invalid."), { status: 503, code: "DIRECTORY_SIGNER_NOT_CONFIGURED" });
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

  const namespace = env?.TENANT_DIRECTORY;
  const directory = createTenantDirectoryAdapters(namespace, body.expected.tenantId);
  const membership = await directory.membershipStore.getActiveMembership({
    tenantId: body.expected.tenantId,
    principalId: body.expected.principalId,
  });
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

  let computedRegistryLinkageDigest;
  let registryDirectory;
  if (body.registryLinkage !== undefined || body.reservationAssertion !== undefined ||
      body.expected.registryLinkageDigest !== undefined) {
    if (!body.registryLinkage || typeof body.reservationAssertion !== "string" ||
        body.registryLinkage.tenantId !== body.expected.tenantId ||
        body.registryLinkage.projectId !== body.expected.projectId ||
        body.registryLinkage.taskId !== body.expected.taskId ||
        body.registryLinkage.admissionId !== body.expected.admissionId) {
      throw Object.assign(new Error("Registry admission reservation scope is incomplete."), { status: 400, code: "REGISTRY_ADMISSION_LINKAGE_REQUIRED" });
    }
    try {
      computedRegistryLinkageDigest = await taskRegistryLinkageDigest(body.registryLinkage);
    } catch {
      throw Object.assign(new Error("Registry admission linkage is invalid."), { status: 400, code: "REGISTRY_ADMISSION_LINKAGE_INVALID" });
    }
    if (computedRegistryLinkageDigest !== body.expected.registryLinkageDigest) {
      throw Object.assign(new Error("Registry admission linkage digest does not match the signed Scheduler proof."), { status: 409, code: "REGISTRY_ADMISSION_LINKAGE_MISMATCH" });
    }
    const directoryNamespace = env?.TENANT_DIRECTORY;
    if (!directoryNamespace?.get || !directoryNamespace?.idFromName) {
      throw Object.assign(new Error("TenantDirectory reservation binding is unavailable."), { status: 503, code: "TENANT_DIRECTORY_UNAVAILABLE" });
    }
    registryDirectory = directoryNamespace.get(directoryNamespace.idFromName(body.expected.tenantId));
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
    ...(body.expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: body.expected.registryLinkageDigest }
      : {}),
    jti: "directory-proof-" + crypto.randomUUID(),
    iat: issuedAt,
    exp: expiresAt,
  };
  const directoryReceipt = await signReceipt(signingKey.privateJwk, signingKey.activeKid, claims);
  const directoryReceiptDigest = await taskAdmissionProofDigest(directoryReceipt);
  const result = {
    issuer: "tenant-directory",
    keyId: signingKey.activeKid,
    keysetVersion: signingKey.keysetVersion,
    directoryReceipt,
    directoryReceiptDigest,
    ...(body.expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: body.expected.registryLinkageDigest }
      : {}),
    policyDecisionId: decision.decisionId,
    membershipId: decision.membershipId,
    membershipVersion: decision.membershipVersion,
    policyScopeEpoch: decision.policyScopeEpoch,
    policyRuleVersion: decision.policyRuleVersion,
    policyRuleResourceDigest: decision.policyRuleResourceDigest,
    expiresAt,
  };

  // The immutable Registry pin is the final fallible operation. All policy
  // checks, receipt signing, and digest work must complete before it can commit.
  if (computedRegistryLinkageDigest !== undefined) {
    if (expiresAt <= Math.floor(Date.now() / 1000)) {
      throw Object.assign(new Error("Scheduler proof expired before Registry reservation."), {
        status: 401,
        code: "SCHEDULER_ASSERTION_EXPIRED",
      });
    }
    let reservation;
    try {
      reservation = await registryDirectory.reserveRegistryAdmission({
        assertion: body.reservationAssertion,
        registryLinkage: body.registryLinkage,
      });
    } catch (error) {
      const code = error?.code ?? "TENANT_DIRECTORY_UNAVAILABLE";
      const status = code === "AUTHENTICATED_WORKER_REQUIRED" ? 401
        : code === "REGISTRY_ADMISSION_CLAIM_MISMATCH" || code === "REGISTRY_ADMISSION_CLAIM_EXPIRED" ||
          code === "REGISTRY_ADMISSION_CLAIM_CHANGED" ? 409
        : 503;
      throw Object.assign(new Error("TenantDirectory could not pin the Registry admission claim."), { status, code });
    }
    if (!reservation?.reserved || reservation.registryLinkageDigest !== computedRegistryLinkageDigest) {
      throw Object.assign(new Error("Registry admission reservation is pinned to another admission."), {
        status: 409,
        code: reservation?.reason ?? "REGISTRY_ADMISSION_RESERVATION_CONFLICT",
      });
    }
  }

  return result;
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
      body = await readJsonLimited(request, MAX_JSON_BYTES);
      const allowedBodyKeys = ["expected", "schedulerAssertion", "registryLinkage", "reservationAssertion"];
      if (Object.keys(body).some(key => !allowedBodyKeys.includes(key)) ||
          !Object.prototype.hasOwnProperty.call(body, "expected") ||
          !Object.prototype.hasOwnProperty.call(body, "schedulerAssertion") ||
          typeof body.schedulerAssertion !== "string") throw new TypeError("Invalid request.");
      if (body.expected?.registryLinkageDigest === undefined &&
          (body.registryLinkage !== undefined || body.reservationAssertion !== undefined)) {
        throw new TypeError("Registry reservation proof is not bound to the expected scope.");
      }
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
      const message = status === 401 ? "Scheduler proof is invalid or expired."
        : status === 403 ? "TenantDirectory denied the requested scope."
        : status === 409 ? "Tenant membership changed during authorization."
        : "Directory authorization service is unavailable.";
      return jsonError(status, code, message);
    }
  },
};
