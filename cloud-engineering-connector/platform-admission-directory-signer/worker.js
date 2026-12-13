import { jsonError, isRecord, decodeBase64Url, encodeBase64Url, readJsonLimited } from "../platform-admission-common.js";
import { canonicalJson, compareCanonicalStrings, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion, verifyRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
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

function hasExactOwnKeys(value, expectedKeys) {
  if (!isRecord(value)) return false;
  const actualKeys = Object.keys(value);
  return actualKeys.length === expectedKeys.length &&
    expectedKeys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function validateExpected(expected, { allowRegistryLinkage = false } = {}) {
  const keys = isRecord(expected) ? Object.keys(expected) : [];
  const allowedKeys = allowRegistryLinkage
    ? [...EXPECTED_KEYS, "registryLinkageDigest"]
    : EXPECTED_KEYS;
  if (keys.length !== allowedKeys.length || !keys.every(key => allowedKeys.includes(key))) {
    throw new TypeError("Invalid authorization scope.");
  }
  for (const key of ["principalId", "tenantId", "projectId", "taskId", "action", "admissionId"]) {
    if (typeof expected[key] !== "string" || !IDENTIFIER.test(expected[key])) {
      throw new TypeError("Invalid authorization identifier.");
    }
  }
  for (const key of ["taskDigest", "resourceDigest", "idempotencyKeyDigest", "inputHash"]) {
    if (typeof expected[key] !== "string" || !SHA256.test(expected[key])) {
      throw new TypeError("Invalid authorization digest.");
    }
  }
  if (Object.prototype.hasOwnProperty.call(expected, "registryLinkageDigest") &&
      !SHA256.test(expected.registryLinkageDigest ?? "")) {
    throw new TypeError("Invalid Registry linkage digest.");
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

async function authorizeAndSign(body, env, registryLinkageDigest, registryClaimLeaseUntil) {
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
  const registryLeaseExpiry = registryClaimLeaseUntil === undefined
    ? Number.MAX_SAFE_INTEGER
    : Math.floor(registryClaimLeaseUntil / 1000);
  if (registryClaimLeaseUntil !== undefined &&
      (!Number.isSafeInteger(registryClaimLeaseUntil) || registryLeaseExpiry <= issuedAt)) {
    throw registryFailure(409, "REGISTRY_CLAIM_LEASE_EXPIRED",
      "Registry claim lease expired before Directory receipt issuance.");
  }
  const expiresAt = Math.min(scheduler.claims.exp, issuedAt + 120, registryLeaseExpiry);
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
    ...(registryLinkageDigest !== undefined ? { registryLinkageDigest } : {}),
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


const REGISTRY_EXPECTED_KEYS = Object.freeze([...EXPECTED_KEYS, "registryLinkageDigest"]);
const REGISTRY_ADMISSION_KEYS = Object.freeze(["attemptNumber", "operationId", "outboxId", "requestDigest"]);
const REGISTRY_RESERVATION_CONTEXT_KEYS = Object.freeze([
  "admissionId", "claimAssertionJti", "claimGeneration", "claimLeaseUntil", "claimPrincipal",
  "claimRequestId", "found", "registryAcceptanceReceiptDigest", "registryLinkageDigest",
  "registryOperationDigest", "reservationAssertion", "reservationAssertionJti", "reservationKeyId",
  "reservedAt",
]);
const REGISTRY_CONTEXT_KEYS = Object.freeze([
  "attemptNumber", "claimAssertionJti", "claimEventId", "claimGeneration", "claimLeaseUntil",
  "claimPrincipal", "claimRequestId", "environment", "found", "operationId", "operationType",
  "outboxId", "projectId", "registryOperationDigest", "reservation", "scheduledWindow", "schedulerNamespace",
  "taskId", "tenantId", "valid",
]);
const REGISTRY_RECEIPT_KEYS = Object.freeze([
  "acceptanceEvent", "acceptanceReceiptDigest", "admissionId", "attemptNumber", "changeReceipt",
  "environment", "found", "operationId", "operationType", "pauseEpoch", "permitJti",
  "permitKeyPolicyRevision", "policyVersion", "projectId", "registryOperationDigest",
  "scheduledWindow", "schedulerNamespace", "taskId", "tenantId", "tenantRevision", "type", "v", "valid",
]);
const ACCEPTANCE_EVENT_KEYS = Object.freeze([
  "aggregateId", "aggregateRevision", "assertionJti", "createdAt", "eventId",
  "eventType", "fromState", "reasonCode", "requestDigest", "toState", "actorOrServiceIdentity",
]);
const CHANGE_RECEIPT_KEYS = Object.freeze(["changeId", "createdAt", "eventId", "requestDigest", "result"]);

function hasExactKeys(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length &&
    Object.keys(value).every(key => keys.includes(key));
}

function validRegistryReservationContext(reservation, context, expected) {
  if (!isRecord(reservation)) return false;
  if (reservation.found === false) return hasExactKeys(reservation, ["found"]);
  if (reservation.found !== true || !hasExactKeys(reservation, REGISTRY_RESERVATION_CONTEXT_KEYS)) return false;
  return reservation.admissionId === expected.admissionId &&
    (expected.registryLinkageDigest === undefined ||
      reservation.registryLinkageDigest === expected.registryLinkageDigest) &&
    SHA256.test(reservation.registryLinkageDigest ?? "") &&
    reservation.registryOperationDigest === context.registryOperationDigest &&
    SHA256.test(reservation.registryAcceptanceReceiptDigest ?? "") &&
    reservation.claimRequestId === context.claimRequestId &&
    reservation.claimPrincipal === context.claimPrincipal &&
    reservation.claimGeneration === context.claimGeneration &&
    reservation.claimAssertionJti === context.claimAssertionJti &&
    reservation.claimLeaseUntil === context.claimLeaseUntil &&
    IDENTIFIER.test(reservation.reservationAssertionJti ?? "") &&
    KEY_ID.test(reservation.reservationKeyId ?? "") &&
    typeof reservation.reservationAssertion === "string" &&
    reservation.reservationAssertion.length > 0 &&
    reservation.reservationAssertion.length <= 4096 &&
    Number.isSafeInteger(reservation.reservedAt) && reservation.reservedAt > 0;
}
function registryFailure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}
function validateRegistryPreparationBody(body) {
  if (!hasExactKeys(body, ["expected", "registryAdmission", "schedulerAssertion"]) ||
      typeof body.schedulerAssertion !== "string" ||
      !hasExactKeys(body.expected, EXPECTED_KEYS)) {
    throw registryFailure(400, "INVALID_REGISTRY_PREPARATION_REQUEST", "Registry preparation request schema is invalid.");
  }
  try {
    validateExpected(body.expected);
  } catch {
    throw registryFailure(400, "INVALID_REGISTRY_PREPARATION_REQUEST", "Registry preparation task scope is invalid.");
  }
  if (body.expected.action !== "task.create") {
    throw registryFailure(400, "INVALID_REGISTRY_PREPARATION_REQUEST", "Registry preparation is restricted to task creation.");
  }
  for (const key of ["taskDigest", "resourceDigest", "idempotencyKeyDigest", "inputHash"]) {
    if (!SHA256.test(body.expected[key] ?? "")) {
      throw registryFailure(400, "INVALID_REGISTRY_PREPARATION_REQUEST", "Registry preparation task digests are invalid.");
    }
  }
  const requested = body.registryAdmission;
  if (!hasExactKeys(requested, REGISTRY_ADMISSION_KEYS) ||
      !/^op-[a-f0-9]{64}$/.test(requested.operationId ?? "") ||
      typeof requested.outboxId !== "string" || !IDENTIFIER.test(requested.outboxId) ||
      !Number.isSafeInteger(requested.attemptNumber) || requested.attemptNumber < 1 || requested.attemptNumber > 8 ||
      typeof requested.requestDigest !== "string" || !SHA256.test(requested.requestDigest)) {
    throw registryFailure(400, "INVALID_REGISTRY_PREPARATION_REQUEST", "Registry operation scope is invalid.");
  }
}

async function handleRegistryPreparationRequest(request, env) {
  if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
  }
  let body;
  try {
    body = await readJsonLimited(request, MAX_JSON_BYTES);
    validateRegistryPreparationBody(body);
  } catch (error) {
    return jsonError(error?.status ?? 400, error?.code ?? "INVALID_REGISTRY_PREPARATION_REQUEST",
      error?.status === 413 ? "Request too large." : "Registry preparation request schema is invalid.");
  }
  try {
    const result = await prepareRegistryAdmission(body, env);
    return Response.json(result, { status: 200, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  } catch (error) {
    return jsonError(error?.status ?? 503, typeof error?.code === "string" ? error.code : "REGISTRY_PREPARATION_FAILED",
      error?.status === 401 ? "Preflight Scheduler assertion was rejected."
        : error?.status === 409 ? "Registry preparation evidence is inconsistent."
        : "Registry preparation service is unavailable.");
  }
}

function validateRegistryReservationBody(body) {
  if (!hasExactKeys(body, ["expected", "registryAdmission", "schedulerAssertion"]) ||
      typeof body.schedulerAssertion !== "string" ||
      !hasExactKeys(body.expected, REGISTRY_EXPECTED_KEYS)) {
    throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry reservation request schema is invalid.");
  }
  try {
    validateExpected(body.expected, { allowRegistryLinkage: true });
  } catch {
    throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry reservation task scope is invalid.");
  }
  for (const key of ["principalId", "tenantId", "projectId", "taskId", "action", "admissionId"]) {
    if (typeof body.expected[key] !== "string" || !IDENTIFIER.test(body.expected[key])) {
      throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry reservation task identifiers are invalid.");
    }
  }
  if (body.expected.action !== "task.create") {
    throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry reservation is restricted to task creation admissions.");
  }
  for (const key of ["taskDigest", "resourceDigest", "idempotencyKeyDigest", "inputHash", "registryLinkageDigest"]) {
    if (typeof body.expected[key] !== "string" || !SHA256.test(body.expected[key])) {
      throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry reservation task digests are invalid.");
    }
  }
  const requested = body.registryAdmission;
  if (!hasExactKeys(requested, REGISTRY_ADMISSION_KEYS) ||
      !/^op-[a-f0-9]{64}$/.test(requested.operationId ?? "") ||
      typeof requested.outboxId !== "string" || !IDENTIFIER.test(requested.outboxId) ||
      !Number.isSafeInteger(requested.attemptNumber) || requested.attemptNumber < 1 || requested.attemptNumber > 8 ||
      typeof requested.requestDigest !== "string" || !SHA256.test(requested.requestDigest)) {
    throw registryFailure(400, "INVALID_REGISTRY_RESERVATION_REQUEST", "Registry operation scope is invalid.");
  }
}
function loadRegistryReservationSigningKey(env, nowMs) {
  let privateKeys;
  let statuses;
  try {
    privateKeys = JSON.parse(env?.PLATFORM_ADMISSION_REGISTRY_RESERVATION_PRIVATE_KEYS);
    statuses = JSON.parse(env?.PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEY_STATUS);
  } catch {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation signing configuration is unavailable.");
  }
  const activeKid = env?.PLATFORM_ADMISSION_REGISTRY_RESERVATION_ACTIVE_KID;
  if (!isRecord(privateKeys) || Object.keys(privateKeys).length !== 1 ||
      !isRecord(statuses) || Object.keys(statuses).length < 1 || Object.keys(statuses).length > 4 ||
      !KEY_ID.test(activeKid ?? "") || Object.keys(privateKeys)[0] !== activeKid ||
      Object.keys(statuses).some(key => !KEY_ID.test(key)) ||
      Object.keys(statuses).filter(key => statuses[key]?.status === "active").length !== 1 ||
      statuses[activeKid]?.status !== "active" ||
      Object.entries(statuses).some(([, entry]) =>
        !isRecord(entry) ||
        (entry.status === "active" && Object.keys(entry).length !== 1) ||
        (entry.status === "revoked" &&
          (Object.keys(entry).length !== 2 || !Number.isSafeInteger(entry.revokedAt) || entry.revokedAt <= 0)) ||
        (entry.status === "verify_only" &&
          (Object.keys(entry).length !== 2 || !Number.isSafeInteger(entry.verifyOnlyUntil) ||
           entry.verifyOnlyUntil <= 0 || entry.verifyOnlyUntil > nowMs + MAX_KEY_GRACE_MS)) ||
        !["active", "verify_only", "revoked"].includes(entry.status))) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation key policy is invalid.");
  }
  if (typeof env?.PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEYSET_VERSION !== "string" ||
      !/^[1-9][0-9]{0,14}$/.test(env.PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEYSET_VERSION)) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation keyset version is invalid.");
  }
  const privateJwk = privateKeys[activeKid];
  if (!isRecord(privateJwk) || Object.keys(privateJwk).sort().join(",") !== "crv,d,ext,key_ops,kty,x" ||
      privateJwk.kty !== "OKP" || privateJwk.crv !== "Ed25519" || privateJwk.ext !== true ||
      !Array.isArray(privateJwk.key_ops) || privateJwk.key_ops.length !== 1 || privateJwk.key_ops[0] !== "sign" ||
      !/^[A-Za-z0-9_-]{43}$/.test(privateJwk.x ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(privateJwk.d ?? "")) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation private key material is invalid.");
  }
  function requiredKeySet(name, privateRequired) {
    let keys;
    try {
      keys = JSON.parse(env?.[name] ?? "");
    } catch {
      throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation key-separation configuration is malformed.");
    }
    const entries = isRecord(keys) ? Object.entries(keys) : [];
    const expectedKeys = privateRequired
      ? ["crv", "d", "ext", "key_ops", "kty", "x"]
      : ["crv", "ext", "key_ops", "kty", "x"];
    const expectedOperation = privateRequired ? "sign" : "verify";
    const seenPublicMaterial = new Set();
    if (entries.length < 1 || entries.length > 4 ||
        entries.some(([kid, jwk]) => {
          if (!KEY_ID.test(kid) || !isRecord(jwk) ||
              !hasExactOwnKeys(jwk, expectedKeys) ||
              jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.ext !== true ||
              !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 ||
              jwk.key_ops[0] !== expectedOperation ||
              !/^[A-Za-z0-9_-]{43}$/.test(jwk.x ?? "") ||
              (privateRequired && !/^[A-Za-z0-9_-]{43}$/.test(jwk.d ?? "")) ||
              seenPublicMaterial.has(jwk.x)) return true;
          seenPublicMaterial.add(jwk.x);
          return false;
        })) {
      throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED", "Registry reservation key-separation keyset is invalid.");
    }
    return entries.map(([, jwk]) => jwk);
  }

  // Both independent trust domains are required inputs. Missing or malformed
  // keysets must never turn key separation into a skipped check.
  const directoryPrivateKeys = requiredKeySet("PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS", true);
  const schedulerPublicKeys = requiredKeySet("PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS", false);
  if ([...directoryPrivateKeys, ...schedulerPublicKeys].some(key => key.x === privateJwk.x)) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_KEY_REUSE", "Registry reservation signing key must be independent from Scheduler and Directory policy keys.");
  }
  return { activeKid, privateJwk, statuses, keysetVersion: Number(env.PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEYSET_VERSION) };
}
function loadRegistryReservationVerificationKeys(env, signingKey) {
  let publicKeys;
  const configured = env?.PLATFORM_ADMISSION_REGISTRY_RESERVATION_PUBLIC_KEYS;
  if (configured === undefined || configured === null || configured === "") {
    const activePublicJwk = { ...signingKey.privateJwk, key_ops: ["verify"] };
    delete activePublicJwk.d;
    publicKeys = { [signingKey.activeKid]: activePublicJwk };
  } else {
    try {
      publicKeys = JSON.parse(configured);
    } catch {
      throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED",
        "Registry reservation verification keyset is malformed.");
    }
  }
  if (!isRecord(publicKeys) || Object.keys(publicKeys).length < 1 || Object.keys(publicKeys).length > 4) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED",
      "Registry reservation verification keyset is invalid.");
  }
  const seen = new Set();
  for (const [kid, jwk] of Object.entries(publicKeys)) {
    if (!KEY_ID.test(kid) || !isRecord(jwk) ||
        !hasExactOwnKeys(jwk, ["crv", "ext", "key_ops", "kty", "x"]) ||
        jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.ext !== true ||
        !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify" ||
        !/^[A-Za-z0-9_-]{43}$/.test(jwk.x ?? "") ||
        !Object.prototype.hasOwnProperty.call(signingKey.statuses, kid) ||
        seen.has(jwk.x)) {
      throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED",
        "Registry reservation verification keyset contains invalid or unbound key material.");
    }
    seen.add(jwk.x);
  }
  if (publicKeys[signingKey.activeKid]?.x !== signingKey.privateJwk.x ||
      Object.entries(signingKey.statuses).some(([kid, status]) =>
        status.status === "verify_only" && !Object.prototype.hasOwnProperty.call(publicKeys, kid))) {
    throw registryFailure(503, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED",
      "Registry reservation verification keyset does not cover the active and retained verification keys.");
  }
  return { publicKeys, keyStatus: signingKey.statuses };
}
function registryAcceptanceReceiptPayload(receipt) {
  return {
    v: receipt.v, type: receipt.type, admissionId: receipt.admissionId,
    tenantId: receipt.tenantId, environment: receipt.environment, operationId: receipt.operationId,
    operationType: receipt.operationType, projectId: receipt.projectId, taskId: receipt.taskId,
    schedulerNamespace: receipt.schedulerNamespace, scheduledWindow: receipt.scheduledWindow,
    attemptNumber: receipt.attemptNumber, permitJti: receipt.permitJti,
    registryOperationDigest: receipt.registryOperationDigest, tenantRevision: receipt.tenantRevision,
    pauseEpoch: receipt.pauseEpoch, policyVersion: receipt.policyVersion,
    permitKeyPolicyRevision: receipt.permitKeyPolicyRevision,
    acceptanceEvent: receipt.acceptanceEvent, changeReceipt: receipt.changeReceipt,
  };
}
async function validateRegistryAcceptanceReceipt(receipt, scope) {
  if (!hasExactKeys(receipt, REGISTRY_RECEIPT_KEYS) || receipt.found !== true || receipt.valid !== true ||
      receipt.v !== 1 || receipt.type !== "tenant-registry.permit-admission.acceptance" ||
      receipt.tenantId !== scope.tenantId || receipt.environment !== scope.environment ||
      receipt.operationId !== scope.operationId || receipt.operationType !== scope.operationType ||
      receipt.projectId !== scope.projectId || receipt.taskId !== scope.taskId ||
      receipt.schedulerNamespace !== scope.schedulerNamespace || receipt.scheduledWindow !== scope.scheduledWindow ||
      receipt.attemptNumber !== scope.attemptNumber || receipt.registryOperationDigest !== scope.requestDigest ||
      !/^pa-[a-f0-9]{64}$/.test(receipt.admissionId ?? "") ||
      receipt.admissionId !== "pa-" + receipt.operationId.slice(3) ||
      !IDENTIFIER.test(receipt.permitJti ?? "") ||
      !Number.isSafeInteger(receipt.tenantRevision) || receipt.tenantRevision < 1 ||
      !Number.isSafeInteger(receipt.pauseEpoch) || receipt.pauseEpoch < 0 ||
      typeof receipt.policyVersion !== "string" || receipt.policyVersion.length < 1 ||
      !Number.isSafeInteger(receipt.permitKeyPolicyRevision) || receipt.permitKeyPolicyRevision < 1 ||
      !SHA256.test(receipt.acceptanceReceiptDigest ?? "")) {
    throw registryFailure(409, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID", "TenantRegistry acceptance receipt does not match the requested operation.");
  }
  const event = receipt.acceptanceEvent;
  const change = receipt.changeReceipt;
  if (!hasExactKeys(event, ACCEPTANCE_EVENT_KEYS) || event.eventId !== change?.eventId ||
      event.aggregateId !== scope.tenantId + ":" + scope.operationId || event.aggregateRevision !== 1 ||
      event.eventType !== "tenant.permit.admission.reserved" || event.fromState !== null ||
      event.toState !== "RESERVED" || event.actorOrServiceIdentity !== "tenant-registry-permit-admitter" ||
      event.reasonCode !== "permit_admission_reserved" || event.requestDigest !== scope.requestDigest ||
      !IDENTIFIER.test(event.assertionJti ?? "") || !IDENTIFIER.test(event.eventId ?? "") ||
      !Number.isSafeInteger(event.createdAt) || event.createdAt < 1 ||
      !hasExactKeys(change, CHANGE_RECEIPT_KEYS) || change.changeId !== receipt.admissionId ||
      !SHA256.test(change.requestDigest ?? "") || change.createdAt !== event.createdAt || !isRecord(change.result)) {
    throw registryFailure(409, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID", "TenantRegistry acceptance event or change receipt is inconsistent.");
  }
  const expectedResult = {
    accepted: true, tenantId: scope.tenantId, environment: scope.environment,
    operationId: scope.operationId, operationType: scope.operationType, projectId: scope.projectId,
    taskId: scope.taskId, schedulerNamespace: scope.schedulerNamespace, scheduledWindow: scope.scheduledWindow,
    attemptNumber: scope.attemptNumber, permitJti: receipt.permitJti, requestDigest: scope.requestDigest,
    tenantRevision: receipt.tenantRevision, pauseEpoch: receipt.pauseEpoch, policyVersion: receipt.policyVersion,
    permitKeyPolicyRevision: receipt.permitKeyPolicyRevision, permitSigningEnabled: false,
    permitIssued: false, scopeLocked: true, admissionId: receipt.admissionId, eventId: event.eventId,
  };
  if (canonicalJson(change.result) !== canonicalJson(expectedResult)) {
    throw registryFailure(409, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID", "TenantRegistry change receipt result is inconsistent.");
  }
  const digest = await sha256Canonical(registryAcceptanceReceiptPayload(receipt));
  if (digest !== receipt.acceptanceReceiptDigest) {
    throw registryFailure(409, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID", "TenantRegistry acceptance receipt digest verification failed.");
  }
  return digest;
}
async function readRegistryAdmissionEvidence(expected, requested, env, nowMs) {
  const environment = env?.TENANT_REGISTRY_ENVIRONMENT;
  if (!(environment === "staging" || environment === "production")) {
    throw registryFailure(503, "TENANT_REGISTRY_ENVIRONMENT_UNAVAILABLE", "TenantRegistry environment is not explicitly configured.");
  }
  let context;
  try {
    const directory = createTenantDirectoryAdapters(env?.TENANT_DIRECTORY, expected.tenantId);
    context = await directory.registryAdmissionStore.getReservationContext({
      attemptNumber: requested.attemptNumber, environment, operationId: requested.operationId,
      outboxId: requested.outboxId, requestDigest: requested.requestDigest, tenantId: expected.tenantId,
    });
  } catch {
    throw registryFailure(503, "TENANT_DIRECTORY_CONTEXT_UNAVAILABLE", "TenantDirectory claim context could not be read.");
  }
  if (!hasExactKeys(context, REGISTRY_CONTEXT_KEYS) || context.found !== true || context.valid !== true ||
      !validRegistryReservationContext(context.reservation, context, expected) ||
      context.tenantId !== expected.tenantId || context.environment !== environment ||
      context.operationId !== requested.operationId || context.outboxId !== requested.outboxId ||
      context.attemptNumber !== requested.attemptNumber || context.registryOperationDigest !== requested.requestDigest ||
      context.projectId !== expected.projectId || context.taskId !== expected.taskId ||
      context.operationType !== "execution_start" ||
      typeof context.schedulerNamespace !== "string" || context.schedulerNamespace.length < 1 ||
      typeof context.scheduledWindow !== "string" || context.scheduledWindow.length < 1 ||
      context.claimPrincipal !== "orchestrator-ledger" ||
      !IDENTIFIER.test(context.claimRequestId ?? "") || !IDENTIFIER.test(context.claimAssertionJti ?? "") ||
      !IDENTIFIER.test(context.claimEventId ?? "") ||
      !Number.isSafeInteger(context.claimGeneration) || context.claimGeneration < 1 ||
      !Number.isSafeInteger(context.claimLeaseUntil) || context.claimLeaseUntil <= nowMs) {
    throw registryFailure(409, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID", "TenantDirectory did not confirm a live, exact Registry claim.");
  }
  const registryNamespace = env?.TENANT_REGISTRY;
  if (!registryNamespace || typeof registryNamespace.idFromName !== "function" || typeof registryNamespace.get !== "function") {
    throw registryFailure(503, "TENANT_REGISTRY_UNAVAILABLE", "TenantRegistry binding is unavailable.");
  }
  let receipt;
  try {
    const registry = registryNamespace.get(registryNamespace.idFromName(environment));
    receipt = await registry.getPermitAdmissionAcceptanceReceipt({
      tenantId: expected.tenantId, operationId: requested.operationId, requestDigest: requested.requestDigest,
    });
  } catch {
    throw registryFailure(503, "TENANT_REGISTRY_RECEIPT_UNAVAILABLE", "TenantRegistry acceptance receipt could not be read.");
  }
  const receiptScope = {
    tenantId: expected.tenantId, environment, operationId: requested.operationId,
    operationType: context.operationType, projectId: expected.projectId, taskId: expected.taskId,
    schedulerNamespace: context.schedulerNamespace, scheduledWindow: context.scheduledWindow,
    attemptNumber: requested.attemptNumber, requestDigest: requested.requestDigest,
  };
  const acceptanceReceiptDigest = await validateRegistryAcceptanceReceipt(receipt, receiptScope);
  if (context.reservation.found === true &&
      context.reservation.registryAcceptanceReceiptDigest !== acceptanceReceiptDigest) {
    throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
      "Persisted TenantDirectory reservation does not match the current TenantRegistry acceptance receipt.");
  }
  const linkage = {
    linkageVersion: 1, tenantId: context.tenantId, projectId: context.projectId, taskId: context.taskId,
    environment: context.environment, admissionId: expected.admissionId, operationId: context.operationId,
    outboxId: context.outboxId, attemptNumber: context.attemptNumber,
    registryOperationDigest: context.registryOperationDigest,
    registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
    claimRequestId: context.claimRequestId, claimPrincipal: context.claimPrincipal,
    claimGeneration: context.claimGeneration, claimAssertionJti: context.claimAssertionJti,
    claimLeaseUntil: context.claimLeaseUntil,
  };
  const registryLinkageDigest = await taskRegistryLinkageDigest(linkage);
  if (context.reservation.found === true &&
      context.reservation.registryLinkageDigest !== registryLinkageDigest) {
    throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
      "Persisted TenantDirectory reservation does not match the recomputed Registry linkage digest.");
  }
  return { environment, context, acceptanceReceiptDigest, registryLinkageDigest, linkage };
}

async function prepareRegistryAdmission(body, env) {
  const nowMs = Date.now();
  let scheduler;
  try {
    scheduler = await verifyPlatformSchedulerAssertion(
      body.schedulerAssertion, body.expected, env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
      nowMs, { keyStatusSet: env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS },
    );
  } catch {
    throw registryFailure(401, "SCHEDULER_ASSERTION_REJECTED", "Preflight Scheduler assertion is invalid.");
  }
  const evidence = await readRegistryAdmissionEvidence(body.expected, body.registryAdmission, env, nowMs);
  if (scheduler.claims.sub !== "orchestrator-scheduler" ||
      scheduler.claims.operation !== "issueTaskAdmission" ||
      scheduler.claims.admissionId !== body.expected.admissionId) {
    throw registryFailure(401, "SCHEDULER_ASSERTION_REJECTED", "Preflight Scheduler assertion scope is invalid.");
  }
  return {
    prepared: true,
    admissionId: body.expected.admissionId,
    tenantId: body.expected.tenantId,
    operationId: body.registryAdmission.operationId,
    outboxId: body.registryAdmission.outboxId,
    attemptNumber: body.registryAdmission.attemptNumber,
    registryAcceptanceReceiptDigest: evidence.acceptanceReceiptDigest,
    registryLinkageDigest: evidence.registryLinkageDigest,
    claimGeneration: evidence.context.claimGeneration,
    claimLeaseUntil: evidence.context.claimLeaseUntil,
  };
}

async function verifyPersistedRegistryReservation(evidence, expected, env, nowMs) {
  const { context, acceptanceReceiptDigest, registryLinkageDigest } = evidence;
  if (context.reservation?.found !== true) {
    throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_REQUIRED",
      "A persisted Registry admission reservation is required before Directory authorization.");
  }
  if (registryLinkageDigest !== expected.registryLinkageDigest) {
    throw registryFailure(409, "REGISTRY_LINKAGE_DIGEST_MISMATCH",
      "Directory authorization does not bind the verified Registry linkage.");
  }
  const signingKey = loadRegistryReservationSigningKey(env, nowMs);
  const verificationKeys = loadRegistryReservationVerificationKeys(env, signingKey);
  const persistedReservationExpected = {
    admissionId: expected.admissionId,
    tenantId: context.tenantId,
    projectId: context.projectId,
    taskId: context.taskId,
    environment: context.environment,
    operationId: context.operationId,
    outboxId: context.outboxId,
    attemptNumber: context.attemptNumber,
    registryOperationDigest: context.registryOperationDigest,
    registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
    registryLinkageDigest,
    claimRequestId: context.claimRequestId,
    claimPrincipal: context.claimPrincipal,
    claimGeneration: context.claimGeneration,
    claimAssertionJti: context.claimAssertionJti,
    claimLeaseUntil: context.claimLeaseUntil,
  };
  let persisted;
  try {
    persisted = await verifyRegistryAdmissionReservationAssertion(
      context.reservation.reservationAssertion,
      verificationKeys.publicKeys,
      verificationKeys.keyStatus,
      persistedReservationExpected,
      nowMs,
    );
  } catch {
    throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
      "Persisted TenantDirectory reservation assertion failed cryptographic or scope verification.");
  }
  if (persisted.jti !== context.reservation.reservationAssertionJti ||
      persisted.keyId !== context.reservation.reservationKeyId) {
    throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
      "Persisted TenantDirectory reservation assertion metadata is inconsistent.");
  }
  return persisted;
}

async function authorizeRegistryAndSign(body, env) {
  const nowMs = Date.now();
  const evidence = await readRegistryAdmissionEvidence(body.expected, body.registryAdmission, env, nowMs);
  await verifyPersistedRegistryReservation(evidence, {
    ...body.expected,
    operationId: body.registryAdmission.operationId,
    outboxId: body.registryAdmission.outboxId,
    attemptNumber: body.registryAdmission.attemptNumber,
    registryOperationDigest: body.registryAdmission.requestDigest,
    environment: evidence.environment,
  }, env, nowMs);
  return authorizeAndSign(
    body, env, body.expected.registryLinkageDigest, evidence.context.claimLeaseUntil,
  );
}

async function reserveRegistryAdmission(body, env) {
  const nowMs = Date.now();
  const signingKey = loadRegistryReservationSigningKey(env, nowMs);
  const expected = body.expected;
  const requested = body.registryAdmission;
  const evidence = await readRegistryAdmissionEvidence(expected, requested, env, nowMs);
  const { environment, context, acceptanceReceiptDigest, registryLinkageDigest, linkage } = evidence;
  if (registryLinkageDigest !== expected.registryLinkageDigest) {
    throw registryFailure(409, "REGISTRY_LINKAGE_DIGEST_MISMATCH", "Scheduler task scope does not bind the verified Registry linkage.");
  }
  let scheduler;
  try {
    scheduler = await verifyPlatformSchedulerAssertion(
      body.schedulerAssertion, expected, env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
      nowMs, { keyStatusSet: env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS },
    );
  } catch {
    throw registryFailure(401, "SCHEDULER_ASSERTION_REJECTED", "Scheduler assertion does not bind the verified Registry linkage.");
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = Math.min(issuedAt + 20, Math.floor(context.claimLeaseUntil / 1000));
  if (expiresAt <= issuedAt || scheduler.claims.exp <= issuedAt) {
    throw registryFailure(409, "REGISTRY_CLAIM_LEASE_EXPIRED", "Registry claim lease or Scheduler assertion expired before reservation.");
  }
  const reservationLinkageClaims = { ...linkage };
  delete reservationLinkageClaims.linkageVersion;
  if (context.reservation.found === true) {
    const verificationKeys = loadRegistryReservationVerificationKeys(env, signingKey);
    const persistedReservationExpected = {
      admissionId: expected.admissionId,
      tenantId: context.tenantId,
      projectId: context.projectId,
      taskId: context.taskId,
      environment: context.environment,
      operationId: context.operationId,
      outboxId: context.outboxId,
      attemptNumber: context.attemptNumber,
      registryOperationDigest: context.registryOperationDigest,
      registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
      registryLinkageDigest,
      claimRequestId: context.claimRequestId,
      claimPrincipal: context.claimPrincipal,
      claimGeneration: context.claimGeneration,
      claimAssertionJti: context.claimAssertionJti,
      claimLeaseUntil: context.claimLeaseUntil,
    };
    let persisted;
    try {
      persisted = await verifyRegistryAdmissionReservationAssertion(
        context.reservation.reservationAssertion,
        verificationKeys.publicKeys,
        verificationKeys.keyStatus,
        persistedReservationExpected,
        nowMs,
      );
    } catch {
      throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
        "Persisted TenantDirectory reservation assertion failed cryptographic or scope verification.");
    }
    if (persisted.jti !== context.reservation.reservationAssertionJti ||
        persisted.keyId !== context.reservation.reservationKeyId) {
      throw registryFailure(409, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH",
        "Persisted TenantDirectory reservation assertion metadata is inconsistent.");
    }
  }
  const reservationAssertionJti = "reservation-" + crypto.randomUUID();
  const assertion = await createRegistryAdmissionReservationAssertion(signingKey.privateJwk, signingKey.activeKid, {
    v: 1, iss: "platform-admission-directory-signer", aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer", operation: "reserveRegistryAdmission",
    ...reservationLinkageClaims, registryAcceptanceReceiptDigest: acceptanceReceiptDigest, registryLinkageDigest,
    jti: reservationAssertionJti, iat: issuedAt, exp: expiresAt,
  });
  let reserved;
  try {
    const directory = createTenantDirectoryAdapters(env?.TENANT_DIRECTORY, expected.tenantId);
    reserved = await directory.registryAdmissionStore.reserveRegistryAdmission({
      admissionId: expected.admissionId, assertion, attemptNumber: context.attemptNumber,
      operationId: context.operationId, outboxId: context.outboxId, tenantId: context.tenantId,
    });
  } catch (error) {
    const conflict = typeof error?.code === "string" &&
      (error.code.includes("CONFLICT") || error.code.includes("SCOPE_MISMATCH") || error.code.includes("ASSERTION_REJECTED"));
    throw registryFailure(conflict ? 409 : 503,
      conflict ? error.code : "TENANT_DIRECTORY_RESERVATION_UNAVAILABLE",
      "TenantDirectory did not confirm Registry admission reservation.");
  }
  if (!reserved || reserved.reserved !== true || reserved.admissionId !== expected.admissionId ||
      reserved.operationId !== context.operationId || reserved.outboxId !== context.outboxId ||
      reserved.attemptNumber !== context.attemptNumber ||
      reserved.registryOperationDigest !== context.registryOperationDigest ||
      reserved.registryAcceptanceReceiptDigest !== acceptanceReceiptDigest ||
      reserved.registryLinkageDigest !== registryLinkageDigest ||
      reserved.claimRequestId !== context.claimRequestId ||
      reserved.claimGeneration !== context.claimGeneration) {
    throw registryFailure(503, "TENANT_DIRECTORY_RESERVATION_UNCONFIRMED", "TenantDirectory reservation persistence could not be confirmed.");
  }
  return {
    reserved: true, replay: reserved.replay === true, admissionId: expected.admissionId,
    tenantId: context.tenantId, operationId: context.operationId, outboxId: context.outboxId,
    attemptNumber: context.attemptNumber, registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
    registryLinkageDigest, claimGeneration: context.claimGeneration,
    keyId: signingKey.activeKid, keysetVersion: signingKey.keysetVersion,
  };
}
async function handleRegistryReservationRequest(request, env) {
  if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
  }
  let body;
  try {
    body = await readJsonLimited(request, MAX_JSON_BYTES);
    validateRegistryReservationBody(body);
  } catch (error) {
    return jsonError(error?.status ?? 400, error?.code ?? "INVALID_REGISTRY_RESERVATION_REQUEST",
      error?.status === 413 ? "Request too large." : "Registry reservation request schema is invalid.");
  }
  try {
    const result = await reserveRegistryAdmission(body, env);
    return Response.json(result, { status: 201, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  } catch (error) {
    return jsonError(error?.status ?? 503, typeof error?.code === "string" ? error.code : "REGISTRY_RESERVATION_FAILED",
      error?.status === 401 ? "Scheduler assertion was rejected."
        : error?.status === 409 ? "Registry reservation proof or claim is inconsistent."
        : "Registry reservation service is unavailable.");
  }
}

async function handleRegistryAuthorizationRequest(request, env) {
  if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
  }
  let body;
  try {
    body = await readJsonLimited(request, MAX_JSON_BYTES);
    validateRegistryReservationBody(body);
  } catch (error) {
    return jsonError(error?.status ?? 400, "INVALID_REGISTRY_AUTHORIZATION_REQUEST",
      error?.status === 413 ? "Request too large." : "Registry authorization request schema is invalid.");
  }
  try {
    const result = await authorizeRegistryAndSign(body, env);
    return Response.json(result, {
      status: 201,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  } catch (error) {
    return jsonError(error?.status ?? 503,
      typeof error?.code === "string" ? error.code : "REGISTRY_AUTHORIZATION_FAILED",
      error?.status === 401 ? "Scheduler assertion was rejected."
        : error?.status === 403 ? "TenantDirectory denied task creation."
        : error?.status === 409 ? "Registry reservation or linkage evidence is inconsistent."
        : "Registry authorization service is unavailable.");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/internal/v1/prepare-registry-admission") {
      return handleRegistryPreparationRequest(request, env);
    }
    if (url.pathname === "/internal/v1/reserve-registry-admission") {
      return handleRegistryReservationRequest(request, env);
    }
    if (url.pathname === "/internal/v1/authorize-registry") {
      return handleRegistryAuthorizationRequest(request, env);
    }
    if (url.pathname !== "/internal/v1/authorize") return jsonError(404, "NOT_FOUND", "Route not found.");
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
    }
    let body;
    try {
      body = await readJsonLimited(request, MAX_JSON_BYTES);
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
      const message = status === 401 ? "Scheduler proof is invalid or expired."
        : status === 403 ? "TenantDirectory denied the requested scope."
        : status === 409 ? "Tenant membership changed during authorization."
        : "Directory authorization service is unavailable.";
      return jsonError(status, code, message);
    }
  },
};
