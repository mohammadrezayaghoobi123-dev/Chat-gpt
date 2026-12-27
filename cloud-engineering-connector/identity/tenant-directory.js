import { DurableObject } from "cloudflare:workers";
import { verifyTenantDirectoryAdminAssertion } from "./tenant-directory-assertion.js";
import {
  admissionTextDigest,
  createHumanTaskAdmissionGrant,
  taskAdmissionDigest,
  taskAdmissionGrantDigest,
} from "../orchestrator-admission.js";
import { verifyWorkerAssertion } from "../orchestrator-worker-identity.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createTenantDirectorySignerAssertion } from "./tenant-directory-signer-assertion.js";
import { createMembershipRevocationTransitionAssertion } from "../orchestrator-authorization-transition.js";
import { verifyRegistryAdmissionReservationAssertion, verifyHistoricalRegistryAdmissionReservationAssertion } from "./registry-admission-reservation-assertion.js";
import { applyNullableUniqueColumnMigration } from "../sqlite-migration-helpers.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const POLICY_EFFECTS = new Set(["allow", "deny"]);
const MEMBERSHIP_STATUSES = new Set(["active", "suspended"]);
const POLICY_STATUSES = new Set(["active", "disabled"]);
const START_PERMIT_LIFETIME_SECONDS = 30;
const MAX_LEASE_RENEWAL_MS = 86_400_000;
const LEASE_RENEWAL_RESERVATION_TTL_MS = 60_000;
const MAX_EXECUTION_KEY_VERIFY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const EXECUTION_KEY_REVOCATION_REASONS = new Set(["grace_expired", "emergency_compromise", "operator_request"]);
const START_PERMIT_ISSUER = "tenant-directory";
const START_PERMIT_AUDIENCE = "orchestrator-ledger";
const ED25519 = Object.freeze({ name: "Ed25519" });

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}
function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " is invalid.");
  return value;
}
function compareCodeUnits(left, right) {
  // Canonical key ordering must be runtime/ICU independent (UTF-16 code units).
  return left < right ? -1 : left > right ? 1 : 0;
}
function requiredString(value, field, max = 128) {
  if (typeof value !== "string" || value.length < 1 || value.length > max || value.trim() !== value ||
      /[\u0000-\u001f\u007f]/.test(value)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " is invalid.");
  return value;
}
function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "now must be a positive safe integer.");
  return value;
}
function version(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedVersion must be a non-negative safe integer.");
  return value;
}
function nextVersion(currentVersion, subject) {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1 || currentVersion >= Number.MAX_SAFE_INTEGER) {
    throw fail("TENANT_DIRECTORY_VERSION_EXHAUSTED", subject + " version cannot be advanced safely.");
  }
  return currentVersion + 1;
}
function immutableDeleteTrigger(tableName, errorCode) {
  return `CREATE TRIGGER IF NOT EXISTS ${tableName}_no_delete BEFORE DELETE ON ${tableName} BEGIN SELECT RAISE(ABORT, '${errorCode}'); END`;
}

function appendOnlyTableTriggers(tableName, errorCode) {
  return [
    `CREATE TRIGGER IF NOT EXISTS ${tableName}_no_update BEFORE UPDATE ON ${tableName} BEGIN SELECT RAISE(ABORT, '${errorCode}'); END`,
    immutableDeleteTrigger(tableName, errorCode),
  ];
}

function uniqueInsertTrigger(tableName, alias, predicate, errorCode) {
  return `CREATE TRIGGER IF NOT EXISTS ${tableName}_no_replace BEFORE INSERT ON ${tableName} WHEN EXISTS(SELECT 1 FROM ${tableName} ${alias} WHERE ${predicate}) BEGIN SELECT RAISE(ABORT, '${errorCode}'); END`;
}

function defaultDeny({
  principalId, tenantId, projectId, action, resourceDigest,
  membershipId = null, membershipVersion = null, policyScopeEpoch = 0,
}) {
  return {
    principalId, tenantId, projectId, action, resourceDigest,
    membershipId, membershipVersion, policyScopeEpoch, policyRuleVersion: null,
    effect: "deny",
    decisionId: "default-deny-" + crypto.randomUUID(), policyVersion: "default-deny-v1",
  };
}
function membershipRecord(row) {
  if (!row) return null;
  if (!Number.isSafeInteger(row.version) || row.version < 1) {
    throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted membership version is invalid.");
  }
  return {
    tenantId: row.tenant_id, principalId: row.principal_id, membershipId: row.membership_id,
    role: row.role, status: row.status, version: row.version,
  };
}

function hasCompleteMembershipRevocationIntegrity(sql) {
  const membershipAuthorizationEpochTable = sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_authorization_epochs'",
  ).toArray()[0];
  const membershipRevocationIntentTable = sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_revocation_intents'",
  ).toArray()[0];
  const membershipRevocationGuards = sql.exec(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
    "'tenant_directory_membership_authorization_epochs_no_delete'," +
    "'tenant_directory_membership_authorization_epochs_no_replace'," +
    "'tenant_directory_membership_authorization_epochs_transition_guard'," +
    "'tenant_directory_membership_revocation_intents_no_update'," +
    "'tenant_directory_membership_revocation_intents_no_delete'," +
    "'tenant_directory_membership_revocation_intents_no_replace')",
  ).toArray();
  const missingMembershipAuthorizationEpoch = sql.exec(
    "SELECT 1 AS missing FROM tenant_memberships m LEFT JOIN tenant_directory_membership_authorization_epochs e " +
    "ON e.tenant_id=m.tenant_id AND e.membership_id=m.membership_id AND e.principal_id=m.principal_id " +
    "WHERE e.tenant_id IS NULL LIMIT 1",
  ).toArray()[0];
  return Boolean(membershipAuthorizationEpochTable && membershipRevocationIntentTable) &&
    membershipRevocationGuards.length === 6 && !missingMembershipAuthorizationEpoch;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value, expectedLength = null, maxLength = 4096) {
  if (typeof value !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) ||
      value.length > Math.ceil(maxLength / 3) * 4 + 4) {
    throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The signer returned malformed key material.");
  }
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  if (bytes.length > maxLength || (expectedLength !== null && bytes.length !== expectedLength)) {
    bytes.fill(0);
    throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The signer returned invalid key material length.");
  }
  return bytes;
}

function encodeBase64Url(bytes) {
  return bytesToBase64(bytes).split("=").join("").split("+").join("-").split("/").join("_");
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The signer returned an invalid signature encoding.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = base64ToBytes(normalized + "=".repeat((4 - normalized.length % 4) % 4), expectedLength, 128);
  if (encodeBase64Url(bytes) !== value) {
    bytes.fill(0);
    throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The signer returned a non-canonical signature encoding.");
  }
  return bytes;
}


const REGISTRY_OPERATION_TYPES = new Set(["execution_start"]);
const REGISTRY_PERMIT_MAX_LIFETIME_SECONDS = 30;
const REGISTRY_PERMIT_CLOCK_SKEW_SECONDS = 5;
const REGISTRY_PERMIT_MAX_KEY_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;
const REGISTRY_PERMIT_CLAIM_KEYS = [
  "attemptNumber", "aud", "env", "exp", "iat", "iss", "jti",
  "op", "operationId", "operationType", "pauseEpoch", "permitId",
  "permitKeyPolicyRevision", "policyVersion", "projectId", "purpose",
  "requestDigest", "scheduledWindow", "schedulerNamespace", "taskId",
  "tenantId", "tenantRevision", "v",
].sort(compareCodeUnits);

function decodeRegistryPermitPayload(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) ||
      value.length % 4 === 1 || value.length > 8192) {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit payload encoding is invalid.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  let bytes;
  try {
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  } catch {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit payload encoding is invalid.");
  }
  if (bytes.length > 4096 || encodeBase64Url(bytes) !== value) {
    bytes.fill(0);
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit payload is oversized or non-canonical.");
  }
  return bytes;
}

function parseRegistryPermitVerifierPolicy(env, nowMs) {
  const environment = env?.TENANT_DIRECTORY_ENVIRONMENT;
  if (!["staging", "production"].includes(environment)) {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_UNAVAILABLE", "Tenant Directory environment is not explicitly configured.");
  }

  let parsedKeys;
  let policy;
  try {
    parsedKeys = JSON.parse(env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS ?? "");
    policy = JSON.parse(env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY ?? "");
  } catch {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_UNAVAILABLE", "Registry permit verifier keys or policy are unavailable.");
  }
  if (!parsedKeys || typeof parsedKeys !== "object" || Array.isArray(parsedKeys) ||
      Object.getPrototypeOf(parsedKeys) !== Object.prototype ||
      !policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.getPrototypeOf(policy) !== Object.prototype ||
      Object.keys(policy).sort(compareCodeUnits).join(",") !== "activeKid,revision,verifyOnlyUntil" ||
      !Number.isSafeInteger(policy.revision) || policy.revision < 1 ||
      typeof policy.activeKid !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(policy.activeKid) ||
      !policy.verifyOnlyUntil || typeof policy.verifyOnlyUntil !== "object" ||
      Array.isArray(policy.verifyOnlyUntil) ||
      Object.getPrototypeOf(policy.verifyOnlyUntil) !== Object.prototype) {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry permit key policy is malformed.");
  }

  const entries = Object.entries(parsedKeys);
  if (entries.length < 1 || entries.length > 4) {
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry permit key ring size is invalid.");
  }
  const keys = new Map();
  for (const [kid, encoded] of entries) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid) || typeof encoded !== "string") {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry permit key identifier is invalid.");
    }
    let bytes;
    try {
      bytes = decodeBase64Url(encoded, 32);
    } catch {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry permit public key is malformed.");
    }
    keys.set(kid, bytes);
  }
  if (!keys.has(policy.activeKid)) {
    for (const bytes of keys.values()) bytes.fill(0);
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry active permit key is absent.");
  }

  const graceEntries = Object.entries(policy.verifyOnlyUntil);
  if (graceEntries.length !== keys.size - 1) {
    for (const bytes of keys.values()) bytes.fill(0);
    throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry verification overlap is incomplete.");
  }
  const verifyOnlyUntil = new Map();
  for (const [kid, until] of graceEntries) {
    if (!keys.has(kid) || kid === policy.activeKid ||
        !Number.isSafeInteger(until) || until <= nowMs ||
        until > nowMs + REGISTRY_PERMIT_MAX_KEY_OVERLAP_MS) {
      for (const bytes of keys.values()) bytes.fill(0);
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_POLICY_INVALID", "Registry verification overlap is invalid.");
    }
    verifyOnlyUntil.set(kid, until);
  }
  return {
    environment,
    revision: policy.revision,
    activeKid: policy.activeKid,
    keys,
    verifyOnlyUntil,
  };
}

async function verifyTenantRegistryOperationPermit(env, permit, operationPayload, nowMs) {
  const policy = parseRegistryPermitVerifierPolicy(env, nowMs);
  let payloadBytes;
  let signatureBytes;
  try {
    if (typeof permit !== "string" || permit.length < 1 || permit.length > 12_288) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit is malformed.");
    }
    const parts = permit.split(".");
    if (parts.length !== 4 || parts[0] !== "trp1" ||
        !/^[A-Za-z0-9_-]{1,32}$/.test(parts[1])) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit envelope is malformed.");
    }
    const keyBytes = policy.keys.get(parts[1]);
    if (!keyBytes) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit signing key is not trusted.");
    }
    if (parts[1] !== policy.activeKid) {
      const verifyOnlyUntil = policy.verifyOnlyUntil.get(parts[1]);
      if (!Number.isSafeInteger(verifyOnlyUntil) || verifyOnlyUntil <= nowMs) {
        throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit signing key is outside its verification overlap.");
      }
    }

    payloadBytes = decodeRegistryPermitPayload(parts[2]);
    let payloadText;
    let claims;
    try {
      payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
      claims = JSON.parse(payloadText);
    } catch {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit claims are not valid UTF-8 JSON.");
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        Object.getPrototypeOf(claims) !== Object.prototype ||
        canonicalJson(claims) !== payloadText ||
        Object.keys(claims).sort(compareCodeUnits).join(",") !== REGISTRY_PERMIT_CLAIM_KEYS.join(",")) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit claims are not canonical or contain unexpected fields.");
    }

    const expectedPayloadKeys = [
      "tenantId", "projectId", "taskId", "operationType",
      "schedulerNamespace", "scheduledWindow",
    ];
    if (!operationPayload || typeof operationPayload !== "object" ||
        Array.isArray(operationPayload) ||
        (Object.getPrototypeOf(operationPayload) !== Object.prototype &&
          Object.getPrototypeOf(operationPayload) !== null) ||
        Object.keys(operationPayload).sort(compareCodeUnits).join(",") !== expectedPayloadKeys.slice().sort(compareCodeUnits).join(",")) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry operation payload has an invalid shape.");
    }
    for (const key of expectedPayloadKeys) identifier(operationPayload[key], key);
    if (!REGISTRY_OPERATION_TYPES.has(operationPayload.operationType)) {
      throw fail("TENANT_DIRECTORY_REGISTRY_OPERATION_TYPE_DISABLED", "This Registry operation type is not enabled in Tenant Directory.");
    }

    const operationId = "op-" + await sha256Text(JSON.stringify({
      environment: policy.environment,
      tenantId: operationPayload.tenantId,
      operationType: operationPayload.operationType,
      schedulerNamespace: operationPayload.schedulerNamespace,
      scheduledWindow: operationPayload.scheduledWindow,
    }));
    const requestDigest = await sha256Canonical(operationPayload);
    const expectedClaims = {
      v: 1,
      iss: "tenant-registry",
      aud: "tenant-directory",
      purpose: "tenant-registry-operation",
      op: "acceptRegistryOperation",
      env: policy.environment,
      tenantId: operationPayload.tenantId,
      projectId: operationPayload.projectId,
      taskId: operationPayload.taskId,
      operationType: operationPayload.operationType,
      schedulerNamespace: operationPayload.schedulerNamespace,
      scheduledWindow: operationPayload.scheduledWindow,
      operationId,
      requestDigest,
      permitKeyPolicyRevision: policy.revision,
    };
    for (const [key, value] of Object.entries(expectedClaims)) {
      if (claims[key] !== value) {
        throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit scope or policy claims do not match the operation.");
      }
    }
    if (typeof claims.permitId !== "string" || !IDENTIFIER.test(claims.permitId) ||
        typeof claims.jti !== "string" || !/^trp-jti-[A-Za-z0-9._:-]{1,96}$/.test(claims.jti) ||
        claims.attemptNumber !== 1 ||
        !Number.isSafeInteger(claims.tenantRevision) || claims.tenantRevision < 1 ||
        !Number.isSafeInteger(claims.pauseEpoch) || claims.pauseEpoch < 0 ||
        typeof claims.policyVersion !== "string" || !IDENTIFIER.test(claims.policyVersion) ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit claim values are invalid.");
    }
    const nowSeconds = Math.floor(nowMs / 1000);
    if (claims.exp <= claims.iat ||
        claims.exp - claims.iat > REGISTRY_PERMIT_MAX_LIFETIME_SECONDS ||
        claims.iat > nowSeconds + REGISTRY_PERMIT_CLOCK_SKEW_SECONDS) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit time claims are malformed or in the future.");
    }
    const expired = claims.exp < nowSeconds - REGISTRY_PERMIT_CLOCK_SKEW_SECONDS;

    signatureBytes = decodeBase64Url(parts[3], 64);
    const publicKey = await crypto.subtle.importKey("raw", keyBytes, ED25519, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      ED25519,
      publicKey,
      signatureBytes,
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) {
      throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_INVALID", "Registry permit signature is invalid.");
    }
    return Object.freeze({
      environment: policy.environment,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      operationType: claims.operationType,
      schedulerNamespace: claims.schedulerNamespace,
      scheduledWindow: claims.scheduledWindow,
      operationId: claims.operationId,
      requestDigest: claims.requestDigest,
      permitId: claims.permitId,
      permitJti: claims.jti,
      attemptNumber: claims.attemptNumber,
      tenantRevision: claims.tenantRevision,
      pauseEpoch: claims.pauseEpoch,
      policyVersion: claims.policyVersion,
      permitKeyPolicyRevision: claims.permitKeyPolicyRevision,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      signingKeyId: parts[1],
      expired,
    });
  } finally {
    if (payloadBytes) payloadBytes.fill(0);
    if (signatureBytes) signatureBytes.fill(0);
    for (const bytes of policy.keys.values()) bytes.fill(0);
  }
}

async function sha256Text(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function applyTenantDirectorySchemaMigration(ctx, version, statements) {
  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    const applied = sql.exec(
      "SELECT version FROM tenant_directory_schema_migrations WHERE version=?",
      version,
    ).toArray()[0];
    for (const statement of statements) sql.exec(statement);
    if (!applied) {
      sql.exec(
        "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(?, ?)",
        version,
        Date.now(),
      );
    }
  });
}




function registryClaimEventProvenanceInvalidSql(alias = "e") {
  const validDigest =
    alias + ".request_digest IS NOT NULL AND length(" + alias + ".request_digest)=64 AND " +
    alias + ".request_digest NOT GLOB '*[^0-9a-f]*'";
  const completeProof =
    alias + ".claim_principal='orchestrator-ledger' AND " +
    alias + ".claim_assertion_jti IS NOT NULL AND length(" + alias + ".claim_assertion_jti) BETWEEN 1 AND 128 AND " +
    validDigest + " AND " +
    "EXISTS(SELECT 1 FROM tenant_directory_registry_operations r " +
    "JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=r.operation_id " +
    "AND a.attempt_number=" + alias + ".attempt_number " +
    "WHERE r.operation_id=" + alias + ".operation_id AND r.tenant_id=" + alias + ".tenant_id " +
    "AND r.environment=" + alias + ".environment AND r.request_digest=" + alias + ".request_digest " +
    "AND a.tenant_id=" + alias + ".tenant_id AND a.environment=" + alias + ".environment " +
    "AND a.request_digest=" + alias + ".request_digest)";
  const malformedPresentDigest =
    "(" + alias + ".request_digest IS NOT NULL AND (length(" + alias + ".request_digest)<>64 OR " +
    alias + ".request_digest GLOB '*[^0-9a-f]*'))";
  return malformedPresentDigest + " OR " +
    alias + ".provenance_status NOT IN ('LEGACY_UNVERIFIED','VERIFIED_V16') OR " +
    alias + ".provenance_status IS NULL OR " +
    "((" + completeProof + ") AND " + alias + ".provenance_status<>'VERIFIED_V16') OR " +
    "(" + alias + ".provenance_status='VERIFIED_V16' AND NOT (" + completeProof + "))";
}

function registryClaimEventMatchesOutboxSql(outboxAlias = "o", eventAlias = "e") {
  return eventAlias + ".outbox_id=" + outboxAlias + ".outbox_id AND " +
    eventAlias + ".operation_id=" + outboxAlias + ".operation_id AND " +
    eventAlias + ".attempt_number=" + outboxAlias + ".attempt_number AND " +
    eventAlias + ".tenant_id=" + outboxAlias + ".tenant_id AND " +
    eventAlias + ".environment=" + outboxAlias + ".environment AND " +
    eventAlias + ".claim_request_id=" + outboxAlias + ".claim_request_id AND " +
    eventAlias + ".claim_principal=" + outboxAlias + ".claim_principal AND " +
    eventAlias + ".claim_generation=" + outboxAlias + ".claim_generation AND " +
    eventAlias + ".claim_assertion_jti IS " + outboxAlias + ".claim_assertion_jti AND " +
    eventAlias + ".lease_until=" + outboxAlias + ".lease_until AND EXISTS(" +
    "SELECT 1 FROM tenant_directory_registry_operations r " +
    "JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=r.operation_id " +
    "AND a.attempt_number=" + eventAlias + ".attempt_number " +
    "WHERE r.operation_id=" + eventAlias + ".operation_id AND r.tenant_id=" + eventAlias + ".tenant_id " +
    "AND r.environment=" + eventAlias + ".environment AND r.request_digest=" + eventAlias + ".request_digest " +
    "AND a.tenant_id=" + eventAlias + ".tenant_id AND a.environment=" + eventAlias + ".environment " +
    "AND a.request_digest=" + eventAlias + ".request_digest)";
}

function registryOutboxActiveClaimInvalidSql(alias = "o") {
  return alias + ".claim_principal IS NOT 'orchestrator-ledger' OR " +
    alias + ".claim_request_digest IS NULL OR length(" + alias + ".claim_request_digest)<>64 OR " +
    alias + ".claim_request_digest GLOB '*[^0-9a-f]*' OR " +
    alias + ".claim_assertion_jti IS NULL OR length(" + alias + ".claim_assertion_jti) NOT BETWEEN 1 AND 128 OR " +
    alias + ".lease_until IS NULL OR " + alias + ".lease_until<=0 OR NOT EXISTS(" +
    "SELECT 1 FROM tenant_directory_registry_operation_claim_events e WHERE " +
    registryClaimEventMatchesOutboxSql(alias, "e") + " AND e.request_digest=" + alias + ".claim_request_digest)";
}

function registryClaimEventsTableSql({ includeJti }) {
  return "CREATE TABLE tenant_directory_registry_operation_claim_events (" +
    "claim_event_id TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, operation_id TEXT NOT NULL, attempt_number INTEGER NOT NULL, " +
    "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
    "claim_request_id TEXT NOT NULL, claim_principal TEXT NOT NULL CHECK(claim_principal='orchestrator-ledger'), " +
    (includeJti ? "claim_assertion_jti TEXT, " : "") +
    "claim_generation INTEGER NOT NULL CHECK(claim_generation>0), lease_until INTEGER NOT NULL CHECK(lease_until>0), " +
    "event_type TEXT NOT NULL CHECK(event_type IN ('registry.outbox.claimed','registry.outbox.reclaimed')), " +
    "created_at INTEGER NOT NULL CHECK(created_at>0), UNIQUE(outbox_id, claim_generation), UNIQUE(outbox_id, claim_request_id), " +
    "FOREIGN KEY(outbox_id) REFERENCES tenant_directory_registry_operation_outbox(outbox_id))";
}

function registryClaimEventInsertGuardSql({ requireV15ClaimProof, requireV16Provenance = false }) {
  const proofBinding = requireV15ClaimProof
    ? "AND o.claim_request_digest=NEW.request_digest AND o.claim_assertion_jti=NEW.claim_assertion_jti "
    : "";
  const provenanceBinding = requireV16Provenance ? "AND NEW.provenance_status='VERIFIED_V16' " : "";
  return "CREATE TRIGGER tenant_directory_registry_operation_claim_events_insert_guard " +
    "BEFORE INSERT ON tenant_directory_registry_operation_claim_events " +
    "WHEN NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operation_outbox o " +
    "JOIN tenant_directory_registry_operations r ON r.operation_id=o.operation_id " +
    "JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=o.operation_id AND a.attempt_number=o.attempt_number " +
    "WHERE o.outbox_id=NEW.outbox_id AND o.operation_id=NEW.operation_id AND o.attempt_number=NEW.attempt_number " +
    "AND o.tenant_id=NEW.tenant_id AND o.environment=NEW.environment AND r.tenant_id=NEW.tenant_id " +
    "AND r.environment=NEW.environment AND r.request_digest=NEW.request_digest AND a.request_digest=NEW.request_digest " +
    "AND length(NEW.request_digest)=64 AND NEW.request_digest NOT GLOB '*[^0-9a-f]*' " +
    "AND o.delivery_state='LEASED' AND o.claim_request_id=NEW.claim_request_id " +
    "AND o.claim_principal=NEW.claim_principal AND o.claim_generation=NEW.claim_generation " +
    proofBinding + provenanceBinding + "AND o.lease_until=NEW.lease_until) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_SCOPE_MISMATCH'); END";
}

const TENANT_DIRECTORY_REGISTRY_TABLES = Object.freeze([
  "tenant_directory_registry_operations",
  "tenant_directory_registry_operation_attempts",
  "tenant_directory_registry_operation_outbox",
  "tenant_directory_registry_operation_events",
  "tenant_directory_registry_permit_jtis",
  "tenant_directory_registry_operation_scope_locks",
  "tenant_directory_registry_operation_scope_lock_events",
  "tenant_directory_registry_active_operation_scope_locks",
  "tenant_directory_registry_operation_claim_events",
  "tenant_directory_registry_claim_migration_quarantine",
  "tenant_directory_registry_admission_reservations",
]);
const TENANT_DIRECTORY_REGISTRY_TRIGGERS = Object.freeze([
  "tenant_directory_registry_operations_no_update",
  "tenant_directory_registry_operations_no_delete",
  "tenant_directory_registry_operations_no_replace",
  "tenant_directory_registry_operation_attempts_no_update",
  "tenant_directory_registry_operation_attempts_no_delete",
  "tenant_directory_registry_operation_attempts_no_replace",
  "tenant_directory_registry_operation_outbox_no_delete",
  "tenant_directory_registry_operation_outbox_no_replace",
  "tenant_directory_registry_operation_outbox_update_guard",
  "tenant_directory_registry_operation_events_no_update",
  "tenant_directory_registry_operation_events_no_delete",
  "tenant_directory_registry_operation_events_no_replace",
  "tenant_directory_registry_operation_events_sequence_guard",
  "tenant_directory_registry_permit_jtis_no_update",
  "tenant_directory_registry_permit_jtis_no_delete",
  "tenant_directory_registry_permit_jtis_no_replace",
  "tenant_directory_registry_operation_scope_locks_no_update",
  "tenant_directory_registry_operation_scope_locks_no_delete",
  "tenant_directory_registry_operation_scope_locks_no_replace",
  "tenant_directory_registry_operation_scope_locks_insert_guard",
  "tenant_directory_registry_operation_scope_lock_events_no_update",
  "tenant_directory_registry_operation_scope_lock_events_no_delete",
  "tenant_directory_registry_operation_scope_lock_events_no_replace",
  "tenant_directory_registry_operation_scope_lock_events_insert_guard",
  "tenant_directory_registry_active_operation_scope_locks_no_update",
  "tenant_directory_registry_active_operation_scope_locks_no_replace",
  "tenant_directory_registry_active_operation_scope_locks_insert_guard",
  "tenant_directory_registry_active_operation_scope_locks_delete_guard",
  "tenant_directory_registry_operation_claim_events_no_update",
  "tenant_directory_registry_operation_claim_events_no_delete",
  "tenant_directory_registry_operation_claim_events_no_replace",
  "tenant_directory_registry_operation_claim_events_insert_guard",
  "tenant_directory_registry_claim_migration_quarantine_no_update",
  "tenant_directory_registry_claim_migration_quarantine_no_delete",
  "tenant_directory_registry_claim_migration_quarantine_no_replace",
  "tenant_directory_registry_admission_reservations_no_update",
  "tenant_directory_registry_admission_reservations_no_delete",
  "tenant_directory_registry_admission_reservations_no_replace",
  "tenant_directory_registry_admission_reservations_insert_guard",
  "tenant_directory_registry_admission_reservations_outbox_fence",
]);

function registryOutboxUpdateGuardSql({ requireV15ClaimProof, allowExpiredReclaim }) {
  const claimProof = requireV15ClaimProof
    ? "length(NEW.claim_request_digest)=64 AND NEW.claim_request_digest NOT GLOB '*[^0-9a-f]*' AND " +
      "NEW.claim_assertion_jti IS NOT NULL AND length(NEW.claim_assertion_jti) BETWEEN 1 AND 128 AND "
    : "";
  const retainedProof = requireV15ClaimProof
    ? "AND NEW.claim_request_digest=OLD.claim_request_digest AND NEW.claim_assertion_jti=OLD.claim_assertion_jti "
    : "";
  const expiredReclaim = allowExpiredReclaim
    ? "(OLD.delivery_state='LEASED' AND NEW.delivery_state='LEASED' AND OLD.lease_until IS NOT NULL AND OLD.lease_until<=NEW.updated_at AND " +
      "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND NEW.claim_request_id IS NOT NULL AND " +
      "NEW.claim_request_id<>OLD.claim_request_id AND NEW.claim_principal='orchestrator-ledger' AND NEW.lease_until>NEW.updated_at) OR "
    : "";
  return "CREATE TRIGGER tenant_directory_registry_operation_outbox_update_guard " +
    "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
    "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR OLD.attempt_number<>NEW.attempt_number OR OLD.created_at<>NEW.created_at OR " +
    "NEW.claim_generation<OLD.claim_generation OR NEW.attempt_count<OLD.attempt_count OR NOT (" +
    "(OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND " +
    "NEW.claim_request_id IS NOT NULL AND length(NEW.claim_request_id) BETWEEN 1 AND 128 AND NEW.claim_principal='orchestrator-ledger' AND " +
    claimProof + "NEW.lease_until>NEW.updated_at AND NEW.next_attempt_at<=NEW.updated_at) OR " +
    expiredReclaim +
    "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND " +
    "NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count AND " +
    "NEW.claim_request_id=OLD.claim_request_id AND NEW.claim_principal=OLD.claim_principal " +
    retainedProof + "AND NEW.lease_until=OLD.lease_until)" +
    ") BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END";
}

function registryClaimMigrationQuarantineTableSql() {
  return "CREATE TABLE IF NOT EXISTS tenant_directory_registry_claim_migration_quarantine (" +
    "snapshot_id TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, operation_id TEXT NOT NULL, " +
    "source_schema_version INTEGER NOT NULL CHECK(source_schema_version IN (14,15)), captured_at INTEGER NOT NULL CHECK(captured_at>0), " +
    "snapshot_fidelity TEXT NOT NULL CHECK(snapshot_fidelity IN ('PRE_QUARANTINE','POST_QUARANTINE_OBSERVATION')), " +
    "observed_state TEXT NOT NULL CHECK(observed_state IN ('LEASED','OPERATOR_HOLD')), snapshot_json TEXT NOT NULL, " +
    "UNIQUE(outbox_id, source_schema_version))";
}

const TENANT_DIRECTORY_REGISTRY_CLAIM_INDEXES = Object.freeze([
  {
    name: "tenant_directory_registry_outbox_claim_request_unique",
    table: "tenant_directory_registry_operation_outbox",
    columns: ["tenant_id", "claim_request_id"],
    where: "claim_request_id IS NOT NULL",
  },
  {
    name: "tenant_directory_registry_outbox_claim_jti_unique",
    table: "tenant_directory_registry_operation_outbox",
    columns: ["claim_assertion_jti"],
    where: "claim_assertion_jti IS NOT NULL",
  },
  {
    name: "tenant_directory_registry_claim_events_by_jti",
    table: "tenant_directory_registry_operation_claim_events",
    columns: ["claim_assertion_jti"],
    where: "claim_assertion_jti IS NOT NULL",
  },
  {
    name: "tenant_directory_registry_claim_events_by_request",
    table: "tenant_directory_registry_operation_claim_events",
    columns: ["outbox_id", "claim_request_id"],
    where: null,
  },
]);

function registryClaimIndexStatements() {
  return TENANT_DIRECTORY_REGISTRY_CLAIM_INDEXES.map(index =>
    "CREATE UNIQUE INDEX IF NOT EXISTS " + index.name + " ON " + index.table +
    "(" + index.columns.join(", ") + ")" +
    (index.where ? " WHERE " + index.where : ""),
  );
}

function normalizeRegistrySqlDefinition(value) {
  return typeof value === "string"
    ? value.replace(/\bIF\s+NOT\s+EXISTS\b/gi, "").replace(/\s+/g, " ").trim().replace(/;$/, "").toLowerCase()
    : "";
}

function registryClaimIndexesValid(sql) {
  return TENANT_DIRECTORY_REGISTRY_CLAIM_INDEXES.every(expected => {
    const master = sql.exec(
      "SELECT tbl_name, sql FROM sqlite_master WHERE type='index' AND name=?",
      expected.name,
    ).toArray()[0];
    if (!master || master.tbl_name !== expected.table || typeof master.sql !== "string") return false;
    const listed = sql.exec("PRAGMA index_list('" + expected.table + "')").toArray()
      .find(index => index.name === expected.name);
    if (!listed || Number(listed.unique) !== 1 ||
        Number(listed.partial) !== Number(expected.where !== null)) return false;
    const columns = sql.exec("PRAGMA index_info('" + expected.name + "')").toArray()
      .sort((left, right) => left.seqno - right.seqno)
      .map(column => column.name);
    if (columns.join("\u0000") !== expected.columns.join("\u0000")) return false;
    const definition = normalizeRegistrySqlDefinition(master.sql);
    return expected.where
      ? definition.endsWith("where " + expected.where.toLowerCase())
      : !/\bwhere\b/.test(definition);
  });
}

function registryClaimEventNoReplaceTriggerSql() {
  return "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_operation_claim_events_no_replace " +
    "BEFORE INSERT ON tenant_directory_registry_operation_claim_events " +
    "WHEN EXISTS(SELECT 1 FROM tenant_directory_registry_operation_claim_events e " +
    "WHERE e.claim_event_id=NEW.claim_event_id OR " +
    "(e.outbox_id=NEW.outbox_id AND e.claim_generation=NEW.claim_generation) OR " +
    "(e.outbox_id=NEW.outbox_id AND e.claim_request_id=NEW.claim_request_id) OR " +
    "(NEW.claim_assertion_jti IS NOT NULL AND e.claim_assertion_jti=NEW.claim_assertion_jti)) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_CONFLICT'); END";
}

function registryClaimTriggerDefinitionsValid(sql, { requireV16Provenance }) {
  const expected = [
    ...appendOnlyTableTriggers(
      "tenant_directory_registry_operation_claim_events",
      "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY",
    ),
    registryClaimEventNoReplaceTriggerSql(),
    registryClaimEventInsertGuardSql({
      requireV15ClaimProof: true,
      requireV16Provenance,
    }),
    ...registryClaimMigrationQuarantineGuardStatements(),
  ];
  return expected.every(statement => {
    const name = statement.match(/^CREATE TRIGGER(?: IF NOT EXISTS)?\s+([A-Za-z0-9_]+)/i)?.[1];
    if (!name) return false;
    const stored = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
      name,
    ).toArray()[0]?.sql;
    return normalizeRegistrySqlDefinition(stored) === normalizeRegistrySqlDefinition(statement);
  });
}

function registryClaimMigrationQuarantineGuardStatements() {
  return [
    ...appendOnlyTableTriggers(
      "tenant_directory_registry_claim_migration_quarantine",
      "TENANT_DIRECTORY_REGISTRY_CLAIM_QUARANTINE_IMMUTABLE",
    ),
    uniqueInsertTrigger(
      "tenant_directory_registry_claim_migration_quarantine", "q",
      "q.snapshot_id=NEW.snapshot_id OR (q.outbox_id=NEW.outbox_id AND q.source_schema_version=NEW.source_schema_version)",
      "TENANT_DIRECTORY_REGISTRY_CLAIM_QUARANTINE_CONFLICT",
    ),
  ];
}

function registryClaimMigrationSnapshotJson(row, evidence = {}) {
  const snapshot = {};
  if (evidence.sourceColumns !== undefined) snapshot.source_columns = evidence.sourceColumns;
  if (evidence.sourceEventColumns !== undefined) snapshot.source_event_columns = evidence.sourceEventColumns;
  if (evidence.claimEvents !== undefined) snapshot.claim_events = evidence.claimEvents;
  Object.assign(snapshot, {
    outbox_id: row.outbox_id, operation_id: row.operation_id, attempt_number: row.attempt_number,
    tenant_id: row.tenant_id, environment: row.environment, delivery_state: row.delivery_state,
    claim_generation: row.claim_generation, attempt_count: row.attempt_count,
    next_attempt_at: row.next_attempt_at, lease_until: row.lease_until,
    last_error_code: row.last_error_code, created_at: row.created_at, updated_at: row.updated_at,
    claim_request_id: row.claim_request_id, claim_request_digest: row.claim_request_digest,
    claim_assertion_jti: row.claim_assertion_jti, claim_principal: row.claim_principal,
  });
  return JSON.stringify(snapshot);
}

function applyTenantDirectoryRegistrySchemaMigrationV15(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 15) return;
  if (currentVersion !== 14) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Registry schema v15 requires a verified schema v14 predecessor.");
  }

  const outboxColumnsBefore = sql.exec(
    "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
  ).toArray().map(column => column.name);
  const eventTableBefore = sql.exec(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'",
  ).toArray().length === 1;
  const eventColumnsBefore = eventTableBefore
    ? sql.exec("PRAGMA table_info(tenant_directory_registry_operation_claim_events)").toArray().map(column => column.name)
    : [];
  const isPr618Shape = outboxColumnsBefore.includes("claim_principal") && eventTableBefore &&
    !outboxColumnsBefore.includes("claim_request_digest") &&
    !outboxColumnsBefore.includes("claim_assertion_jti") &&
    !eventColumnsBefore.includes("claim_assertion_jti");
  const isPr631Shape = !outboxColumnsBefore.includes("claim_principal") && !eventTableBefore &&
    outboxColumnsBefore.includes("claim_request_digest") && outboxColumnsBefore.includes("claim_assertion_jti");
  const isCanonicalV15WithStaleMarker = outboxColumnsBefore.includes("claim_principal") &&
    outboxColumnsBefore.includes("claim_request_digest") &&
    outboxColumnsBefore.includes("claim_assertion_jti") && eventTableBefore &&
    eventColumnsBefore.includes("claim_assertion_jti") &&
    ["request_digest", "claim_request_id", "claim_principal", "claim_generation"].every(name => eventColumnsBefore.includes(name));
  if (!isPr618Shape && !isPr631Shape && !isCanonicalV15WithStaleMarker) {
    throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema v14 Registry claim storage does not match either audited predecessor contract.");
  }
  if (!outboxColumnsBefore.includes("claim_request_id") ||
      (eventTableBefore && !["claim_event_id", "outbox_id", "operation_id", "attempt_number",
        "tenant_id", "environment", "request_digest", "claim_request_id", "claim_principal",
        "claim_generation", "lease_until", "event_type", "created_at"].every(name => eventColumnsBefore.includes(name)))) {
    throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema v14 Registry claim storage is incomplete or unknown.");
  }

  ctx.storage.transactionSync(() => {
    const outboxColumns = new Set(sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
    ).toArray().map(column => column.name));
    if (!outboxColumns.has("claim_principal")) {
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_principal TEXT");
    }
    if (!outboxColumns.has("claim_request_digest")) {
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_request_digest TEXT");
    }
    if (!outboxColumns.has("claim_assertion_jti")) {
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_assertion_jti TEXT");
    }

    if (!eventTableBefore) {
      sql.exec(registryClaimEventsTableSql({ includeJti: true }));
    } else {
      const eventColumns = new Set(sql.exec(
        "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
      ).toArray().map(column => column.name));
      if (!eventColumns.has("request_digest")) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Existing v14 claim events lack their required request digest.");
      }
      if (!eventColumns.has("claim_assertion_jti")) {
        sql.exec("ALTER TABLE tenant_directory_registry_operation_claim_events ADD COLUMN claim_assertion_jti TEXT");
      }
    }

    sql.exec(registryClaimMigrationQuarantineTableSql());
    const preQuarantineRows = sql.exec(
      "SELECT o.outbox_id, o.operation_id, o.attempt_number, o.tenant_id, o.environment, o.delivery_state, " +
      "o.claim_generation, o.attempt_count, o.next_attempt_at, o.lease_until, o.last_error_code, o.created_at, o.updated_at, " +
      "o.claim_request_id, o.claim_request_digest, o.claim_assertion_jti, o.claim_principal " +
      "FROM tenant_directory_registry_operation_outbox o WHERE o.delivery_state='LEASED' AND (" +
      registryOutboxActiveClaimInvalidSql("o") + ") ORDER BY o.outbox_id",
    ).toArray();
    for (const row of preQuarantineRows) {
      const sourceClaimEvents = sql.exec(
        "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation",
        row.outbox_id,
      ).toArray();
      const snapshotJson = registryClaimMigrationSnapshotJson(row, {
        sourceColumns: outboxColumnsBefore,
        sourceEventColumns: eventColumnsBefore,
        claimEvents: sourceClaimEvents,
      });
      const existing = sql.exec(
        "SELECT snapshot_json FROM tenant_directory_registry_claim_migration_quarantine WHERE outbox_id=? AND source_schema_version=14",
        row.outbox_id,
      ).toArray()[0];
      if (existing && existing.snapshot_json !== snapshotJson) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Existing pre-quarantine Registry snapshot conflicts with the source v14 row.");
      }
      if (!existing) {
        sql.exec(
          "INSERT INTO tenant_directory_registry_claim_migration_quarantine(" +
          "snapshot_id, outbox_id, operation_id, source_schema_version, captured_at, snapshot_fidelity, observed_state, snapshot_json) " +
          "VALUES(?, ?, ?, 14, ?, 'PRE_QUARANTINE', 'LEASED', ?)",
          "td-claim-quarantine-v15-" + row.outbox_id, row.outbox_id, row.operation_id, Date.now(), snapshotJson,
        );
      }
    }
    for (const statement of registryClaimMigrationQuarantineGuardStatements()) {
      sql.exec(statement);
    }

    sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard");
    sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_update");
    const outboxEventScope = registryClaimEventMatchesOutboxSql("o", "e");
    const usableEventDigest =
      "e.request_digest IS NOT NULL AND length(e.request_digest)=64 AND e.request_digest NOT GLOB '*[^0-9a-f]*'";
    sql.exec(
      "UPDATE tenant_directory_registry_operation_outbox AS o SET claim_request_digest=(" +
      "SELECT e.request_digest FROM tenant_directory_registry_operation_claim_events e WHERE " +
      outboxEventScope + " AND " + usableEventDigest + ") " +
      "WHERE o.claim_request_digest IS NULL AND o.claim_request_id IS NOT NULL AND " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_claim_events e WHERE " +
      outboxEventScope + ")=1 AND EXISTS(" +
      "SELECT 1 FROM tenant_directory_registry_operation_claim_events e WHERE " +
      outboxEventScope + " AND " + usableEventDigest + ")",
    );
    sql.exec(
      "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='OPERATOR_HOLD', lease_until=NULL, " +
      "last_error_code='CLAIM_OWNER_UNVERIFIED', updated_at=MAX(updated_at, created_at) " +
      "WHERE delivery_state='LEASED' AND (" +
      registryOutboxActiveClaimInvalidSql("tenant_directory_registry_operation_outbox") + ")",
    );

    for (const statement of registryClaimIndexStatements()) sql.exec(statement);
    for (const triggerName of [
      "tenant_directory_registry_operation_claim_events_no_update",
      "tenant_directory_registry_operation_claim_events_no_delete",
      "tenant_directory_registry_operation_claim_events_no_replace",
      "tenant_directory_registry_operation_claim_events_insert_guard",
    ]) {
      sql.exec("DROP TRIGGER IF EXISTS " + triggerName);
    }
    for (const statement of appendOnlyTableTriggers(
      "tenant_directory_registry_operation_claim_events",
      "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY",
    )) sql.exec(statement);
    sql.exec(registryClaimEventNoReplaceTriggerSql());
    sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard");
    sql.exec(registryClaimEventInsertGuardSql({ requireV15ClaimProof: true }));
    sql.exec(registryOutboxUpdateGuardSql({ requireV15ClaimProof: true, allowExpiredReclaim: false }));

    const requiredOutboxColumns = ["claim_request_id", "claim_principal", "claim_request_digest", "claim_assertion_jti"];
    const actualOutboxColumns = new Set(sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
    ).toArray().map(column => column.name));
    const actualEventColumns = new Set(sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
    ).toArray().map(column => column.name));
    const requiredEventColumns = ["request_digest", "claim_assertion_jti", "claim_principal", "claim_generation"];
    const invalidEventDigests = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events " +
      "WHERE request_digest IS NOT NULL AND (length(request_digest)<>64 OR request_digest GLOB '*[^0-9a-f]*')",
    ).one().count);
    const invalidActiveClaims = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_outbox o " +
      "WHERE o.delivery_state='LEASED' AND (" + registryOutboxActiveClaimInvalidSql("o") + ")",
    ).one().count);
    const eventTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_registry_operation_claim_events_no_update'," +
      "'tenant_directory_registry_operation_claim_events_no_delete'," +
      "'tenant_directory_registry_operation_claim_events_no_replace'," +
      "'tenant_directory_registry_operation_claim_events_insert_guard')",
    ).toArray();
    const claimIndexesValid = registryClaimIndexesValid(sql);
    const claimTriggerDefinitionsValid = registryClaimTriggerDefinitionsValid(sql, {
      requireV16Provenance: false,
    });
    if (!claimIndexesValid) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry schema v15 claim index definitions are malformed.");
    }
    if (!claimTriggerDefinitionsValid) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry schema v15 claim trigger definitions are malformed.");
    }
    if (!requiredOutboxColumns.every(name => actualOutboxColumns.has(name)) ||
        !requiredEventColumns.every(name => actualEventColumns.has(name)) ||
        invalidEventDigests !== 0 || invalidActiveClaims !== 0 || eventTriggers.length !== 4) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry schema v15 failed its in-transaction integrity verification.");
    }
    sql.exec(
      "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(15, ?)",
      Date.now(),
    );
  });
}


function applyTenantDirectoryRegistrySchemaMigrationV16(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 16) return;
  if (currentVersion !== 15) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Registry schema v16 requires a verified schema v15 predecessor.");
  }

  ctx.storage.transactionSync(() => {
    const eventColumns = new Set(sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
    ).toArray().map(column => column.name));
    if (!eventColumns.has("provenance_status")) {
      sql.exec(
        "ALTER TABLE tenant_directory_registry_operation_claim_events ADD COLUMN provenance_status TEXT NOT NULL " +
        "DEFAULT 'LEGACY_UNVERIFIED' CHECK(provenance_status IN ('LEGACY_UNVERIFIED','VERIFIED_V16'))",
      );
    }
    // A v15 event with a complete verified claim identity was inserted only
    // through the v15 exact-scope guard. Preserve that proof during v16 upgrade;
    // incomplete v14-era evidence remains LEGACY_UNVERIFIED.
    sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_update");
    sql.exec(
      "UPDATE tenant_directory_registry_operation_claim_events SET provenance_status='VERIFIED_V16' " +
      "WHERE claim_principal='orchestrator-ledger' AND claim_assertion_jti IS NOT NULL " +
      "AND length(claim_assertion_jti) BETWEEN 1 AND 128 " +
      "AND request_digest IS NOT NULL AND length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*' " +
      "AND EXISTS(SELECT 1 FROM tenant_directory_registry_operations r " +
      "JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=r.operation_id " +
      "AND a.attempt_number=tenant_directory_registry_operation_claim_events.attempt_number " +
      "WHERE r.operation_id=tenant_directory_registry_operation_claim_events.operation_id " +
      "AND r.tenant_id=tenant_directory_registry_operation_claim_events.tenant_id " +
      "AND r.environment=tenant_directory_registry_operation_claim_events.environment " +
      "AND r.request_digest=tenant_directory_registry_operation_claim_events.request_digest " +
      "AND a.tenant_id=tenant_directory_registry_operation_claim_events.tenant_id " +
      "AND a.environment=tenant_directory_registry_operation_claim_events.environment " +
      "AND a.request_digest=tenant_directory_registry_operation_claim_events.request_digest)",
    );
    for (const statement of appendOnlyTableTriggers(
      "tenant_directory_registry_operation_claim_events",
      "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY",
    )) sql.exec(statement);
    sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard");
    sql.exec(registryClaimEventInsertGuardSql({ requireV15ClaimProof: true, requireV16Provenance: true }));
    sql.exec(registryClaimMigrationQuarantineTableSql());
    const quarantinedRows = sql.exec(
      "SELECT outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, " +
      "claim_generation, attempt_count, next_attempt_at, lease_until, last_error_code, created_at, updated_at, " +
      "claim_request_id, claim_request_digest, claim_assertion_jti, claim_principal " +
      "FROM tenant_directory_registry_operation_outbox " +
      "WHERE delivery_state='OPERATOR_HOLD' AND last_error_code='CLAIM_OWNER_UNVERIFIED' ORDER BY outbox_id",
    ).toArray();
    for (const row of quarantinedRows) {
      const snapshotJson = registryClaimMigrationSnapshotJson(row);
      sql.exec(
        "INSERT INTO tenant_directory_registry_claim_migration_quarantine(" +
        "snapshot_id, outbox_id, operation_id, source_schema_version, captured_at, snapshot_fidelity, observed_state, snapshot_json) " +
        "VALUES(?, ?, ?, 15, ?, 'POST_QUARANTINE_OBSERVATION', 'OPERATOR_HOLD', ?) " +
        "ON CONFLICT(outbox_id, source_schema_version) DO NOTHING",
        "td-claim-quarantine-v16-" + row.outbox_id, row.outbox_id, row.operation_id, Date.now(), snapshotJson,
      );
      const stored = sql.exec(
        "SELECT snapshot_json FROM tenant_directory_registry_claim_migration_quarantine WHERE outbox_id=? AND source_schema_version=15",
        row.outbox_id,
      ).toArray()[0];
      if (!stored || stored.snapshot_json !== snapshotJson) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Existing Registry quarantine snapshot conflicts with the observed v15 row.");
      }
    }
    for (const statement of registryClaimMigrationQuarantineGuardStatements()) {
      sql.exec(statement);
    }
    const invalidProvenance = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events e WHERE " +
      registryClaimEventProvenanceInvalidSql("e"),
    ).one().count);
    const quarantineTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_registry_claim_migration_quarantine_no_update'," +
      "'tenant_directory_registry_claim_migration_quarantine_no_delete'," +
      "'tenant_directory_registry_claim_migration_quarantine_no_replace')",
    ).toArray();
    if (invalidProvenance !== 0 || quarantineTriggers.length !== 3 ||
        !registryClaimIndexesValid(sql) ||
        !registryClaimTriggerDefinitionsValid(sql, { requireV16Provenance: true })) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry v16 provenance or quarantine snapshot integrity verification failed.");
    }
    sql.exec("INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(16, ?)", Date.now());
  });
}


function registryAdmissionReservationTableSql() {
  return "CREATE TABLE IF NOT EXISTS tenant_directory_registry_admission_reservations (" +
    "admission_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
    "environment TEXT NOT NULL CHECK(environment IN ('staging','production')), operation_id TEXT NOT NULL, " +
    "outbox_id TEXT NOT NULL UNIQUE, attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8), " +
    "registry_operation_digest TEXT NOT NULL CHECK(length(registry_operation_digest)=64 AND registry_operation_digest NOT GLOB '*[^0-9a-f]*'), " +
    "registry_acceptance_receipt_digest TEXT NOT NULL CHECK(length(registry_acceptance_receipt_digest)=64 AND registry_acceptance_receipt_digest NOT GLOB '*[^0-9a-f]*'), " +
    "registry_linkage_digest TEXT NOT NULL CHECK(length(registry_linkage_digest)=64 AND registry_linkage_digest NOT GLOB '*[^0-9a-f]*'), " +
    "claim_request_id TEXT NOT NULL, claim_principal TEXT NOT NULL CHECK(claim_principal='orchestrator-ledger'), " +
    "claim_generation INTEGER NOT NULL CHECK(claim_generation>0), claim_assertion_jti TEXT NOT NULL, " +
    "claim_lease_until INTEGER NOT NULL CHECK(claim_lease_until>0), reservation_assertion_jti TEXT NOT NULL UNIQUE, " +
    "reservation_key_id TEXT NOT NULL, reservation_assertion TEXT NOT NULL, reserved_at INTEGER NOT NULL CHECK(reserved_at>0), " +
    "FOREIGN KEY(outbox_id) REFERENCES tenant_directory_registry_operation_outbox(outbox_id))";
}

function registryAdmissionReservationGuardStatements() {
  return [
    ...appendOnlyTableTriggers(
      "tenant_directory_registry_admission_reservations",
      "TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_APPEND_ONLY",
    ),
    uniqueInsertTrigger(
      "tenant_directory_registry_admission_reservations", "r",
      "r.admission_id=NEW.admission_id OR r.outbox_id=NEW.outbox_id OR r.reservation_assertion_jti=NEW.reservation_assertion_jti",
      "TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_CONFLICT",
    ),
    "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_admission_reservations_insert_guard " +
    "BEFORE INSERT ON tenant_directory_registry_admission_reservations WHEN NOT EXISTS(" +
    "SELECT 1 FROM tenant_directory_registry_operation_outbox o " +
    "JOIN tenant_directory_registry_operations root ON root.operation_id=o.operation_id " +
    "JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=o.operation_id AND a.attempt_number=o.attempt_number " +
    "JOIN tenant_directory_registry_operation_claim_events e ON e.outbox_id=o.outbox_id AND e.claim_generation=o.claim_generation " +
    "WHERE o.outbox_id=NEW.outbox_id AND o.operation_id=NEW.operation_id AND o.attempt_number=NEW.attempt_number " +
    "AND o.tenant_id=NEW.tenant_id AND o.environment=NEW.environment AND o.delivery_state='LEASED' " +
    "AND o.claim_request_id=NEW.claim_request_id AND o.claim_principal=NEW.claim_principal " +
    "AND o.claim_generation=NEW.claim_generation AND o.claim_assertion_jti=NEW.claim_assertion_jti " +
    "AND o.lease_until=NEW.claim_lease_until AND root.tenant_id=NEW.tenant_id " +
    "AND root.project_id=NEW.project_id AND root.task_id=NEW.task_id AND root.environment=NEW.environment " +
    "AND root.request_digest=NEW.registry_operation_digest AND a.request_digest=NEW.registry_operation_digest " +
    "AND e.operation_id=NEW.operation_id AND e.attempt_number=NEW.attempt_number AND e.tenant_id=NEW.tenant_id " +
    "AND e.environment=NEW.environment AND e.request_digest=NEW.registry_operation_digest " +
    "AND e.claim_request_id=NEW.claim_request_id AND e.claim_principal=NEW.claim_principal " +
    "AND e.claim_generation=NEW.claim_generation AND e.claim_assertion_jti=NEW.claim_assertion_jti " +
    "AND e.lease_until=NEW.claim_lease_until AND e.event_type='registry.outbox.claimed' " +
    "AND e.provenance_status='VERIFIED_V16' AND NEW.reserved_at>0) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH'); END",
    // v17 deliberately freezes a reserved Outbox in LEASED. Lease expiry is not a release authority;
    // a later signed Registry terminal receipt / Directory ACK migration must define the only exit.
    "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_admission_reservations_outbox_fence " +
    "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
    "WHEN EXISTS(SELECT 1 FROM tenant_directory_registry_admission_reservations r WHERE r.outbox_id=OLD.outbox_id) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVED'); END",
  ];
}

function registryAdmissionReservationTriggersValid(sql) {
  return registryAdmissionReservationGuardStatements().every(statement => {
    const name = statement.match(/^CREATE TRIGGER(?: IF NOT EXISTS)?\s+([A-Za-z0-9_]+)/i)?.[1];
    if (!name) return false;
    const stored = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
      name,
    ).toArray()[0]?.sql;
    return normalizeRegistrySqlDefinition(stored) === normalizeRegistrySqlDefinition(statement);
  });
}

function applyTenantDirectoryRegistrySchemaMigrationV17(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 17) return;
  if (currentVersion !== 16) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Registry schema v17 requires a verified schema v16 predecessor.");
  }
  ctx.storage.transactionSync(() => {
    sql.exec(registryAdmissionReservationTableSql());
    for (const statement of registryAdmissionReservationGuardStatements()) sql.exec(statement);
    const columns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_admission_reservations)",
    ).toArray().map(column => column.name);
    const required = [
      "admission_id", "tenant_id", "project_id", "task_id", "environment", "operation_id",
      "outbox_id", "attempt_number", "registry_operation_digest",
      "registry_acceptance_receipt_digest", "registry_linkage_digest", "claim_request_id",
      "claim_principal", "claim_generation", "claim_assertion_jti", "claim_lease_until",
      "reservation_assertion_jti", "reservation_key_id", "reservation_assertion", "reserved_at",
    ];
    const triggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_registry_admission_reservations_no_update'," +
      "'tenant_directory_registry_admission_reservations_no_delete'," +
      "'tenant_directory_registry_admission_reservations_no_replace'," +
      "'tenant_directory_registry_admission_reservations_insert_guard'," +
      "'tenant_directory_registry_admission_reservations_outbox_fence')",
    ).toArray();
    if (required.some(name => !columns.includes(name)) || triggers.length !== 5 ||
        !registryAdmissionReservationTriggersValid(sql)) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry admission reservation v17 integrity verification failed.");
    }
    sql.exec("INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(17, ?)", Date.now());
  });
}

function registryAdmissionReservationPublicJwkValid(jwk) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return false;
  const allowedMembers = new Set(["kty", "crv", "x", "ext", "key_ops", "alg", "use", "kid"]);
  if (Object.keys(jwk).some(member => !allowedMembers.has(member)) ||
      jwk.kty !== "OKP" || jwk.crv !== "Ed25519" ||
      typeof jwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x)) return false;
  if (Object.prototype.hasOwnProperty.call(jwk, "ext") && typeof jwk.ext !== "boolean") return false;
  if (Object.prototype.hasOwnProperty.call(jwk, "key_ops") &&
      (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify")) return false;
  if (Object.prototype.hasOwnProperty.call(jwk, "alg") && jwk.alg !== "EdDSA") return false;
  if (Object.prototype.hasOwnProperty.call(jwk, "use") && jwk.use !== "sig") return false;
  if (Object.prototype.hasOwnProperty.call(jwk, "kid") &&
      (typeof jwk.kid !== "string" || jwk.kid.length === 0)) return false;
  return true;
}

function registryAdmissionReservationSnapshotValid(snapshot, serializedSnapshot, {
  tenantId, admissionId, keyId, reservedAt,
}) {
  return Boolean(snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) &&
    canonicalJson(snapshot) === serializedSnapshot &&
    Object.keys(snapshot).sort(compareCodeUnits).join(",") ===
      "admissionId,keyId,publicJwk,reservedAt,statusAtReservation,tenantId,v" &&
    snapshot.v === 1 && snapshot.tenantId === tenantId &&
    snapshot.admissionId === admissionId && snapshot.keyId === keyId &&
    snapshot.statusAtReservation === "active" && snapshot.reservedAt === Number(reservedAt) &&
    registryAdmissionReservationPublicJwkValid(snapshot.publicJwk));
}

function registryAdmissionReservationSnapshotGuardStatement() {
  return (
    "CREATE TRIGGER tenant_directory_registry_admission_reservations_snapshot_insert_guard " +
    "BEFORE INSERT ON tenant_directory_registry_admission_reservations " +
    "WHEN NEW.reservation_key_snapshot IS NULL OR NEW.reservation_key_snapshot_digest IS NULL OR " +
    "length(NEW.reservation_key_snapshot_digest)<>64 OR NEW.reservation_key_snapshot_digest GLOB '*[^0-9a-f]*' OR " +
    "json_valid(NEW.reservation_key_snapshot)<>1 OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.v')<>1 OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.tenantId')<>NEW.tenant_id OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.admissionId')<>NEW.admission_id OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.keyId')<>NEW.reservation_key_id OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.statusAtReservation')<>'active' OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.reservedAt')<>NEW.reserved_at OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk') IS NOT 'object' OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.kty') IS NOT 'text' OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.kty') IS NOT 'OKP' OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.crv') IS NOT 'text' OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.crv') IS NOT 'Ed25519' OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.x') IS NOT 'text' OR " +
    "length(json_extract(NEW.reservation_key_snapshot,'$.publicJwk.x'))<>43 OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.x') GLOB '*[^A-Za-z0-9_-]*' OR " +
    "(json_type(NEW.reservation_key_snapshot,'$.publicJwk.ext') IS NOT NULL AND " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.ext') NOT IN ('true','false')) OR " +
    "(json_type(NEW.reservation_key_snapshot,'$.publicJwk.key_ops') IS NOT NULL AND (" +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.key_ops') IS NOT 'array' OR " +
    "json_array_length(NEW.reservation_key_snapshot,'$.publicJwk.key_ops')<>1 OR " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.key_ops[0]') IS NOT 'verify')) OR " +
    "(json_type(NEW.reservation_key_snapshot,'$.publicJwk.alg') IS NOT NULL AND " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.alg') IS NOT 'EdDSA') OR " +
    "(json_type(NEW.reservation_key_snapshot,'$.publicJwk.use') IS NOT NULL AND " +
    "json_extract(NEW.reservation_key_snapshot,'$.publicJwk.use') IS NOT 'sig') OR " +
    "(json_type(NEW.reservation_key_snapshot,'$.publicJwk.kid') IS NOT NULL AND (" +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.kid') IS NOT 'text' OR " +
    "length(json_extract(NEW.reservation_key_snapshot,'$.publicJwk.kid'))=0)) OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.d') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.p') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.q') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.dp') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.dq') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.qi') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.oth') IS NOT NULL OR " +
    "json_type(NEW.reservation_key_snapshot,'$.publicJwk.k') IS NOT NULL OR " +
    "EXISTS (SELECT 1 FROM json_each(NEW.reservation_key_snapshot, '$.publicJwk') " +
    "WHERE key NOT IN ('kty','crv','x','ext','key_ops','alg','use','kid')) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_RESERVATION_PUBLIC_JWK_INVALID'); END"
  );
}

function registryAdmissionReservationSnapshotIntegrityValid(sql) {
  const columns = new Set(sql.exec(
    "PRAGMA table_info(tenant_directory_registry_admission_reservations)",
  ).toArray().map(column => column.name));
  const trigger = sql.exec(
    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='tenant_directory_registry_admission_reservations_snapshot_insert_guard'",
  ).toArray()[0]?.sql;
  return columns.has("reservation_key_snapshot") &&
    columns.has("reservation_key_snapshot_digest") &&
    normalizeRegistrySqlDefinition(trigger) ===
      normalizeRegistrySqlDefinition(registryAdmissionReservationSnapshotGuardStatement());
}

function installRegistryAdmissionReservationSnapshotGuard(sql) {
  sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_snapshot_insert_guard");
  sql.exec(registryAdmissionReservationSnapshotGuardStatement());
  return registryAdmissionReservationSnapshotIntegrityValid(sql);
}

function applyTenantDirectoryRegistrySchemaMigrationV18(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 18) return;
  if (currentVersion !== 17) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Registry schema v18 requires a verified schema v17 predecessor.");
  }
  ctx.storage.transactionSync(() => {
    const columns = new Set(sql.exec(
      "PRAGMA table_info(tenant_directory_registry_admission_reservations)",
    ).toArray().map(column => column.name));
    const hasSnapshot = columns.has("reservation_key_snapshot");
    const hasDigest = columns.has("reservation_key_snapshot_digest");
    if (hasSnapshot !== hasDigest) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation key snapshot columns are only partially installed.");
    }
    if (!hasSnapshot) {
      sql.exec("ALTER TABLE tenant_directory_registry_admission_reservations ADD COLUMN reservation_key_snapshot TEXT");
      sql.exec("ALTER TABLE tenant_directory_registry_admission_reservations ADD COLUMN reservation_key_snapshot_digest TEXT");
    }
    const triggerValid = installRegistryAdmissionReservationSnapshotGuard(sql);
    const malformedPairs = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_admission_reservations " +
      "WHERE (reservation_key_snapshot IS NULL) <> (reservation_key_snapshot_digest IS NULL)",
    ).one().count);
    if (!triggerValid || malformedPairs !== 0) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation key snapshot v18 integrity verification failed.");
    }
    sql.exec("INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(18, ?)", Date.now());
  });
}

function applyTenantDirectoryRegistrySchemaMigrationV19(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 19) return;
  if (currentVersion !== 18) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Registry schema v19 requires a verified schema v18 predecessor.");
  }
  ctx.storage.transactionSync(() => {
    const rows = sql.exec(
      "SELECT admission_id, tenant_id, reservation_key_id, reserved_at, reservation_key_snapshot, reservation_key_snapshot_digest " +
      "FROM tenant_directory_registry_admission_reservations ORDER BY admission_id",
    ).toArray();
    for (const row of rows) {
      const hasSnapshot = row.reservation_key_snapshot !== null;
      const hasDigest = row.reservation_key_snapshot_digest !== null;
      if (hasSnapshot !== hasDigest) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation snapshot pair is incomplete during v19 migration.");
      }
      if (!hasSnapshot) continue; // Preserve legacy v17 rows without fabricating historical evidence.
      let snapshot;
      try {
        snapshot = JSON.parse(row.reservation_key_snapshot);
      } catch {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation snapshot JSON is malformed during v19 migration.");
      }
      if (!registryAdmissionReservationSnapshotValid(snapshot, row.reservation_key_snapshot, {
        tenantId: row.tenant_id,
        admissionId: row.admission_id,
        keyId: row.reservation_key_id,
        reservedAt: row.reserved_at,
      })) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation snapshot contains an unsupported, mismatched, or private JWK during v19 migration.");
      }
    }
    const triggerValid = installRegistryAdmissionReservationSnapshotGuard(sql);
    if (!triggerValid) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Registry reservation public-JWK database guard v19 failed exact-definition verification.");
    }
    sql.exec("INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(19, ?)", Date.now());
  });
}


function registryOperationScopeLockEventsTableSql() {
  return "CREATE TABLE tenant_directory_registry_operation_scope_lock_events (" +
    "event_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, environment TEXT NOT NULL CHECK(environment IN ('staging','production')), " +
    "operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, operation_id TEXT NOT NULL, " +
    "revision INTEGER NOT NULL CHECK(revision>0), event_type TEXT NOT NULL CHECK(event_type IN ('ACQUIRED','RELEASED')), " +
    "resolution_receipt_digest TEXT, created_at INTEGER NOT NULL CHECK(created_at>0), " +
    "CHECK((event_type='ACQUIRED' AND resolution_receipt_digest IS NULL) OR " +
    "(event_type='RELEASED' AND resolution_receipt_digest IS NOT NULL AND length(resolution_receipt_digest)=64 AND resolution_receipt_digest NOT GLOB '*[^0-9a-f]*')), " +
    "UNIQUE(tenant_id, operation_type, scheduler_namespace, revision), UNIQUE(operation_id, event_type), " +
    "FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))";
}

function registryActiveOperationScopeLocksTableSql() {
  return "CREATE TABLE tenant_directory_registry_active_operation_scope_locks (" +
    "tenant_id TEXT NOT NULL, environment TEXT NOT NULL CHECK(environment IN ('staging','production')), " +
    "operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE, " +
    "revision INTEGER NOT NULL CHECK(revision>0), acquired_at INTEGER NOT NULL CHECK(acquired_at>0), " +
    "PRIMARY KEY(tenant_id, operation_type, scheduler_namespace), " +
    "FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))";
}

function registryScopeLockLifecycleGuardStatements() {
  return [
    "CREATE TRIGGER tenant_directory_registry_operation_scope_lock_events_no_update " +
      "BEFORE UPDATE ON tenant_directory_registry_operation_scope_lock_events " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_SCOPE_LOCK_EVENT_APPEND_ONLY'); END",
    "CREATE TRIGGER tenant_directory_registry_operation_scope_lock_events_no_delete " +
      "BEFORE DELETE ON tenant_directory_registry_operation_scope_lock_events " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_SCOPE_LOCK_EVENT_APPEND_ONLY'); END",
    "CREATE TRIGGER tenant_directory_registry_operation_scope_lock_events_no_replace " +
      "BEFORE INSERT ON tenant_directory_registry_operation_scope_lock_events " +
      "WHEN EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.event_id=NEW.event_id OR (e.tenant_id=NEW.tenant_id AND e.operation_type=NEW.operation_type " +
      "AND e.scheduler_namespace=NEW.scheduler_namespace AND e.revision=NEW.revision) " +
      "OR (e.operation_id=NEW.operation_id AND e.event_type=NEW.event_type)) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_SCOPE_LOCK_EVENT_CONFLICT'); END",
    "CREATE TRIGGER tenant_directory_registry_operation_scope_lock_events_insert_guard " +
      "BEFORE INSERT ON tenant_directory_registry_operation_scope_lock_events " +
      "WHEN NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operations r WHERE " +
      "r.operation_id=NEW.operation_id AND r.tenant_id=NEW.tenant_id AND r.environment=NEW.environment " +
      "AND r.operation_type=NEW.operation_type AND r.scheduler_namespace=NEW.scheduler_namespace) " +
      "OR NEW.revision<>(SELECT COALESCE(MAX(e.revision),0)+1 FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.tenant_id=NEW.tenant_id AND e.operation_type=NEW.operation_type AND e.scheduler_namespace=NEW.scheduler_namespace) " +
      "OR NEW.created_at<(SELECT COALESCE(MAX(e.created_at),0) FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.tenant_id=NEW.tenant_id AND e.operation_type=NEW.operation_type AND e.scheduler_namespace=NEW.scheduler_namespace) " +
      "OR (NEW.event_type='ACQUIRED' AND (NEW.created_at<>(SELECT r.created_at FROM tenant_directory_registry_operations r WHERE r.operation_id=NEW.operation_id) " +
      "OR NEW.resolution_receipt_digest IS NOT NULL OR " +
      "EXISTS(SELECT 1 FROM tenant_directory_registry_active_operation_scope_locks a WHERE " +
      "a.tenant_id=NEW.tenant_id AND a.operation_type=NEW.operation_type AND a.scheduler_namespace=NEW.scheduler_namespace) OR " +
      "EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events e WHERE e.operation_id=NEW.operation_id AND e.event_type='ACQUIRED'))) " +
      "OR (NEW.event_type='RELEASED' AND (NEW.resolution_receipt_digest IS NULL OR length(NEW.resolution_receipt_digest)<>64 OR " +
      "NEW.resolution_receipt_digest GLOB '*[^0-9a-f]*' OR NOT EXISTS(" +
      "SELECT 1 FROM tenant_directory_registry_active_operation_scope_locks a WHERE a.tenant_id=NEW.tenant_id " +
      "AND a.operation_type=NEW.operation_type AND a.scheduler_namespace=NEW.scheduler_namespace " +
      "AND a.operation_id=NEW.operation_id AND a.environment=NEW.environment AND a.revision=NEW.revision-1 " +
      "AND NEW.created_at>=a.acquired_at) OR NOT EXISTS(" +
      "SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events e WHERE e.operation_id=NEW.operation_id " +
      "AND e.event_type='ACQUIRED' AND e.tenant_id=NEW.tenant_id AND e.operation_type=NEW.operation_type " +
      "AND e.scheduler_namespace=NEW.scheduler_namespace AND e.environment=NEW.environment AND e.revision<NEW.revision))) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_SCOPE_LOCK_EVENT_INVALID'); END",
    "CREATE TRIGGER tenant_directory_registry_active_operation_scope_locks_no_update " +
      "BEFORE UPDATE ON tenant_directory_registry_active_operation_scope_locks " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_ACTIVE_SCOPE_LOCK_IMMUTABLE'); END",
    "CREATE TRIGGER tenant_directory_registry_active_operation_scope_locks_no_replace " +
      "BEFORE INSERT ON tenant_directory_registry_active_operation_scope_locks " +
      "WHEN EXISTS(SELECT 1 FROM tenant_directory_registry_active_operation_scope_locks a WHERE " +
      "a.tenant_id=NEW.tenant_id AND a.operation_type=NEW.operation_type AND a.scheduler_namespace=NEW.scheduler_namespace) " +
      "OR EXISTS(SELECT 1 FROM tenant_directory_registry_active_operation_scope_locks a WHERE a.operation_id=NEW.operation_id) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_ACTIVE_SCOPE_LOCK_CONFLICT'); END",
    "CREATE TRIGGER tenant_directory_registry_active_operation_scope_locks_insert_guard " +
      "BEFORE INSERT ON tenant_directory_registry_active_operation_scope_locks " +
      "WHEN NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events e " +
      "JOIN tenant_directory_registry_operations r ON r.operation_id=e.operation_id " +
      "WHERE e.operation_id=NEW.operation_id AND e.tenant_id=NEW.tenant_id AND e.environment=NEW.environment " +
      "AND e.operation_type=NEW.operation_type AND e.scheduler_namespace=NEW.scheduler_namespace " +
      "AND e.revision=NEW.revision AND e.event_type='ACQUIRED' AND e.created_at=NEW.acquired_at " +
      "AND r.tenant_id=NEW.tenant_id AND r.environment=NEW.environment AND r.operation_type=NEW.operation_type " +
      "AND r.scheduler_namespace=NEW.scheduler_namespace) " +
      "OR NEW.revision<>(SELECT MAX(e.revision) FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.tenant_id=NEW.tenant_id AND e.operation_type=NEW.operation_type AND e.scheduler_namespace=NEW.scheduler_namespace) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_ACTIVE_SCOPE_LOCK_EVENT_REQUIRED'); END",
    "CREATE TRIGGER tenant_directory_registry_active_operation_scope_locks_delete_guard " +
      "BEFORE DELETE ON tenant_directory_registry_active_operation_scope_locks " +
      "WHEN NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.operation_id=OLD.operation_id AND e.tenant_id=OLD.tenant_id AND e.environment=OLD.environment " +
      "AND e.operation_type=OLD.operation_type AND e.scheduler_namespace=OLD.scheduler_namespace " +
      "AND e.revision=OLD.revision+1 AND e.event_type='RELEASED' AND e.resolution_receipt_digest IS NOT NULL) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_ACTIVE_SCOPE_LOCK_RELEASE_EVENT_REQUIRED'); END",
  ];
}

function registryScopeLockLifecycleTriggersValid(sql) {
  return registryScopeLockLifecycleGuardStatements().every(statement => {
    const match = statement.match(/^CREATE TRIGGER ([A-Za-z0-9_]+)/);
    if (!match) return false;
    const actual = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
      match[1],
    ).toArray()[0]?.sql;
    return normalizeRegistrySqlDefinition(actual) === normalizeRegistrySqlDefinition(statement);
  });
}

function registryScopeLockLifecycleIntegrityValid(sql) {
  try {
    const requiredEventColumns = [
      "event_id", "tenant_id", "environment", "operation_type", "scheduler_namespace",
      "operation_id", "revision", "event_type", "resolution_receipt_digest", "created_at",
    ];
    const requiredActiveColumns = [
      "tenant_id", "environment", "operation_type", "scheduler_namespace",
      "operation_id", "revision", "acquired_at",
    ];
    const eventColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_scope_lock_events)",
    ).toArray().map(row => row.name);
    const activeColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_active_operation_scope_locks)",
    ).toArray().map(row => row.name);
    if (!requiredEventColumns.every(name => eventColumns.includes(name)) ||
        !requiredActiveColumns.every(name => activeColumns.includes(name))) return false;
    const eventTableSql = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_scope_lock_events'",
    ).toArray()[0]?.sql;
    const activeTableSql = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_active_operation_scope_locks'",
    ).toArray()[0]?.sql;
    if (normalizeRegistrySqlDefinition(eventTableSql) !== normalizeRegistrySqlDefinition(registryOperationScopeLockEventsTableSql()) ||
        normalizeRegistrySqlDefinition(activeTableSql) !== normalizeRegistrySqlDefinition(registryActiveOperationScopeLocksTableSql())) return false;
    const triggerNames = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_registry_operation_scope_lock_events_no_update'," +
      "'tenant_directory_registry_operation_scope_lock_events_no_delete'," +
      "'tenant_directory_registry_operation_scope_lock_events_no_replace'," +
      "'tenant_directory_registry_operation_scope_lock_events_insert_guard'," +
      "'tenant_directory_registry_active_operation_scope_locks_no_update'," +
      "'tenant_directory_registry_active_operation_scope_locks_no_replace'," +
      "'tenant_directory_registry_active_operation_scope_locks_insert_guard'," +
      "'tenant_directory_registry_active_operation_scope_locks_delete_guard')",
    ).toArray();
    if (triggerNames.length !== 8 || !registryScopeLockLifecycleTriggersValid(sql)) return false;

    const invalidEvents = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_lock_events e " +
      "LEFT JOIN tenant_directory_registry_operations r ON r.operation_id=e.operation_id " +
      "WHERE r.operation_id IS NULL OR r.tenant_id<>e.tenant_id OR r.environment<>e.environment " +
      "OR r.operation_type<>e.operation_type OR r.scheduler_namespace<>e.scheduler_namespace " +
      "OR (e.event_type='ACQUIRED' AND r.created_at<>e.created_at) " +
      "OR EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events prior WHERE " +
      "prior.tenant_id=e.tenant_id AND prior.operation_type=e.operation_type AND prior.scheduler_namespace=e.scheduler_namespace " +
      "AND prior.revision<e.revision AND prior.created_at>e.created_at) " +
      "OR (e.event_type='RELEASED' AND NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operation_scope_lock_events a " +
      "WHERE a.operation_id=e.operation_id AND a.event_type='ACQUIRED' AND a.tenant_id=e.tenant_id " +
      "AND a.environment=e.environment AND a.operation_type=e.operation_type AND a.scheduler_namespace=e.scheduler_namespace " +
      "AND a.revision=e.revision-1 AND e.created_at>=a.created_at))"
    ).one().count);
    const invalidSequences = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM (SELECT tenant_id,operation_type,scheduler_namespace," +
      "MIN(revision) AS min_revision,MAX(revision) AS max_revision,COUNT(*) AS event_count " +
      "FROM tenant_directory_registry_operation_scope_lock_events GROUP BY tenant_id,operation_type,scheduler_namespace " +
      "HAVING min_revision<>1 OR max_revision<>event_count)"
    ).one().count);
    const invalidActive = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_active_operation_scope_locks a " +
      "LEFT JOIN tenant_directory_registry_operation_scope_lock_events e ON e.operation_id=a.operation_id " +
      "AND e.tenant_id=a.tenant_id AND e.environment=a.environment AND e.operation_type=a.operation_type " +
      "AND e.scheduler_namespace=a.scheduler_namespace AND e.revision=a.revision AND e.event_type='ACQUIRED' " +
      "WHERE e.event_id IS NULL OR e.created_at<>a.acquired_at OR a.revision<>(SELECT MAX(x.revision) " +
      "FROM tenant_directory_registry_operation_scope_lock_events x WHERE x.tenant_id=a.tenant_id " +
      "AND x.operation_type=a.operation_type AND x.scheduler_namespace=a.scheduler_namespace)"
    ).one().count);
    const invalidLegacy = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_locks l " +
      "LEFT JOIN tenant_directory_registry_operation_scope_lock_events e ON e.operation_id=l.operation_id " +
      "AND e.tenant_id=l.tenant_id AND e.environment=l.environment AND e.operation_type=l.operation_type " +
      "AND e.scheduler_namespace=l.scheduler_namespace AND e.revision=1 AND e.event_type='ACQUIRED' " +
      "WHERE e.event_id IS NULL OR e.created_at<>l.accepted_at"
    ).one().count);
    const missingLatestAcquisitions = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_lock_events e " +
      "WHERE e.event_type='ACQUIRED' AND e.revision=(SELECT MAX(x.revision) FROM tenant_directory_registry_operation_scope_lock_events x " +
      "WHERE x.tenant_id=e.tenant_id AND x.operation_type=e.operation_type AND x.scheduler_namespace=e.scheduler_namespace) " +
      "AND NOT EXISTS(SELECT 1 FROM tenant_directory_registry_active_operation_scope_locks a WHERE " +
      "a.tenant_id=e.tenant_id AND a.environment=e.environment AND a.operation_type=e.operation_type " +
      "AND a.scheduler_namespace=e.scheduler_namespace AND a.operation_id=e.operation_id AND a.revision=e.revision)"
    ).one().count);
    return invalidEvents === 0 && invalidSequences === 0 && invalidActive === 0 &&
      invalidLegacy === 0 && missingLatestAcquisitions === 0;
  } catch {
    return false;
  }
}

function applyTenantDirectoryRegistrySchemaMigrationV20(ctx) {
  const sql = ctx.storage.sql;
  const currentVersion = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version ?? 0);
  if (currentVersion >= 20) return;
  if (currentVersion !== 19) {
    throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Tenant Directory scope-lock lifecycle requires schema v19.");
  }

  ctx.storage.transactionSync(() => {
    const existingEventTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_scope_lock_events'",
    ).toArray().length === 1;
    const existingActiveTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_active_operation_scope_locks'",
    ).toArray().length === 1;
    if (existingEventTable || existingActiveTable) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Unversioned scope-lock lifecycle rows require operator reconciliation.");
    }

    sql.exec(registryOperationScopeLockEventsTableSql());
    sql.exec(registryActiveOperationScopeLocksTableSql());
    for (const statement of registryScopeLockLifecycleGuardStatements()) sql.exec(statement);

    const duplicateLegacyScopes = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM (SELECT tenant_id,operation_type,scheduler_namespace,COUNT(*) AS n " +
      "FROM tenant_directory_registry_operation_scope_locks GROUP BY tenant_id,operation_type,scheduler_namespace HAVING COUNT(*)>1)",
    ).one().count);
    const duplicateLegacyOperations = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM (SELECT operation_id,COUNT(*) AS n " +
      "FROM tenant_directory_registry_operation_scope_locks GROUP BY operation_id HAVING COUNT(*)>1)",
    ).one().count);
    if (duplicateLegacyScopes !== 0 || duplicateLegacyOperations !== 0) {
      throw fail("TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_BACKFILL_INVALID", "Duplicate legacy Registry scope locks cannot be reconciled safely.");
    }
    const legacyLocks = sql.exec(
      "SELECT tenant_id,environment,operation_type,scheduler_namespace,operation_id,accepted_at " +
      "FROM tenant_directory_registry_operation_scope_locks ORDER BY tenant_id,operation_type,scheduler_namespace",
    ).toArray();
    for (const lock of legacyLocks) {
      const root = sql.exec(
        "SELECT tenant_id,environment,operation_type,scheduler_namespace,operation_id,created_at " +
        "FROM tenant_directory_registry_operations WHERE operation_id=?",
        lock.operation_id,
      ).toArray()[0] ?? null;
      if (!root || root.tenant_id !== lock.tenant_id || root.environment !== lock.environment ||
          root.operation_type !== lock.operation_type || root.scheduler_namespace !== lock.scheduler_namespace ||
          root.operation_id !== lock.operation_id || Number(root.created_at) !== Number(lock.accepted_at) ||
          !Number.isSafeInteger(Number(lock.accepted_at)) || Number(lock.accepted_at) < 1) {
        throw fail("TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_BACKFILL_INVALID", "A legacy Registry scope lock does not match its immutable operation root.");
      }
      const eventId = "td-registry-scope-acquired-v20-" + lock.operation_id;
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_scope_lock_events(" +
        "event_id,tenant_id,environment,operation_type,scheduler_namespace,operation_id,revision,event_type,resolution_receipt_digest,created_at) " +
        "VALUES(?,?,?,?,?,?,1,'ACQUIRED',NULL,?)",
        eventId, lock.tenant_id, lock.environment, lock.operation_type, lock.scheduler_namespace,
        lock.operation_id, Number(lock.accepted_at),
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_active_operation_scope_locks(" +
        "tenant_id,environment,operation_type,scheduler_namespace,operation_id,revision,acquired_at) " +
        "VALUES(?,?,?,?,?,1,?)",
        lock.tenant_id, lock.environment, lock.operation_type, lock.scheduler_namespace,
        lock.operation_id, Number(lock.accepted_at),
      );
    }

    const legacyCount = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_locks",
    ).one().count);
    const eventCount = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_lock_events WHERE event_type='ACQUIRED' AND revision=1",
    ).one().count);
    const activeCount = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_active_operation_scope_locks",
    ).one().count);
    if (legacyCount !== eventCount || legacyCount !== activeCount || !registryScopeLockLifecycleIntegrityValid(sql)) {
      throw fail("TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_BACKFILL_INVALID", "Tenant Directory scope-lock lifecycle backfill failed integrity verification.");
    }
    sql.exec(
      "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(20, ?)",
      Date.now(),
    );
  });
}

export class TenantDirectory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS tenant_directory_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const migrationRow = sql.exec(
      "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations"
    ).one();
    const schemaVersionBefore = Number(migrationRow.version ?? 0);
    if (!Number.isSafeInteger(schemaVersionBefore) || schemaVersionBefore < 0 || schemaVersionBefore > 20) {
      throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Tenant Directory schema version is unsupported.");
    }

    const epochTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_policy_scope_epochs'"
    ).toArray()[0];
    if (schemaVersionBefore >= 2 && !epochTableBefore) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 2 requires the tenant policy scope epoch table."
      );
    }
    const reservationTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_start_reservations'"
    ).toArray()[0];
    if (schemaVersionBefore >= 3 && !reservationTableBefore) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 3 requires the execution-start reservation table."
      );
    }

    const signingKeyTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_signing_keys'"
    ).toArray()[0];
    if (schemaVersionBefore >= 4 && !signingKeyTableBefore) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 4 requires the execution signing-key registry."
      );
    }

    const emergencyTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'"
    ).toArray()[0];
    if (schemaVersionBefore >= 9 && !emergencyTableBefore) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 9 requires the emergency key-replacement operation registry."
      );
    }
    const membershipAuthorizationEpochTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_authorization_epochs'"
    ).toArray()[0];
    const membershipRevocationIntentTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_revocation_intents'"
    ).toArray()[0];
    const membershipRevocationTriggersBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_membership_authorization_epochs_no_delete'," +
      "'tenant_directory_membership_authorization_epochs_no_replace'," +
      "'tenant_directory_membership_authorization_epochs_transition_guard'," +
      "'tenant_directory_membership_revocation_intents_no_update'," +
      "'tenant_directory_membership_revocation_intents_no_delete'," +
      "'tenant_directory_membership_revocation_intents_no_replace')",
    ).toArray();
    if (schemaVersionBefore >= 10 &&
        (!membershipAuthorizationEpochTableBefore || !membershipRevocationIntentTableBefore ||
         membershipRevocationTriggersBefore.length !== 6)) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 10 requires membership authorization epochs, revocation intents, and all integrity guards."
      );
    }

    const finalizationTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_revocation_finalizations'"
    ).toArray()[0];
    const finalizationGuardsBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_membership_revocation_finalizations_no_update'," +
      "'tenant_directory_membership_revocation_finalizations_no_delete'," +
      "'tenant_directory_membership_revocation_finalizations_no_replace'," +
      "'tenant_directory_membership_revocation_finalizations_insert_guard')"
    ).toArray();
    if (schemaVersionBefore >= 11 &&
        (!finalizationTableBefore || finalizationGuardsBefore.length !== 4)) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 11 requires immutable membership revocation finalization storage and all integrity guards."
      );
    }
    const leaseRenewalReservationTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_lease_renewal_reservations'"
    ).toArray()[0];
    const leaseRenewalReservationGuardsBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_lease_renewal_reservations_no_update', " +
      "'tenant_directory_lease_renewal_reservations_no_delete', " +
      "'tenant_directory_lease_renewal_reservations_no_replace', " +
      "'tenant_directory_lease_renewal_reservations_insert_guard')"
    ).toArray();
    if (schemaVersionBefore >= 12 &&
        (!leaseRenewalReservationTableBefore || leaseRenewalReservationGuardsBefore.length !== 4)) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 12 requires immutable Lease-renewal reservation storage and all integrity guards."
      );
    }

    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_memberships (" +
      "tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, membership_id TEXT NOT NULL, role TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('active','suspended','revoked')), version INTEGER NOT NULL CHECK(version > 0), " +
      "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER, " +
      "PRIMARY KEY(tenant_id, principal_id), UNIQUE(tenant_id, membership_id))"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_project_policy_rules (" +
      "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
      "resource_digest TEXT NOT NULL, effect TEXT NOT NULL CHECK(effect IN ('allow','deny')), " +
      "policy_version TEXT NOT NULL, decision_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','disabled')), " +
      "version INTEGER NOT NULL CHECK(version > 0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY(tenant_id, project_id, principal_id, action, resource_digest))"
    );
    sql.exec("CREATE INDEX IF NOT EXISTS tenant_project_policy_rules_active ON tenant_project_policy_rules(tenant_id, project_id, principal_id, action, status)");

    if (schemaVersionBefore < 2) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_policy_scope_epochs (" +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
        "epoch INTEGER NOT NULL CHECK(epoch > 0), updated_at INTEGER NOT NULL, " +
        "PRIMARY KEY(tenant_id, project_id, principal_id, action))"
      );
    }

    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_directory_audit_events (" +
      "sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, " +
      "project_id TEXT, actor_id TEXT NOT NULL, operation TEXT NOT NULL, target_digest TEXT NOT NULL, " +
      "before_version INTEGER, after_version INTEGER NOT NULL, details_json TEXT NOT NULL CHECK(json_valid(details_json)), " +
      "created_at INTEGER NOT NULL)"
    );
    sql.exec("CREATE INDEX IF NOT EXISTS tenant_directory_audit_by_tenant ON tenant_directory_audit_events(tenant_id, sequence DESC)");
    sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_audit_no_update BEFORE UPDATE ON tenant_directory_audit_events BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_AUDIT_APPEND_ONLY'); END");
    sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_audit_no_delete BEFORE DELETE ON tenant_directory_audit_events BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_AUDIT_APPEND_ONLY'); END");

    if (schemaVersionBefore < 2) {
      // The baseline epoch is inferred only during the one-time schema-v1 to
      // schema-v2 migration. Its rows and migration marker commit atomically.
      this.ctx.storage.transactionSync(() => {
        sql.exec(
          "INSERT OR IGNORE INTO tenant_directory_schema_migrations(version, applied_at) VALUES(1, ?)",
          Date.now()
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) " +
          "SELECT tenant_id, project_id, principal_id, action, 1, MAX(updated_at) " +
          "FROM tenant_project_policy_rules GROUP BY tenant_id, project_id, principal_id, action"
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_directory_schema_migrations(version, applied_at) VALUES(2, ?)",
          Date.now()
        );
      });
    }

    // Once v2 is committed, missing authorization history is corruption.
    // Never reconstruct an epoch row from the remaining policy rule version.
    const missingEpoch = sql.exec(
      "SELECT p.tenant_id, p.project_id, p.principal_id, p.action " +
      "FROM tenant_project_policy_rules p LEFT JOIN tenant_policy_scope_epochs e " +
      "ON e.tenant_id=p.tenant_id AND e.project_id=p.project_id AND e.principal_id=p.principal_id AND e.action=p.action " +
      "WHERE e.tenant_id IS NULL OR typeof(e.epoch) <> 'integer' OR e.epoch < 1 LIMIT 1"
    ).toArray()[0];
    if (missingEpoch) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 2 is missing a valid epoch for persisted policy history."
      );
    }

    // Schema v3 adds the append-only, per-tenant execution-start reservation.
    // It serializes against membership/policy mutations in this same DO.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=3"
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_execution_start_reservations (" +
        "start_reservation_id TEXT PRIMARY KEY, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
        "task_digest TEXT NOT NULL CHECK(length(task_digest)=64 AND task_digest NOT GLOB '*[^0-9a-f]*'), " +
        "admission_id TEXT NOT NULL, admission_receipt_jti TEXT NOT NULL, " +
        "membership_id TEXT NOT NULL, membership_version INTEGER NOT NULL CHECK(membership_version>0), " +
        "policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch>=0), policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version>0), " +
        "policy_decision_id TEXT NOT NULL, " +
        "policy_rule_resource_digest TEXT NOT NULL CHECK(policy_rule_resource_digest='*' OR (length(policy_rule_resource_digest)=64 AND policy_rule_resource_digest NOT GLOB '*[^0-9a-f]*')), " +
        "action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 128), " +
        "resource_digest TEXT NOT NULL CHECK(length(resource_digest)=64 AND resource_digest NOT GLOB '*[^0-9a-f]*'), " +
        "task_version INTEGER NOT NULL CHECK(task_version>0), task_state TEXT NOT NULL CHECK(task_state IN ('SCHEDULED','RUNNING','VERIFYING')), " +
        "executor_id TEXT NOT NULL, lease_generation INTEGER NOT NULL CHECK(lease_generation>0), created_at INTEGER NOT NULL CHECK(created_at>0), " +
        "UNIQUE(tenant_id, project_id, task_id, lease_generation))"
      );
      sql.exec("CREATE INDEX IF NOT EXISTS tenant_directory_start_reservations_by_task ON tenant_directory_execution_start_reservations(tenant_id, project_id, task_id, created_at)");
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_start_reservations_no_update " +
        "BEFORE UPDATE ON tenant_directory_execution_start_reservations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_START_RESERVATION_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_start_reservations_no_delete " +
        "BEFORE DELETE ON tenant_directory_execution_start_reservations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_START_RESERVATION_IMMUTABLE'); END"
      );
      sql.exec(
        "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(3, ?)",
        Date.now()
      );
    });

    const reservationSchema = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('tenant_directory_start_reservations_no_update','tenant_directory_start_reservations_no_delete')"
    ).toArray();
    if (reservationSchema.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 3 requires immutable reservation triggers.");
    }

    // Schema v4 stores only tenant-bound public keys and encrypted private-key envelopes.
    // Plaintext private signing material and the signer master key remain outside this Durable Object.
    applyTenantDirectorySchemaMigration(this.ctx, 4, [
      "CREATE TABLE IF NOT EXISTS tenant_directory_execution_signing_keys (" +
      "key_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL " +
      "CHECK(status IN ('provisioning','active','verify_only','revoked')), " +
      "public_key TEXT, envelope_json TEXT, created_at INTEGER NOT NULL CHECK(created_at>0), " +
      "updated_at INTEGER NOT NULL CHECK(updated_at>0), " +
      "CHECK((status='provisioning' AND public_key IS NULL AND envelope_json IS NULL) OR " +
      "(status IN ('active','verify_only','revoked') AND public_key IS NOT NULL AND envelope_json IS NOT NULL)), " +
      "UNIQUE(tenant_id, key_id))",
      "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_one_active_execution_key " +
      "ON tenant_directory_execution_signing_keys(tenant_id) WHERE status='active'",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_signing_keys_no_delete " +
      "BEFORE DELETE ON tenant_directory_execution_signing_keys " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EXECUTION_KEY_IMMUTABLE'); END",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_signing_keys_transition_guard " +
      "BEFORE UPDATE ON tenant_directory_execution_signing_keys " +
      "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.key_id <> NEW.key_id OR " +
      "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','active')) OR " +
      "(OLD.status='active' AND NEW.status NOT IN ('active','verify_only','revoked')) OR " +
      "(OLD.status='verify_only' AND NEW.status NOT IN ('verify_only','revoked')) OR " +
      "(OLD.status='revoked' AND NEW.status <> 'revoked') OR " +
      "(OLD.status<>'provisioning' AND (OLD.public_key <> NEW.public_key OR OLD.envelope_json <> NEW.envelope_json)) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EXECUTION_KEY_IMMUTABLE'); END",
    ]);

    const signingKeySchema = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_execution_signing_keys_no_delete'," +
      "'tenant_directory_execution_signing_keys_transition_guard')"
    ).toArray();
    if (signingKeySchema.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 4 requires immutable execution-key registry triggers.");
    }

    // Schema v5 binds a TenantDirectory reservation to one logical Ledger
    // claim operation. Legacy v3/v4 reservations remain NULL and are never
    // retroactively assigned an operation identity.
    applyNullableUniqueColumnMigration(this.ctx, {
      migrationTable: "tenant_directory_schema_migrations",
      version: 5,
      table: "tenant_directory_execution_start_reservations",
      column: "claim_operation_id",
      index: "tenant_directory_start_claim_operation_unique",
      indexColumns: ["tenant_id", "project_id", "claim_operation_id"],
    });
    const claimOperationColumn = sql.exec(
      "PRAGMA table_info(tenant_directory_execution_start_reservations)",
    ).toArray().filter(row => row.name === "claim_operation_id");
    const claimOperationIndex = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='tenant_directory_start_claim_operation_unique'",
    ).toArray();
    if (claimOperationColumn.length !== 1 || claimOperationIndex.length !== 1) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 5 requires the unique claim-operation reservation index.");
    }

    // Schema v6 records resumable, tenant-scoped signing-key rotations.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=6",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_execution_key_rotations (" +
        "tenant_id TEXT NOT NULL, rotation_id TEXT NOT NULL, expected_active_key_id TEXT NOT NULL, " +
        "new_key_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('provisioning','completed')), " +
        "created_at INTEGER NOT NULL CHECK(created_at>0), updated_at INTEGER NOT NULL CHECK(updated_at>0), " +
        "PRIMARY KEY(tenant_id, rotation_id), UNIQUE(tenant_id, new_key_id))"
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_one_execution_key_rotation_in_progress " +
        "ON tenant_directory_execution_key_rotations(tenant_id) WHERE status='provisioning'"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_key_rotations_no_delete " +
        "BEFORE DELETE ON tenant_directory_execution_key_rotations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_KEY_ROTATION_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_key_rotations_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_execution_key_rotations " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.rotation_id <> NEW.rotation_id OR " +
        "OLD.expected_active_key_id <> NEW.expected_active_key_id OR OLD.new_key_id <> NEW.new_key_id OR " +
        "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','completed')) OR " +
        "(OLD.status='completed' AND NEW.status <> 'completed') " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_KEY_ROTATION_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(6, ?)",
          Date.now(),
        );
      }
    });
    const rotationSchema = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray();
    const rotationGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_execution_key_rotations_no_delete'," +
      "'tenant_directory_execution_key_rotations_transition_guard')",
    ).toArray();
    if (rotationSchema.length !== 1 || rotationGuards.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 6 requires the immutable execution-key rotation registry.");
    }

    // Schema v7 bounds verification-only trust to an explicit expiry.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=7",
      ).toArray()[0];
      const signingColumns = new Set(
        sql.exec("PRAGMA table_info(tenant_directory_execution_signing_keys)").toArray().map(row => row.name),
      );
      if (!signingColumns.has("verify_only_until")) {
        sql.exec("ALTER TABLE tenant_directory_execution_signing_keys ADD COLUMN verify_only_until INTEGER");
      }
      const rotationColumns = new Set(
        sql.exec("PRAGMA table_info(tenant_directory_execution_key_rotations)").toArray().map(row => row.name),
      );
      if (!rotationColumns.has("verify_only_until")) {
        sql.exec("ALTER TABLE tenant_directory_execution_key_rotations ADD COLUMN verify_only_until INTEGER");
      }
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_execution_signing_keys_transition_guard");
      sql.exec(
        "CREATE TRIGGER tenant_directory_execution_signing_keys_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_execution_signing_keys " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.key_id <> NEW.key_id OR " +
        "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','active')) OR " +
        "(OLD.status='active' AND NEW.status NOT IN ('active','verify_only','revoked')) OR " +
        "(OLD.status='verify_only' AND NEW.status NOT IN ('verify_only','revoked')) OR " +
        "(OLD.status='revoked' AND NEW.status <> 'revoked') OR " +
        "(OLD.status<>'provisioning' AND (OLD.public_key <> NEW.public_key OR OLD.envelope_json <> NEW.envelope_json)) OR " +
        "(NEW.status='active' AND NEW.verify_only_until IS NOT NULL) OR " +
        "(OLD.status='active' AND NEW.status='verify_only' AND (" +
        "NEW.verify_only_until IS NULL OR NEW.verify_only_until <= NEW.updated_at OR " +
        "NEW.verify_only_until > NEW.updated_at + 2592000000)) OR " +
        "(OLD.status='verify_only' AND NEW.verify_only_until IS NOT OLD.verify_only_until) OR " +
        "(OLD.status='revoked' AND NEW.verify_only_until IS NOT OLD.verify_only_until) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EXECUTION_KEY_IMMUTABLE'); END"
      );
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_execution_key_rotations_transition_guard");
      sql.exec(
        "CREATE TRIGGER tenant_directory_execution_key_rotations_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_execution_key_rotations " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.rotation_id <> NEW.rotation_id OR " +
        "OLD.expected_active_key_id <> NEW.expected_active_key_id OR OLD.new_key_id <> NEW.new_key_id OR " +
        "OLD.verify_only_until IS NOT NEW.verify_only_until OR " +
        "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','completed')) OR " +
        "(OLD.status='completed' AND NEW.status <> 'completed') " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_KEY_ROTATION_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(7, ?)",
          Date.now(),
        );
      }
    });
    const verifyGraceColumn = sql.exec(
      "PRAGMA table_info(tenant_directory_execution_signing_keys)",
    ).toArray().filter(row => row.name === "verify_only_until");
    const rotationGraceColumn = sql.exec(
      "PRAGMA table_info(tenant_directory_execution_key_rotations)",
    ).toArray().filter(row => row.name === "verify_only_until");
    if (verifyGraceColumn.length !== 1 || rotationGraceColumn.length !== 1) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 7 requires bounded signing-key verification metadata.");
    }

    // Schema v8 records resumable per-tenant master-key envelope rewrap operations.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=8",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_execution_key_rewrap_operations (" +
        "tenant_id TEXT NOT NULL, operation_id TEXT NOT NULL, target_wrapping_key_id TEXT NOT NULL, " +
        "status TEXT NOT NULL CHECK(status IN ('in_progress','completed')), last_key_id TEXT, " +
        "scanned_count INTEGER NOT NULL CHECK(scanned_count>=0), created_at INTEGER NOT NULL CHECK(created_at>0), " +
        "updated_at INTEGER NOT NULL CHECK(updated_at>0), PRIMARY KEY(tenant_id, operation_id))"
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_one_key_rewrap_in_progress " +
        "ON tenant_directory_execution_key_rewrap_operations(tenant_id) WHERE status='in_progress'"
      );
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_execution_signing_keys_transition_guard");
      sql.exec(
        "CREATE TRIGGER tenant_directory_execution_signing_keys_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_execution_signing_keys " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.key_id <> NEW.key_id OR " +
        "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','active')) OR " +
        "(OLD.status='active' AND NEW.status NOT IN ('active','verify_only','revoked')) OR " +
        "(OLD.status='verify_only' AND NEW.status NOT IN ('verify_only','revoked')) OR " +
        "(OLD.status='revoked' AND NEW.status <> 'revoked') OR " +
        "(OLD.status<>'provisioning' AND OLD.public_key <> NEW.public_key) OR " +
        "(OLD.status<>'provisioning' AND OLD.envelope_json <> NEW.envelope_json AND NOT EXISTS (" +
        "SELECT 1 FROM tenant_directory_execution_key_rewrap_operations r " +
        "WHERE r.tenant_id=OLD.tenant_id AND r.status='in_progress')) OR " +
        "(NEW.status='active' AND NEW.verify_only_until IS NOT NULL) OR " +
        "(OLD.status='active' AND NEW.status='verify_only' AND (" +
        "NEW.verify_only_until IS NULL OR NEW.verify_only_until <= NEW.updated_at OR " +
        "NEW.verify_only_until > NEW.updated_at + 2592000000)) OR " +
        "(OLD.status='verify_only' AND NEW.verify_only_until IS NOT OLD.verify_only_until) OR " +
        "(OLD.status='revoked' AND NEW.verify_only_until IS NOT OLD.verify_only_until) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EXECUTION_KEY_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_key_rewrap_no_delete " +
        "BEFORE DELETE ON tenant_directory_execution_key_rewrap_operations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_KEY_REWRAP_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_execution_key_rewrap_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_execution_key_rewrap_operations " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.operation_id <> NEW.operation_id OR " +
        "OLD.target_wrapping_key_id <> NEW.target_wrapping_key_id OR " +
        "NEW.scanned_count < OLD.scanned_count OR " +
        "(OLD.last_key_id IS NOT NULL AND (NEW.last_key_id IS NULL OR NEW.last_key_id < OLD.last_key_id)) OR " +
        "(OLD.status='in_progress' AND NEW.status NOT IN ('in_progress','completed')) OR " +
        "(OLD.status='completed' AND NEW.status <> 'completed') " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_KEY_REWRAP_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(8, ?)",
          Date.now(),
        );
      }
    });
    const rewrapTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rewrap_operations'",
    ).toArray();
    const rewrapGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_execution_key_rewrap_no_delete'," +
      "'tenant_directory_execution_key_rewrap_transition_guard')",
    ).toArray();
    if (rewrapTable.length !== 1 || rewrapGuards.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 8 requires the immutable rewrap-operation registry.");
    }
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec("SELECT version FROM tenant_directory_schema_migrations WHERE version=9").toArray()[0];
      sql.exec("CREATE TABLE IF NOT EXISTS tenant_directory_emergency_key_replacements (" +
        "tenant_id TEXT NOT NULL, operation_id TEXT NOT NULL, expected_active_key_id TEXT NOT NULL, " +
        "new_key_id TEXT NOT NULL, reason_code TEXT NOT NULL CHECK(reason_code='emergency_compromise'), " +
        "status TEXT NOT NULL CHECK(status IN ('provisioning','completed')), " +
        "created_at INTEGER NOT NULL CHECK(created_at>0), updated_at INTEGER NOT NULL CHECK(updated_at>0), " +
        "PRIMARY KEY(tenant_id, operation_id), UNIQUE(tenant_id, new_key_id))");
      sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_one_emergency_key_replacement " +
        "ON tenant_directory_emergency_key_replacements(tenant_id) WHERE status='provisioning'");
      sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_emergency_key_replacement_no_delete " +
        "BEFORE DELETE ON tenant_directory_emergency_key_replacements " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EMERGENCY_REPLACEMENT_IMMUTABLE'); END");
      sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_emergency_key_replacement_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_emergency_key_replacements " +
        "WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.operation_id <> NEW.operation_id OR " +
        "OLD.expected_active_key_id <> NEW.expected_active_key_id OR OLD.new_key_id <> NEW.new_key_id OR " +
        "OLD.reason_code <> NEW.reason_code OR OLD.created_at <> NEW.created_at OR " +
        "(OLD.status='provisioning' AND NEW.status NOT IN ('provisioning','completed')) OR " +
        "(OLD.status='completed' AND NEW.status <> 'completed') " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_EMERGENCY_REPLACEMENT_IMMUTABLE'); END");
      if (!applied) sql.exec("INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(9, ?)", Date.now());
    });
    const emergencyTable = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'").toArray();
    const emergencyGuards = sql.exec("SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_emergency_key_replacement_no_delete','tenant_directory_emergency_key_replacement_transition_guard')").toArray();
    if (emergencyTable.length !== 1 || emergencyGuards.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 9 requires the immutable emergency-replacement registry.");
    }

    // Schema v10 records the Ledger-fencing intent before a membership can be
    // reported as revoked. Legacy memberships begin at authorization epoch 0.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=10",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_membership_authorization_epochs (" +
        "tenant_id TEXT NOT NULL, membership_id TEXT NOT NULL, principal_id TEXT NOT NULL, " +
        "authorization_epoch INTEGER NOT NULL CHECK(authorization_epoch>=0), " +
        "updated_at INTEGER NOT NULL CHECK(updated_at>0), " +
        "PRIMARY KEY(tenant_id,membership_id), UNIQUE(tenant_id,principal_id))",
      );
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_membership_revocation_intents (" +
        "transition_id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, membership_id TEXT NOT NULL, " +
        "principal_id TEXT NOT NULL, previous_membership_version INTEGER NOT NULL CHECK(previous_membership_version>0), " +
        "next_membership_version INTEGER NOT NULL CHECK(next_membership_version=previous_membership_version+1), " +
        "previous_authorization_epoch INTEGER NOT NULL CHECK(previous_authorization_epoch>=0), " +
        "next_authorization_epoch INTEGER NOT NULL CHECK(next_authorization_epoch=previous_authorization_epoch+1), " +
        "status TEXT NOT NULL CHECK(status='PENDING'), created_at INTEGER NOT NULL CHECK(created_at>0), " +
        "updated_at INTEGER NOT NULL CHECK(updated_at>=created_at), UNIQUE(tenant_id,membership_id))",
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS tenant_directory_revocation_intents_by_tenant " +
        "ON tenant_directory_membership_revocation_intents(tenant_id,status,created_at)",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_authorization_epochs_no_delete " +
        "BEFORE DELETE ON tenant_directory_membership_authorization_epochs " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_MEMBERSHIP_AUTHORIZATION_EPOCH_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_authorization_epochs_no_replace " +
        "BEFORE INSERT ON tenant_directory_membership_authorization_epochs " +
        "WHEN EXISTS (SELECT 1 FROM tenant_directory_membership_authorization_epochs " +
        "WHERE tenant_id=NEW.tenant_id AND membership_id=NEW.membership_id) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_MEMBERSHIP_AUTHORIZATION_EPOCH_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_authorization_epochs_transition_guard " +
        "BEFORE UPDATE ON tenant_directory_membership_authorization_epochs " +
        "WHEN OLD.tenant_id<>NEW.tenant_id OR OLD.membership_id<>NEW.membership_id OR " +
        "OLD.principal_id<>NEW.principal_id OR NEW.authorization_epoch<>OLD.authorization_epoch+1 OR " +
        "NEW.updated_at<=OLD.updated_at " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_MEMBERSHIP_AUTHORIZATION_EPOCH_INVALID'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_intents_no_update " +
        "BEFORE UPDATE ON tenant_directory_membership_revocation_intents " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_INTENT_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_intents_no_delete " +
        "BEFORE DELETE ON tenant_directory_membership_revocation_intents " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_INTENT_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_intents_no_replace " +
        "BEFORE INSERT ON tenant_directory_membership_revocation_intents " +
        "WHEN EXISTS (SELECT 1 FROM tenant_directory_membership_revocation_intents " +
        "WHERE transition_id=NEW.transition_id OR (tenant_id=NEW.tenant_id AND membership_id=NEW.membership_id)) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_INTENT_IMMUTABLE'); END",
      );
      if (!applied) {
        // This one-time backfill establishes epoch zero for legacy memberships.
        // Once v10 is marked, a missing epoch row is corruption, never rebuilt.
        sql.exec(
          "INSERT OR IGNORE INTO tenant_directory_membership_authorization_epochs " +
          "(tenant_id,membership_id,principal_id,authorization_epoch,updated_at) " +
          "SELECT tenant_id,membership_id,principal_id,0,MAX(updated_at,1) FROM tenant_memberships",
        );
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(10, ?)",
          Date.now(),
        );
      }
    });
    if (!hasCompleteMembershipRevocationIntegrity(sql)) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 10 requires complete membership revocation intent storage and guards.");
    }

    // Schema v11 stores the independently verified Ledger receipt as a
    // separate append-only finalization record. The original intent remains
    // immutable and PENDING; terminal state is derived from this receipt row.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM tenant_directory_schema_migrations WHERE version=11",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_directory_membership_revocation_finalizations (" +
        "transition_id TEXT PRIMARY KEY NOT NULL, receipt_id TEXT NOT NULL UNIQUE, " +
        "transition_key_id TEXT NOT NULL, payload_digest TEXT NOT NULL " +
        "CHECK(length(payload_digest)=64 AND payload_digest NOT GLOB '*[^0-9a-f]*'), " +
        "tenant_id TEXT NOT NULL, membership_id TEXT NOT NULL, principal_id TEXT NOT NULL, " +
        "previous_membership_version INTEGER NOT NULL CHECK(previous_membership_version>0), " +
        "membership_version INTEGER NOT NULL CHECK(membership_version=previous_membership_version+1), " +
        "previous_authorization_epoch INTEGER NOT NULL CHECK(previous_authorization_epoch>=0), " +
        "authorization_epoch INTEGER NOT NULL CHECK(authorization_epoch=previous_authorization_epoch+1), " +
        "fenced_lease_count INTEGER NOT NULL CHECK(fenced_lease_count>=0), " +
        "committed_at INTEGER NOT NULL CHECK(committed_at>0), finalized_at INTEGER NOT NULL CHECK(finalized_at>0))",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_finalizations_no_update " +
        "BEFORE UPDATE ON tenant_directory_membership_revocation_finalizations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_FINALIZATION_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_finalizations_no_delete " +
        "BEFORE DELETE ON tenant_directory_membership_revocation_finalizations " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_FINALIZATION_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_finalizations_no_replace " +
        "BEFORE INSERT ON tenant_directory_membership_revocation_finalizations " +
        "WHEN EXISTS (SELECT 1 FROM tenant_directory_membership_revocation_finalizations " +
        "WHERE transition_id=NEW.transition_id OR receipt_id=NEW.receipt_id) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_FINALIZATION_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS tenant_directory_membership_revocation_finalizations_insert_guard " +
        "BEFORE INSERT ON tenant_directory_membership_revocation_finalizations " +
        "WHEN NOT EXISTS (" +
        "SELECT 1 FROM tenant_directory_membership_revocation_intents i " +
        "JOIN tenant_memberships m ON m.tenant_id=i.tenant_id AND m.membership_id=i.membership_id AND m.principal_id=i.principal_id " +
        "JOIN tenant_directory_membership_authorization_epochs e ON e.tenant_id=i.tenant_id AND e.membership_id=i.membership_id AND e.principal_id=i.principal_id " +
        "WHERE i.transition_id=NEW.transition_id AND i.tenant_id=NEW.tenant_id AND i.membership_id=NEW.membership_id " +
        "AND i.principal_id=NEW.principal_id AND i.previous_membership_version=NEW.previous_membership_version " +
        "AND i.next_membership_version=NEW.membership_version AND i.previous_authorization_epoch=NEW.previous_authorization_epoch " +
        "AND i.next_authorization_epoch=NEW.authorization_epoch AND m.status='revoked' AND m.version=NEW.membership_version " +
        "AND e.authorization_epoch=NEW.authorization_epoch) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REVOCATION_FINALIZATION_REJECTED'); END",
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(11, ?)",
          Date.now(),
        );
      }
    });
    const finalizationTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_revocation_finalizations'",
    ).toArray();
    const finalizationGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_membership_revocation_finalizations_no_update'," +
      "'tenant_directory_membership_revocation_finalizations_no_delete'," +
      "'tenant_directory_membership_revocation_finalizations_no_replace'," +
      "'tenant_directory_membership_revocation_finalizations_insert_guard')",
    ).toArray();
    if (finalizationTable.length !== 1 || finalizationGuards.length !== 4) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 11 requires immutable Ledger receipt finalization storage.");
    }

    // Schema v12 adds immutable Directory-serialized Lease-renewal reservations.
    // The membership insert guard runs in the same DO transaction as revocation state changes.
    applyTenantDirectorySchemaMigration(this.ctx, 12, [
      "CREATE TABLE IF NOT EXISTS tenant_directory_lease_renewal_reservations (" +
      "lease_renewal_reservation_id TEXT PRIMARY KEY, " +
      "request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, principal_id TEXT NOT NULL, " +
      "membership_id TEXT NOT NULL, membership_version INTEGER NOT NULL CHECK(membership_version>0), " +
      "worker_id TEXT NOT NULL, action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 128), " +
      "task_digest TEXT NOT NULL CHECK(length(task_digest)=64 AND task_digest NOT GLOB '*[^0-9a-f]*'), " +
      "task_version INTEGER NOT NULL CHECK(task_version>0), task_state TEXT NOT NULL CHECK(task_state IN ('SCHEDULED','RUNNING','VERIFYING')), " +
      "lease_worker_id TEXT NOT NULL, lease_generation INTEGER NOT NULL CHECK(lease_generation>0), " +
      "lease_until INTEGER NOT NULL CHECK(lease_until>0), lease_ms INTEGER NOT NULL CHECK(lease_ms BETWEEN 1 AND 86400000), " +
      "renewal_operation_id TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>0), " +
      "expires_at INTEGER NOT NULL CHECK(expires_at>created_at), audit_event_id TEXT NOT NULL UNIQUE, " +
      "CHECK(worker_id=lease_worker_id), UNIQUE(tenant_id, project_id, renewal_operation_id))",
      "CREATE INDEX IF NOT EXISTS tenant_directory_lease_renewal_reservations_by_task " +
      "ON tenant_directory_lease_renewal_reservations(tenant_id, project_id, task_id, created_at)",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_lease_renewal_reservations_no_update " +
      "BEFORE UPDATE ON tenant_directory_lease_renewal_reservations " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_LEASE_RENEWAL_RESERVATION_IMMUTABLE'); END",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_lease_renewal_reservations_no_delete " +
      "BEFORE DELETE ON tenant_directory_lease_renewal_reservations " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_LEASE_RENEWAL_RESERVATION_IMMUTABLE'); END",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_lease_renewal_reservations_no_replace " +
      "BEFORE INSERT ON tenant_directory_lease_renewal_reservations " +
      "WHEN EXISTS(SELECT 1 FROM tenant_directory_lease_renewal_reservations r " +
      "WHERE r.lease_renewal_reservation_id=NEW.lease_renewal_reservation_id OR " +
      "(r.tenant_id=NEW.tenant_id AND r.project_id=NEW.project_id AND r.renewal_operation_id=NEW.renewal_operation_id)) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_LEASE_RENEWAL_RESERVATION_CONFLICT'); END",
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_lease_renewal_reservations_insert_guard " +
      "BEFORE INSERT ON tenant_directory_lease_renewal_reservations " +
      "WHEN NOT EXISTS(SELECT 1 FROM tenant_memberships m WHERE m.tenant_id=NEW.tenant_id " +
      "AND m.principal_id=NEW.principal_id AND m.membership_id=NEW.membership_id " +
      "AND m.version=NEW.membership_version AND m.status='active') " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_LEASE_RENEWAL_AUTHORIZATION_STALE'); END",
    ]);
    const leaseRenewalReservationTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_lease_renewal_reservations'"
    ).toArray();
    const leaseRenewalReservationGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_lease_renewal_reservations_no_update', " +
      "'tenant_directory_lease_renewal_reservations_no_delete', " +
      "'tenant_directory_lease_renewal_reservations_no_replace', " +
      "'tenant_directory_lease_renewal_reservations_insert_guard')"
    ).toArray();
    if (leaseRenewalReservationTable.length !== 1 || leaseRenewalReservationGuards.length !== 4) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 12 requires immutable Lease-renewal reservation storage and all integrity guards.");
    }


    // Schema v13 adds durable Registry-operation acceptance. This is only
    // the acceptance boundary: no outbox delivery or Ledger side effect runs
    // in this transaction. Registry scope remains held pending a later
    // Directory-authenticated terminal receipt protocol.
    applyTenantDirectorySchemaMigration(this.ctx, 13, [
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_operations (" +
      "operation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, environment TEXT NOT NULL CHECK(environment IN ('staging','production')), " +
      "operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, scheduled_window TEXT NOT NULL, " +
      "project_id TEXT NOT NULL, task_id TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "acceptance_id TEXT NOT NULL UNIQUE, audit_event_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL CHECK(created_at>0), " +
      "UNIQUE(tenant_id, operation_type, scheduler_namespace, scheduled_window))",
      ...appendOnlyTableTriggers("tenant_directory_registry_operations", "TENANT_DIRECTORY_REGISTRY_OPERATION_IMMUTABLE"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operations",
        "r",
        "r.operation_id=NEW.operation_id OR r.acceptance_id=NEW.acceptance_id OR (r.tenant_id=NEW.tenant_id AND r.operation_type=NEW.operation_type AND r.scheduler_namespace=NEW.scheduler_namespace AND r.scheduled_window=NEW.scheduled_window)",
        "TENANT_DIRECTORY_REGISTRY_OPERATION_CONFLICT",
      ),
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_operation_attempts (" +
      "operation_id TEXT NOT NULL, attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8), " +
      "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, permit_id TEXT NOT NULL UNIQUE, permit_jti TEXT NOT NULL UNIQUE, " +
      "request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "tenant_revision INTEGER NOT NULL CHECK(tenant_revision>0), pause_epoch INTEGER NOT NULL CHECK(pause_epoch>=0), " +
      "policy_version TEXT NOT NULL, permit_key_policy_revision INTEGER NOT NULL CHECK(permit_key_policy_revision>0), " +
      "signing_key_id TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at>issued_at), " +
      "created_at INTEGER NOT NULL CHECK(created_at>0), PRIMARY KEY(operation_id, attempt_number), " +
      "FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))",
      ...appendOnlyTableTriggers("tenant_directory_registry_operation_attempts", "TENANT_DIRECTORY_REGISTRY_ATTEMPT_IMMUTABLE"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operation_attempts",
        "a",
        "a.operation_id=NEW.operation_id AND a.attempt_number=NEW.attempt_number OR a.permit_id=NEW.permit_id OR a.permit_jti=NEW.permit_jti",
        "TENANT_DIRECTORY_REGISTRY_ATTEMPT_CONFLICT",
      ),
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_operation_outbox (" +
      "outbox_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, attempt_number INTEGER NOT NULL, " +
      "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, " +
      "delivery_state TEXT NOT NULL CHECK(delivery_state IN ('READY','LEASED','ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD')), " +
      "claim_generation INTEGER NOT NULL CHECK(claim_generation>=0), attempt_count INTEGER NOT NULL CHECK(attempt_count>=0), " +
      "next_attempt_at INTEGER NOT NULL, lease_until INTEGER, last_error_code TEXT, created_at INTEGER NOT NULL CHECK(created_at>0), " +
      "updated_at INTEGER NOT NULL CHECK(updated_at>0), UNIQUE(operation_id, attempt_number), " +
      "FOREIGN KEY(operation_id, attempt_number) REFERENCES tenant_directory_registry_operation_attempts(operation_id, attempt_number))",
      immutableDeleteTrigger("tenant_directory_registry_operation_outbox", "TENANT_DIRECTORY_REGISTRY_OUTBOX_IMMUTABLE"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operation_outbox",
        "o",
        "o.outbox_id=NEW.outbox_id OR (o.operation_id=NEW.operation_id AND o.attempt_number=NEW.attempt_number)",
        "TENANT_DIRECTORY_REGISTRY_OUTBOX_CONFLICT",
      ),
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_operation_outbox_update_guard " +
      "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
      "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR OLD.attempt_number<>NEW.attempt_number OR OLD.created_at<>NEW.created_at OR " +
      "NEW.claim_generation<OLD.claim_generation OR NEW.attempt_count<OLD.attempt_count OR " +
      "NOT ((OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1) OR " +
      "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count) OR " +
      "(OLD.delivery_state='UNKNOWN' AND NEW.delivery_state='LEASED' AND NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1)) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_operation_events (" +
      "event_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, aggregate_revision INTEGER NOT NULL CHECK(aggregate_revision>0), " +
      "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, event_type TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, " +
      "actor_id TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "created_at INTEGER NOT NULL CHECK(created_at>0), acceptance_id TEXT NOT NULL, outbox_id TEXT NOT NULL UNIQUE, " +
      "UNIQUE(operation_id, aggregate_revision), " +
      "FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))",
      ...appendOnlyTableTriggers("tenant_directory_registry_operation_events", "TENANT_DIRECTORY_REGISTRY_EVENT_APPEND_ONLY"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operation_events",
        "e",
        "e.event_id=NEW.event_id OR (e.operation_id=NEW.operation_id AND e.aggregate_revision=NEW.aggregate_revision)",
        "TENANT_DIRECTORY_REGISTRY_EVENT_REPLACEMENT",
      ),
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_operation_events_sequence_guard " +
      "BEFORE INSERT ON tenant_directory_registry_operation_events " +
      "WHEN NEW.aggregate_revision<>COALESCE((SELECT MAX(aggregate_revision)+1 FROM tenant_directory_registry_operation_events WHERE operation_id=NEW.operation_id),1) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_EVENT_SEQUENCE'); END",
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_permit_jtis (" +
      "permit_jti TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_id TEXT NOT NULL, " +
      "permit_id TEXT NOT NULL, attempt_number INTEGER NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "consumed_at INTEGER NOT NULL CHECK(consumed_at>0), FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))",
      ...appendOnlyTableTriggers("tenant_directory_registry_permit_jtis", "TENANT_DIRECTORY_REGISTRY_PERMIT_JTI_APPEND_ONLY"),
      uniqueInsertTrigger(
        "tenant_directory_registry_permit_jtis",
        "j",
        "j.permit_jti=NEW.permit_jti",
        "TENANT_DIRECTORY_REGISTRY_PERMIT_JTI_REPLAY",
      ),
      "CREATE TABLE IF NOT EXISTS tenant_directory_registry_operation_scope_locks (" +
      "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, " +
      "operation_id TEXT NOT NULL UNIQUE, accepted_at INTEGER NOT NULL CHECK(accepted_at>0), " +
      "PRIMARY KEY(tenant_id, operation_type, scheduler_namespace), " +
      "FOREIGN KEY(operation_id) REFERENCES tenant_directory_registry_operations(operation_id))",
      ...appendOnlyTableTriggers("tenant_directory_registry_operation_scope_locks", "TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_IMMUTABLE"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operation_scope_locks",
        "l",
        "l.tenant_id=NEW.tenant_id AND l.operation_type=NEW.operation_type AND l.scheduler_namespace=NEW.scheduler_namespace OR l.operation_id=NEW.operation_id",
        "TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_CONFLICT",
      ),
      "CREATE TRIGGER IF NOT EXISTS tenant_directory_registry_operation_scope_locks_insert_guard " +
      "BEFORE INSERT ON tenant_directory_registry_operation_scope_locks " +
      "WHEN NOT EXISTS(SELECT 1 FROM tenant_directory_registry_operations r WHERE r.operation_id=NEW.operation_id AND r.tenant_id=NEW.tenant_id AND r.environment=NEW.environment AND r.operation_type=NEW.operation_type AND r.scheduler_namespace=NEW.scheduler_namespace) " +
      "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_SCOPE_LOCK_REQUIRES_OPERATION'); END",
    ]);

    // Schema v14 adds durable service-owned claim identity and append-only claim events.
    // Existing LEASED rows without authenticated claim provenance are quarantined, never adopted.
    const registryOutboxColumnsBeforeV14 = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)"
    ).toArray().map(column => column.name);
    const registryClaimEventTableBeforeV14 = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'"
    ).toArray().length === 1;
    const registryClaimEventColumnsBeforeV14 = registryClaimEventTableBeforeV14
      ? sql.exec("PRAGMA table_info(tenant_directory_registry_operation_claim_events)").toArray().map(column => column.name)
      : [];
    const registryV14MigrationStatements = [
      ...(!registryOutboxColumnsBeforeV14.includes("claim_request_id")
        ? ["ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_request_id TEXT"] : []),
      ...(!registryOutboxColumnsBeforeV14.includes("claim_principal")
        ? ["ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_principal TEXT"] : []),
      "DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard",
      // Leave legacy LEASED rows untouched here. Schema v15 owns their atomic
      // PRE_QUARANTINE snapshot and quarantine transition; v14 must not erase the lease first.
      registryClaimEventsTableSql({ includeJti: false }).replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "),
      ...(!registryClaimEventTableBeforeV14 || registryClaimEventColumnsBeforeV14.includes("request_digest")
        ? [] : ["ALTER TABLE tenant_directory_registry_operation_claim_events ADD COLUMN request_digest TEXT"]),
      "DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_update",
      "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_registry_claim_events_by_request ON tenant_directory_registry_operation_claim_events(outbox_id, claim_request_id)",
      ...appendOnlyTableTriggers("tenant_directory_registry_operation_claim_events", "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY"),
      uniqueInsertTrigger(
        "tenant_directory_registry_operation_claim_events",
        "c",
        "c.claim_event_id=NEW.claim_event_id OR (c.outbox_id=NEW.outbox_id AND c.claim_generation=NEW.claim_generation)",
        "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_CONFLICT",
      ),
      "DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard",
      registryClaimEventInsertGuardSql({ requireV15ClaimProof: false }),
      registryOutboxUpdateGuardSql({ requireV15ClaimProof: false, allowExpiredReclaim: true }),
    ];
    if (schemaVersionBefore < 14) applyTenantDirectorySchemaMigration(this.ctx, 14, registryV14MigrationStatements);
    applyTenantDirectoryRegistrySchemaMigrationV15(this.ctx);
    applyTenantDirectoryRegistrySchemaMigrationV16(this.ctx);
    applyTenantDirectoryRegistrySchemaMigrationV17(this.ctx);
    applyTenantDirectoryRegistrySchemaMigrationV18(this.ctx);
    applyTenantDirectoryRegistrySchemaMigrationV19(this.ctx);
    applyTenantDirectoryRegistrySchemaMigrationV20(this.ctx);

    const schemaVersionAfterRegistryMigration = Number(sql.exec("SELECT MAX(version) AS version FROM tenant_directory_schema_migrations").one().version ?? 0);
    const reservationSnapshotIntegrity = registryAdmissionReservationSnapshotIntegrityValid(sql);
    const registryScopeLockLifecycleIntegrity = registryScopeLockLifecycleIntegrityValid(sql);
    const registryOutboxColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)"
    ).toArray().map(column => column.name);
    const registryClaimEventTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'"
    ).toArray();
    const registryClaimEventTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_registry_operation_claim_events_no_update'," +
      "'tenant_directory_registry_operation_claim_events_no_delete'," +
      "'tenant_directory_registry_operation_claim_events_no_replace','tenant_directory_registry_operation_claim_events_insert_guard')"
    ).toArray();
    const registryClaimEventColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_claim_events)"
    ).toArray().map(column => column.name);
    const registryClaimIndexes = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN (" +
      "'tenant_directory_registry_outbox_claim_request_unique'," +
      "'tenant_directory_registry_outbox_claim_jti_unique'," +
      "'tenant_directory_registry_claim_events_by_jti'," +
      "'tenant_directory_registry_claim_events_by_request')"
    ).toArray();
    const requiredV15OutboxColumns = [
      "claim_request_id", "claim_principal", "claim_request_digest", "claim_assertion_jti",
    ];
    const requiredV15EventColumns = [
      "request_digest", "claim_assertion_jti", "claim_request_id", "claim_principal", "claim_generation", "provenance_status",
    ];
    const hasRequiredV15OutboxColumns = requiredV15OutboxColumns.every(name => registryOutboxColumns.includes(name));
    const hasRequiredV15EventColumns = requiredV15EventColumns.every(name => registryClaimEventColumns.includes(name));
    const hasClaimEventTable = registryClaimEventTable.length === 1;
    const invalidRegistryClaimEvents = hasClaimEventTable && registryClaimEventColumns.includes("request_digest")
      ? Number(sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events " +
          "WHERE request_digest IS NOT NULL AND (length(request_digest)<>64 OR request_digest GLOB '*[^0-9a-f]*')"
        ).one().count)
      : 1;
    const invalidRegistryClaimProvenance = hasClaimEventTable && registryClaimEventColumns.includes("provenance_status")
      ? Number(sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events e WHERE " +
          registryClaimEventProvenanceInvalidSql("e")
        ).one().count)
      : 1;
    const invalidActiveRegistryClaims = hasRequiredV15OutboxColumns && hasRequiredV15EventColumns && hasClaimEventTable
      ? Number(sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_outbox o " +
          "WHERE o.delivery_state='LEASED' AND (" + registryOutboxActiveClaimInvalidSql("o") + ")"
        ).one().count)
      : 1;
    if (schemaVersionAfterRegistryMigration !== 20 || !reservationSnapshotIntegrity || !registryScopeLockLifecycleIntegrity ||
        !hasRequiredV15OutboxColumns || !hasRequiredV15EventColumns ||
        invalidRegistryClaimEvents !== 0 || invalidRegistryClaimProvenance !== 0 || invalidActiveRegistryClaims !== 0 ||
        !hasClaimEventTable || registryClaimEventTriggers.length !== 4 ||
        registryClaimIndexes.length !== 4 || !registryClaimIndexesValid(sql) ||
      !registryAdmissionReservationTriggersValid(sql) ||
        !registryClaimTriggerDefinitionsValid(sql, { requireV16Provenance: true }) ||
        sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_claim_migration_quarantine'").toArray().length !== 1) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 15 requires complete durable Registry claim identity, append-only events, unique indexes, and verified active claims.");
    }

    const registryOperationTables = TENANT_DIRECTORY_REGISTRY_TABLES;
    const registryOperationTriggers = TENANT_DIRECTORY_REGISTRY_TRIGGERS;
    const registryTablesPresent = registryOperationTables.every(name =>
      sql.exec("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length === 1);
    const registryTriggersPresent = registryOperationTriggers.every(name =>
      sql.exec("SELECT 1 AS present FROM sqlite_master WHERE type='trigger' AND name=?", name).toArray().length === 1);
    if (!registryTablesPresent || !registryTriggersPresent) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 14 requires complete immutable Registry-operation claim storage.");
    }

  }


  async acceptRegistryOperation({ permit, operationPayload } = {}) {
    const nowMs = Date.now();
    timestamp(nowMs);
    const verified = await verifyTenantRegistryOperationPermit(
      this.env,
      permit,
      operationPayload,
      nowMs,
    );
    const namespaceTenantId = this.ctx.id?.name;
    if (typeof namespaceTenantId !== "string" ||
        namespaceTenantId !== verified.tenantId) {
      throw fail(
        "TENANT_DIRECTORY_NAMESPACE_MISMATCH",
        "Registry permit tenant does not match this named TenantDirectory Durable Object.",
      );
    }
    let result;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const health = this.ping();
      if (!health.ok) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Tenant Directory Registry-operation storage is not ready.");
      }

      const existingJti = sql.exec(
        "SELECT tenant_id, environment, operation_id, permit_id, attempt_number, request_digest " +
        "FROM tenant_directory_registry_permit_jtis WHERE permit_jti=?",
        verified.permitJti,
      ).toArray()[0] ?? null;
      if (existingJti) {
        if (existingJti.tenant_id !== verified.tenantId ||
            existingJti.environment !== verified.environment ||
            existingJti.operation_id !== verified.operationId ||
            existingJti.permit_id !== verified.permitId ||
            Number(existingJti.attempt_number) !== verified.attemptNumber ||
            existingJti.request_digest !== verified.requestDigest) {
          throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_REPLAY_CONFLICT", "Registry permit JTI was already consumed for different operation content.");
        }
        const root = sql.exec(
          "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=?",
          verified.operationId,
        ).toArray()[0] ?? null;
        const attempt = sql.exec(
          "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? AND attempt_number=?",
          verified.operationId,
          verified.attemptNumber,
        ).toArray()[0] ?? null;
        const outbox = sql.exec(
          "SELECT * FROM tenant_directory_registry_operation_outbox WHERE operation_id=? AND attempt_number=?",
          verified.operationId,
          verified.attemptNumber,
        ).toArray()[0] ?? null;
        const event = sql.exec(
          "SELECT * FROM tenant_directory_registry_operation_events WHERE operation_id=? AND aggregate_revision=1",
          verified.operationId,
        ).toArray()[0] ?? null;
        const auditEvent = sql.exec(
          "SELECT event_id, tenant_id, project_id, actor_id, operation, target_digest, " +
          "before_version, after_version, details_json, created_at " +
          "FROM tenant_directory_audit_events WHERE event_id=?",
          root?.audit_event_id ?? "",
        ).toArray()[0] ?? null;
        const scopeLock = sql.exec(
          "SELECT tenant_id, environment, operation_type, scheduler_namespace, operation_id, created_at AS accepted_at " +
          "FROM tenant_directory_registry_operation_scope_lock_events " +
          "WHERE tenant_id=? AND environment=? AND operation_type=? AND scheduler_namespace=? AND operation_id=? AND event_type='ACQUIRED'",
          verified.tenantId,
          verified.environment,
          verified.operationType,
          verified.schedulerNamespace,
          verified.operationId,
        ).toArray()[0] ?? null;
        const expectedAuditDetails = {
          operationId: verified.operationId,
          taskId: verified.taskId,
          operationType: verified.operationType,
          schedulerNamespace: verified.schedulerNamespace,
          scheduledWindow: verified.scheduledWindow,
          permitId: verified.permitId,
          permitJti: verified.permitJti,
          requestDigest: verified.requestDigest,
        };
        if (!root || !attempt || !outbox || !event || !auditEvent || !scopeLock ||
            root.tenant_id !== verified.tenantId ||
            root.environment !== verified.environment ||
            root.operation_type !== verified.operationType ||
            root.scheduler_namespace !== verified.schedulerNamespace ||
            root.scheduled_window !== verified.scheduledWindow ||
            root.project_id !== verified.projectId ||
            root.task_id !== verified.taskId ||
            root.request_digest !== verified.requestDigest ||
            !root.acceptance_id ||
            !root.audit_event_id ||
            !Number.isSafeInteger(Number(root.created_at)) ||
            attempt.tenant_id !== verified.tenantId ||
            attempt.environment !== verified.environment ||
            Number(attempt.attempt_number) !== verified.attemptNumber ||
            attempt.permit_id !== verified.permitId ||
            attempt.permit_jti !== verified.permitJti ||
            attempt.request_digest !== verified.requestDigest ||
            Number(attempt.tenant_revision) !== verified.tenantRevision ||
            Number(attempt.pause_epoch) !== verified.pauseEpoch ||
            attempt.policy_version !== verified.policyVersion ||
            Number(attempt.permit_key_policy_revision) !== verified.permitKeyPolicyRevision ||
            attempt.signing_key_id !== verified.signingKeyId ||
            Number(attempt.issued_at) !== verified.issuedAt ||
            Number(attempt.expires_at) !== verified.expiresAt ||
            outbox.tenant_id !== verified.tenantId ||
            outbox.environment !== verified.environment ||
            outbox.outbox_id !== event.outbox_id ||
            !["READY", "LEASED", "ACKNOWLEDGED", "UNKNOWN", "OPERATOR_HOLD"].includes(outbox.delivery_state) ||
            event.event_id !== root.acceptance_id ||
            Number(event.aggregate_revision) !== 1 ||
            event.tenant_id !== verified.tenantId ||
            event.environment !== verified.environment ||
            event.event_type !== "registry.operation.accepted" ||
            event.from_state !== null ||
            event.to_state !== "ACCEPTED" ||
            event.actor_id !== "tenant-registry" ||
            event.request_digest !== verified.requestDigest ||
            event.acceptance_id !== root.acceptance_id ||
            event.outbox_id !== outbox.outbox_id ||
            auditEvent.event_id !== root.audit_event_id ||
            auditEvent.tenant_id !== verified.tenantId ||
            auditEvent.project_id !== verified.projectId ||
            auditEvent.actor_id !== "tenant-registry" ||
            auditEvent.operation !== "acceptRegistryOperation" ||
            auditEvent.target_digest !== verified.requestDigest ||
            auditEvent.before_version !== null ||
            Number(auditEvent.after_version) !== 1 ||
            auditEvent.details_json !== JSON.stringify(expectedAuditDetails) ||
            Number(auditEvent.created_at) !== Number(root.created_at) ||
            scopeLock.tenant_id !== verified.tenantId ||
            scopeLock.environment !== verified.environment ||
            scopeLock.operation_type !== verified.operationType ||
            scopeLock.scheduler_namespace !== verified.schedulerNamespace ||
            scopeLock.operation_id !== verified.operationId ||
            Number(scopeLock.accepted_at) !== Number(root.created_at)) {
          throw fail("TENANT_DIRECTORY_REGISTRY_STATE_CORRUPT", "A replayed Registry operation has incomplete or inconsistent durable records.");
        }
        result = {
          accepted: true,
          replayed: true,
          state: "ACCEPTED",
          acceptanceId: root.acceptance_id,
          eventId: event.event_id,
          outboxId: outbox.outbox_id,
          operationId: verified.operationId,
          tenantId: verified.tenantId,
          environment: verified.environment,
          projectId: verified.projectId,
          taskId: verified.taskId,
          operationType: verified.operationType,
          schedulerNamespace: verified.schedulerNamespace,
          scheduledWindow: verified.scheduledWindow,
          attemptNumber: verified.attemptNumber,
          permitId: verified.permitId,
          permitJti: verified.permitJti,
          requestDigest: verified.requestDigest,
        };
        return;
      }

      if (verified.expired) {
        throw fail("TENANT_DIRECTORY_REGISTRY_PERMIT_EXPIRED", "An expired Registry permit cannot create a new acceptance.");
      }

      const existingRoot = sql.exec(
        "SELECT operation_id, request_digest FROM tenant_directory_registry_operations WHERE operation_id=?",
        verified.operationId,
      ).toArray()[0] ?? null;
      if (existingRoot) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OPERATION_CONFLICT", "The operation root already exists without the supplied accepted permit JTI.");
      }
      const existingLock = sql.exec(
        "SELECT operation_id FROM tenant_directory_registry_active_operation_scope_locks " +
        "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
        verified.tenantId,
        verified.operationType,
        verified.schedulerNamespace,
      ).toArray()[0] ?? null;
      if (existingLock) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OPERATION_SCOPE_BUSY", "A prior operation in this tenant scheduler scope has not been authoritatively resolved.");
      }

      const acceptanceId = "td-registry-accept-" + crypto.randomUUID();
      const outboxId = "td-registry-outbox-" + crypto.randomUUID();
      const auditEventId = this.#appendAuditEvent(
        sql,
        { subject: "tenant-registry", targetDigest: verified.requestDigest },
        "acceptRegistryOperation",
        verified.tenantId,
        verified.projectId,
        verified.operationId,
        null,
        1,
        nowMs,
        {
          operationId: verified.operationId,
          taskId: verified.taskId,
          operationType: verified.operationType,
          schedulerNamespace: verified.schedulerNamespace,
          scheduledWindow: verified.scheduledWindow,
          permitId: verified.permitId,
          permitJti: verified.permitJti,
          requestDigest: verified.requestDigest,
        },
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operations(" +
        "operation_id, tenant_id, environment, operation_type, scheduler_namespace, scheduled_window, " +
        "project_id, task_id, request_digest, acceptance_id, audit_event_id, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verified.operationId,
        verified.tenantId,
        verified.environment,
        verified.operationType,
        verified.schedulerNamespace,
        verified.scheduledWindow,
        verified.projectId,
        verified.taskId,
        verified.requestDigest,
        acceptanceId,
        auditEventId,
        nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_attempts(" +
        "operation_id, attempt_number, tenant_id, environment, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision, signing_key_id, " +
        "issued_at, expires_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verified.operationId,
        verified.attemptNumber,
        verified.tenantId,
        verified.environment,
        verified.permitId,
        verified.permitJti,
        verified.requestDigest,
        verified.tenantRevision,
        verified.pauseEpoch,
        verified.policyVersion,
        verified.permitKeyPolicyRevision,
        verified.signingKeyId,
        verified.issuedAt,
        verified.expiresAt,
        nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_permit_jtis(" +
        "permit_jti, tenant_id, environment, operation_id, permit_id, attempt_number, request_digest, consumed_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        verified.permitJti,
        verified.tenantId,
        verified.environment,
        verified.operationId,
        verified.permitId,
        verified.attemptNumber,
        verified.requestDigest,
        nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_outbox(" +
        "outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, claim_generation, attempt_count, " +
        "next_attempt_at, lease_until, last_error_code, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, 'READY', 0, 0, ?, NULL, NULL, ?, ?)",
        outboxId,
        verified.operationId,
        verified.attemptNumber,
        verified.tenantId,
        verified.environment,
        nowMs,
        nowMs,
        nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_events(" +
        "event_id, operation_id, aggregate_revision, tenant_id, environment, event_type, from_state, to_state, " +
        "actor_id, request_digest, created_at, acceptance_id, outbox_id) " +
        "VALUES(?, ?, 1, ?, ?, 'registry.operation.accepted', NULL, 'ACCEPTED', ?, ?, ?, ?, ?)",
        acceptanceId,
        verified.operationId,
        verified.tenantId,
        verified.environment,
        "tenant-registry",
        verified.requestDigest,
        nowMs,
        acceptanceId,
        outboxId,
      );
      const scopeRevision = Number(sql.exec(
        "SELECT COALESCE(MAX(revision),0) AS revision FROM tenant_directory_registry_operation_scope_lock_events " +
        "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
        verified.tenantId, verified.operationType, verified.schedulerNamespace,
      ).one().revision) + 1;
      const scopeLockEventId = "td-registry-scope-event-" + crypto.randomUUID();
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_scope_lock_events(" +
        "event_id,tenant_id,environment,operation_type,scheduler_namespace,operation_id,revision,event_type,resolution_receipt_digest,created_at) " +
        "VALUES(?,?,?,?,?,?,?,'ACQUIRED',NULL,?)",
        scopeLockEventId, verified.tenantId, verified.environment, verified.operationType,
        verified.schedulerNamespace, verified.operationId, scopeRevision, nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_active_operation_scope_locks(" +
        "tenant_id,environment,operation_type,scheduler_namespace,operation_id,revision,acquired_at) " +
        "VALUES(?,?,?,?,?,?,?)",
        verified.tenantId, verified.environment, verified.operationType, verified.schedulerNamespace,
        verified.operationId, scopeRevision, nowMs,
      );

      const persistedRoot = sql.exec(
        "SELECT operation_id, acceptance_id, audit_event_id FROM tenant_directory_registry_operations WHERE operation_id=?",
        verified.operationId,
      ).toArray()[0];
      const persistedJti = sql.exec(
        "SELECT operation_id, permit_id, request_digest FROM tenant_directory_registry_permit_jtis WHERE permit_jti=?",
        verified.permitJti,
      ).toArray()[0];
      const persistedOutbox = sql.exec(
        "SELECT outbox_id, delivery_state FROM tenant_directory_registry_operation_outbox WHERE operation_id=? AND attempt_number=?",
        verified.operationId,
        verified.attemptNumber,
      ).toArray()[0];
      const persistedScopeEvent = sql.exec(
        "SELECT event_id, revision, event_type FROM tenant_directory_registry_operation_scope_lock_events WHERE operation_id=? AND event_type='ACQUIRED'",
        verified.operationId,
      ).toArray()[0];
      const persistedActiveScope = sql.exec(
        "SELECT operation_id, revision FROM tenant_directory_registry_active_operation_scope_locks WHERE operation_id=?",
        verified.operationId,
      ).toArray()[0];
      if (!persistedRoot || !persistedJti || !persistedOutbox || !persistedScopeEvent || !persistedActiveScope ||
          persistedRoot.acceptance_id !== acceptanceId ||
          persistedRoot.audit_event_id !== auditEventId ||
          persistedJti.operation_id !== verified.operationId ||
          persistedJti.permit_id !== verified.permitId ||
          persistedJti.request_digest !== verified.requestDigest ||
          persistedOutbox.outbox_id !== outboxId ||
          persistedOutbox.delivery_state !== "READY" ||
          persistedScopeEvent.event_type !== "ACQUIRED" ||
          Number(persistedScopeEvent.revision) !== scopeRevision ||
          persistedActiveScope.operation_id !== verified.operationId ||
          Number(persistedActiveScope.revision) !== scopeRevision) {
        throw fail("TENANT_DIRECTORY_REGISTRY_STATE_CORRUPT", "Registry operation acceptance did not persist atomically.");
      }
      result = {
        accepted: true,
        replayed: false,
        state: "ACCEPTED",
        acceptanceId,
        eventId: acceptanceId,
        outboxId,
        operationId: verified.operationId,
        tenantId: verified.tenantId,
        environment: verified.environment,
        projectId: verified.projectId,
        taskId: verified.taskId,
        operationType: verified.operationType,
        schedulerNamespace: verified.schedulerNamespace,
        scheduledWindow: verified.scheduledWindow,
        attemptNumber: verified.attemptNumber,
        permitId: verified.permitId,
        permitJti: verified.permitJti,
        requestDigest: verified.requestDigest,
      };
    });
    return result;
  }


  async claimRegistryOperationOutbox(input = {}) {
    if (!this.ping().ok) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Tenant Directory Registry Outbox claim storage is not ready.");
    }
    const expectedKeys = [
      "assertion", "attemptNumber", "claimRequestId", "environment", "leaseMs",
      "operationId", "outboxId", "requestDigest", "tenantId",
    ].sort(compareCodeUnits);
    const actualKeys = Object.keys(input ?? {}).sort(compareCodeUnits);
    if (actualKeys.length !== expectedKeys.length ||
        actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry Outbox claim contains unknown or missing fields.");
    }

    const tenantId = identifier(input.tenantId, "tenantId");
    const operationId = identifier(input.operationId, "operationId");
    const outboxId = identifier(input.outboxId, "outboxId");
    if (!Number.isSafeInteger(input.attemptNumber) || input.attemptNumber < 1 || input.attemptNumber > 8) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "attemptNumber is invalid.");
    }
    const claimRequestId = identifier(input.claimRequestId, "claimRequestId");
    if (!(input.environment === "staging" || input.environment === "production") ||
        !SHA256.test(input.requestDigest ?? "") ||
        !Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1000 || input.leaseMs > 300000 ||
        typeof input.assertion !== "string" || input.assertion.length > 4096) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry Outbox claim scope or lease duration is invalid.");
    }
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Registry Outbox claim tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const initialRoot = sql.exec(
      "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
      operationId, tenantId,
    ).toArray()[0] ?? null;
    const initialOutbox = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=? AND environment=?",
      outboxId, operationId, tenantId, input.environment,
    ).toArray()[0] ?? null;
    if (!initialRoot || !initialOutbox ||
        Number(initialOutbox.attempt_number) !== input.attemptNumber ||
        initialRoot.environment !== input.environment ||
        initialRoot.request_digest !== input.requestDigest ||
        initialOutbox.operation_id !== operationId) {
      throw fail("TENANT_DIRECTORY_REGISTRY_OUTBOX_SCOPE_MISMATCH", "Registry Outbox claim does not match an accepted operation.");
    }

    const attempt = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? AND attempt_number=?",
      operationId, initialOutbox.attempt_number,
    ).toArray()[0] ?? null;
    if (!attempt || attempt.tenant_id !== tenantId || attempt.environment !== input.environment ||
        attempt.request_digest !== input.requestDigest) {
      throw fail("TENANT_DIRECTORY_REGISTRY_STATE_CORRUPT", "Registry Outbox claim has no matching immutable attempt.");
    }

    const nowMs = timestamp(Date.now());
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        input.assertion,
        {
          subject: "orchestrator-ledger",
          role: "agent",
          operation: "claimRegistryOperationOutbox",
          tenantId,
          projectId: initialRoot.project_id,
          taskId: initialRoot.task_id,
          operationId,
          outboxId,
          attemptNumber: input.attemptNumber,
          environment: input.environment,
          claimRequestId,
          requestDigest: input.requestDigest,
          leaseMs: input.leaseMs,
          nowMs,
        },
      );
    } catch {
      throw fail("AUTHENTICATED_WORKER_REQUIRED", "Registry Outbox claim assertion is invalid.");
    }
    if (verifiedAssertion.subject !== "orchestrator-ledger" ||
        verifiedAssertion.operation !== "claimRegistryOperationOutbox" ||
        verifiedAssertion.tenantId !== tenantId || verifiedAssertion.projectId !== initialRoot.project_id ||
        verifiedAssertion.taskId !== initialRoot.task_id || verifiedAssertion.operationId !== operationId ||
        verifiedAssertion.outboxId !== outboxId || verifiedAssertion.attemptNumber !== input.attemptNumber ||
        verifiedAssertion.environment !== input.environment || verifiedAssertion.claimRequestId !== claimRequestId ||
        verifiedAssertion.requestDigest !== input.requestDigest || verifiedAssertion.leaseMs !== input.leaseMs) {
      throw fail("AUTHENTICATED_WORKER_REQUIRED", "Registry Outbox claim assertion principal is invalid.");
    }

    const leaseUntil = nowMs + input.leaseMs;
    if (!Number.isSafeInteger(leaseUntil) || leaseUntil <= nowMs) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry Outbox lease expiry is invalid.");
    }

    let result;
    this.ctx.storage.transactionSync(() => {
      const currentRoot = sql.exec(
        "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
        operationId, tenantId,
      ).toArray()[0] ?? null;
      const currentOutbox = sql.exec(
        "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=? AND environment=?",
        outboxId, operationId, tenantId, input.environment,
      ).toArray()[0] ?? null;
      if (!currentRoot || !currentOutbox ||
          Number(currentOutbox.attempt_number) !== input.attemptNumber ||
          currentRoot.environment !== input.environment ||
          currentRoot.request_digest !== input.requestDigest ||
          currentRoot.project_id !== initialRoot.project_id ||
          currentRoot.task_id !== initialRoot.task_id) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OUTBOX_SCOPE_MISMATCH", "Registry Outbox scope changed before claim commit.");
      }

      if (currentOutbox.delivery_state === "LEASED" &&
          currentOutbox.claim_request_id === claimRequestId &&
          currentOutbox.claim_principal === "orchestrator-ledger" &&
          currentOutbox.claim_request_digest === input.requestDigest &&
          currentOutbox.claim_assertion_jti === verifiedAssertion.jti &&
          Number(currentOutbox.lease_until) > nowMs) {
        const replayClaimEvent = sql.exec(
          "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
          outboxId, currentOutbox.claim_generation,
        ).toArray()[0] ?? null;
        if (!replayClaimEvent ||
            replayClaimEvent.provenance_status !== "VERIFIED_V16" ||
            replayClaimEvent.event_type !== "registry.outbox.claimed" ||
            replayClaimEvent.operation_id !== operationId ||
            replayClaimEvent.outbox_id !== outboxId ||
            replayClaimEvent.tenant_id !== tenantId ||
            replayClaimEvent.environment !== input.environment ||
            replayClaimEvent.request_digest !== input.requestDigest ||
            replayClaimEvent.claim_request_id !== claimRequestId ||
            replayClaimEvent.claim_principal !== "orchestrator-ledger" ||
            replayClaimEvent.claim_assertion_jti !== currentOutbox.claim_assertion_jti ||
            Number(replayClaimEvent.claim_generation) !== Number(currentOutbox.claim_generation) ||
            Number(replayClaimEvent.lease_until) !== Number(currentOutbox.lease_until)) {
          throw fail("TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_VERIFY_FAILED",
            "Registry Outbox replay has no matching immutable claim event.");
        }
        result = {
          claimed: true, replay: true, tenantId, environment: input.environment,
          operationId, outboxId, claimRequestId, claimPrincipal: "orchestrator-ledger",
          claimGeneration: Number(currentOutbox.claim_generation),
          claimAssertionJti: currentOutbox.claim_assertion_jti,
          leaseUntil: Number(currentOutbox.lease_until), deliveryState: "LEASED",
          claimEventId: replayClaimEvent.claim_event_id,
        };
        return;
      }

      if (currentOutbox.delivery_state === "LEASED" && Number(currentOutbox.lease_until) > nowMs) {
        result = {
          claimed: false, reason: "REGISTRY_OUTBOX_LEASE_ACTIVE",
          claimGeneration: Number(currentOutbox.claim_generation),
        };
        return;
      }
      if (currentOutbox.delivery_state === "LEASED" &&
          Number(currentOutbox.lease_until) <= nowMs) {
        result = {
          claimed: false, reason: "REGISTRY_OUTBOX_RECONCILIATION_REQUIRED",
          claimGeneration: Number(currentOutbox.claim_generation),
        };
        return;
      }
      const priorClaimRequest = sql.exec(
        "SELECT claim_generation FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_request_id=?",
        outboxId, claimRequestId,
      ).toArray()[0] ?? null;
      if (priorClaimRequest) {
        result = {
          claimed: false, reason: "REGISTRY_OUTBOX_CLAIM_REQUEST_REUSED",
          claimGeneration: Number(currentOutbox.claim_generation),
        };
        return;
      }
      if (currentOutbox.delivery_state === "READY" && Number(currentOutbox.next_attempt_at) > nowMs) {
        result = { claimed: false, reason: "REGISTRY_OUTBOX_NOT_DUE" };
        return;
      }
      const isInitialClaim = currentOutbox.delivery_state === "READY";
      if (!isInitialClaim) {
        result = {
          claimed: false, reason: "REGISTRY_OUTBOX_NOT_CLAIMABLE",
          deliveryState: currentOutbox.delivery_state,
        };
        return;
      }
      const previousGeneration = Number(currentOutbox.claim_generation);
      const previousAttemptCount = Number(currentOutbox.attempt_count);
      if (!Number.isSafeInteger(previousGeneration) || previousGeneration < 0 ||
          previousGeneration >= Number.MAX_SAFE_INTEGER ||
          !Number.isSafeInteger(previousAttemptCount) || previousAttemptCount < 0 ||
          previousAttemptCount >= Number.MAX_SAFE_INTEGER) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OUTBOX_COUNTER_INVALID", "Registry Outbox claim counters are invalid.");
      }
      sql.exec(
        "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='LEASED', " +
        "claim_generation=claim_generation+1, attempt_count=attempt_count+1, claim_request_id=?, " +
        "claim_principal='orchestrator-ledger', claim_request_digest=?, claim_assertion_jti=?, " +
        "lease_until=?, last_error_code=NULL, updated_at=? " +
        "WHERE outbox_id=? AND operation_id=? AND tenant_id=? AND environment=? " +
        "AND claim_generation=? AND attempt_count=? AND (" +
        "(delivery_state='READY' AND next_attempt_at<=?) OR " +
        "(delivery_state='LEASED' AND lease_until IS NOT NULL AND lease_until<=?)) " +
        "AND EXISTS(SELECT 1 FROM tenant_directory_registry_operations r " +
        "INNER JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=r.operation_id " +
        "WHERE r.operation_id=? AND r.tenant_id=? AND r.environment=? AND r.request_digest=? " +
        "AND r.project_id=? AND r.task_id=? AND a.attempt_number=? AND a.request_digest=?)",
        claimRequestId, input.requestDigest, verifiedAssertion.jti, leaseUntil, nowMs, outboxId, operationId, tenantId, input.environment,
        previousGeneration, previousAttemptCount, nowMs, nowMs,
        operationId, tenantId, input.environment, input.requestDigest,
        currentRoot.project_id, currentRoot.task_id, currentOutbox.attempt_number, input.requestDigest,
      );
      const changed = Number(sql.exec("SELECT changes() AS count").one().count);
      if (changed !== 1) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OUTBOX_CLAIM_RACE", "Registry Outbox claim lost its compare-and-set race.");
      }
      const claimed = sql.exec(
        "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        outboxId,
      ).toArray()[0] ?? null;
      if (!claimed || claimed.delivery_state !== "LEASED" ||
          claimed.claim_request_id !== claimRequestId ||
          claimed.claim_principal !== "orchestrator-ledger" ||
          claimed.claim_request_digest !== input.requestDigest ||
          claimed.claim_assertion_jti !== verifiedAssertion.jti ||
          Number(claimed.claim_generation) !== previousGeneration + 1 ||
          Number(claimed.attempt_count) !== previousAttemptCount + 1 ||
          Number(claimed.lease_until) !== leaseUntil ||
          Number(claimed.updated_at) !== nowMs) {
        throw fail("TENANT_DIRECTORY_REGISTRY_OUTBOX_CLAIM_VERIFY_FAILED", "Registry Outbox claim persistence verification failed.");
      }
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_claim_events(" +
        "claim_event_id, outbox_id, operation_id, attempt_number, tenant_id, environment, request_digest, claim_request_id, " +
        "claim_principal, claim_assertion_jti, claim_generation, lease_until, event_type, created_at, provenance_status) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'orchestrator-ledger', ?, ?, ?, ?, ?, 'VERIFIED_V16')",
        "td-registry-claim-event-" + crypto.randomUUID(), outboxId, operationId,
        currentOutbox.attempt_number, tenantId, input.environment, input.requestDigest, claimRequestId,
        verifiedAssertion.jti, previousGeneration + 1, leaseUntil,
        "registry.outbox.claimed",
        nowMs,
      );
      const claimEvent = sql.exec(
        "SELECT claim_event_id FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
        outboxId, previousGeneration + 1,
      ).toArray()[0] ?? null;
      if (!claimEvent) {
        throw fail("TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_VERIFY_FAILED", "Registry Outbox claim audit event was not persisted.");
      }
      result = {
        claimed: true, replay: false, tenantId, environment: input.environment,
        operationId, outboxId, claimRequestId, claimPrincipal: "orchestrator-ledger",
        claimGeneration: previousGeneration + 1, claimAssertionJti: verifiedAssertion.jti,
        leaseUntil, deliveryState: "LEASED", claimEventId: claimEvent.claim_event_id,
      };
    });
    return result;
  }


  getRegistryAdmissionReservationContext(input = {}) {
    if (!this.ping().ok) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Tenant Directory Registry admission context storage is not ready.");
    }
    const expectedKeys = ["attemptNumber", "environment", "operationId", "outboxId", "requestDigest", "tenantId"]
      .sort(compareCodeUnits);
    const actualKeys = Object.keys(input ?? {}).sort(compareCodeUnits);
    if (actualKeys.length !== expectedKeys.length ||
        actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry admission reservation context contains unknown or missing fields.");
    }
    const tenantId = identifier(input.tenantId, "tenantId");
    const operationId = identifier(input.operationId, "operationId");
    const outboxId = identifier(input.outboxId, "outboxId");
    if (!(input.environment === "staging" || input.environment === "production") ||
        !SHA256.test(input.requestDigest ?? "") ||
        !Number.isSafeInteger(input.attemptNumber) || input.attemptNumber < 1 || input.attemptNumber > 8) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry admission reservation context scope is invalid.");
    }
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Registry admission reservation context tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const root = sql.exec(
      "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
      operationId, tenantId,
    ).toArray()[0] ?? null;
    if (!root) return { found: false, valid: false, reason: "DIRECTORY_OPERATION_NOT_FOUND" };
    const outbox = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=?",
      outboxId, operationId, tenantId,
    ).toArray()[0] ?? null;
    const attempt = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? AND attempt_number=?",
      operationId, input.attemptNumber,
    ).toArray()[0] ?? null;
    if (!outbox || !attempt) {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_CLAIM_NOT_FOUND" };
    }
    const claimEvent = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
      outboxId, outbox.claim_generation,
    ).toArray()[0] ?? null;
    const reservation = sql.exec(
      "SELECT * FROM tenant_directory_registry_admission_reservations WHERE outbox_id=? AND operation_id=? AND tenant_id=?",
      outboxId, operationId, tenantId,
    ).toArray()[0] ?? null;
    const reservationValid = !reservation || (
      reservation.tenant_id === tenantId &&
      reservation.environment === root.environment &&
      reservation.project_id === root.project_id &&
      reservation.task_id === root.task_id &&
      reservation.operation_id === operationId &&
      reservation.outbox_id === outboxId &&
      Number(reservation.attempt_number) === input.attemptNumber &&
      reservation.registry_operation_digest === root.request_digest &&
      reservation.claim_request_id === outbox.claim_request_id &&
      reservation.claim_principal === outbox.claim_principal &&
      Number(reservation.claim_generation) === Number(outbox.claim_generation) &&
      reservation.claim_assertion_jti === outbox.claim_assertion_jti &&
      Number(reservation.claim_lease_until) === Number(outbox.lease_until) &&
      typeof reservation.admission_id === "string" && reservation.admission_id.length > 0 &&
      SHA256.test(reservation.registry_linkage_digest ?? "") &&
      SHA256.test(reservation.registry_acceptance_receipt_digest ?? "") &&
      typeof reservation.reservation_assertion_jti === "string" && reservation.reservation_assertion_jti.length > 0 &&
      typeof reservation.reservation_key_id === "string" && reservation.reservation_key_id.length > 0 &&
      typeof reservation.reservation_assertion === "string" && reservation.reservation_assertion.length > 0 &&
      Number.isSafeInteger(Number(reservation.reserved_at))
    );
    const valid = Boolean(reservationValid &&
      root.tenant_id === tenantId &&
      root.environment === input.environment &&
      root.request_digest === input.requestDigest &&
      root.project_id && root.task_id &&
      outbox.environment === root.environment &&
      Number(outbox.attempt_number) === input.attemptNumber &&
      outbox.delivery_state === "LEASED" &&
      outbox.claim_principal === "orchestrator-ledger" &&
      outbox.claim_request_digest === root.request_digest &&
      typeof outbox.claim_request_id === "string" && outbox.claim_request_id.length > 0 &&
      typeof outbox.claim_assertion_jti === "string" && outbox.claim_assertion_jti.length > 0 &&
      Number.isSafeInteger(Number(outbox.claim_generation)) && Number(outbox.claim_generation) >= 1 &&
      Number.isSafeInteger(Number(outbox.lease_until)) && Number(outbox.lease_until) > Date.now() &&
      attempt.tenant_id === tenantId &&
      attempt.environment === root.environment &&
      attempt.request_digest === root.request_digest &&
      Number(attempt.attempt_number) === input.attemptNumber &&
      claimEvent &&
      claimEvent.provenance_status === "VERIFIED_V16" &&
      claimEvent.event_type === "registry.outbox.claimed" &&
      claimEvent.operation_id === operationId &&
      claimEvent.outbox_id === outboxId &&
      Number(claimEvent.attempt_number) === input.attemptNumber &&
      claimEvent.tenant_id === tenantId &&
      claimEvent.environment === root.environment &&
      claimEvent.request_digest === root.request_digest &&
      claimEvent.claim_request_id === outbox.claim_request_id &&
      claimEvent.claim_principal === outbox.claim_principal &&
      claimEvent.claim_assertion_jti === outbox.claim_assertion_jti &&
      Number(claimEvent.claim_generation) === Number(outbox.claim_generation) &&
      Number(claimEvent.lease_until) === Number(outbox.lease_until)
    );
    if (!valid) {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID" };
    }
    const acceptance = this.getRegistryOperationReceipt({
      operationId,
      tenantId,
      environment: input.environment,
      requestDigest: input.requestDigest,
    });
    if (!acceptance.found || !acceptance.valid ||
        acceptance.attemptNumber !== input.attemptNumber ||
        acceptance.outboxState !== "LEASED") {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ACCEPTANCE_INVALID" };
    }
    return {
      found: true,
      valid: true,
      tenantId,
      environment: root.environment,
      operationId,
      operationType: root.operation_type,
      projectId: root.project_id,
      taskId: root.task_id,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      outboxId,
      attemptNumber: input.attemptNumber,
      registryOperationDigest: root.request_digest,
      claimRequestId: outbox.claim_request_id,
      claimPrincipal: outbox.claim_principal,
      claimGeneration: Number(outbox.claim_generation),
      claimAssertionJti: outbox.claim_assertion_jti,
      claimLeaseUntil: Number(outbox.lease_until),
      claimEventId: claimEvent.claim_event_id,
      reservation: reservation ? {
        found: true,
        admissionId: reservation.admission_id,
        registryLinkageDigest: reservation.registry_linkage_digest,
        registryOperationDigest: reservation.registry_operation_digest,
        registryAcceptanceReceiptDigest: reservation.registry_acceptance_receipt_digest,
        claimRequestId: reservation.claim_request_id,
        claimPrincipal: reservation.claim_principal,
        claimGeneration: Number(reservation.claim_generation),
        claimAssertionJti: reservation.claim_assertion_jti,
        claimLeaseUntil: Number(reservation.claim_lease_until),
        reservationAssertionJti: reservation.reservation_assertion_jti,
        reservationKeyId: reservation.reservation_key_id,
        reservationAssertion: reservation.reservation_assertion,
        reservedAt: Number(reservation.reserved_at),
      } : { found: false },
    };
  }


  async getHistoricalRegistryAdmissionReservation(input = {}) {
    if (!this.ping().ok) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Tenant Directory Registry admission reservation storage is not ready.");
    }
    const expectedKeys = ["admissionId", "tenantId"].sort(compareCodeUnits);
    const actualKeys = Object.keys(input ?? {}).sort(compareCodeUnits);
    if (actualKeys.length !== expectedKeys.length ||
        actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Historical Registry admission reservation lookup contains unknown or missing fields.");
    }
    const admissionId = identifier(input.admissionId, "admissionId");
    const tenantId = identifier(input.tenantId, "tenantId");
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Historical Registry admission reservation tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const row = sql.exec(
      "SELECT * FROM tenant_directory_registry_admission_reservations WHERE admission_id=? AND tenant_id=?",
      admissionId, tenantId,
    ).toArray()[0] ?? null;
    if (!row) return { found: false, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_NOT_FOUND" };

    const root = sql.exec(
      "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
      row.operation_id, tenantId,
    ).toArray()[0] ?? null;
    const outbox = sql.exec(
      "SELECT outbox_id, operation_id, attempt_number, tenant_id, environment " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=?",
      row.outbox_id, row.operation_id, tenantId,
    ).toArray()[0] ?? null;
    const attempt = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? AND attempt_number=?",
      row.operation_id, row.attempt_number,
    ).toArray()[0] ?? null;
    const claimEvent = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
      row.outbox_id, row.claim_generation,
    ).toArray()[0] ?? null;
    const acceptanceEvent = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_events WHERE operation_id=? AND aggregate_revision=1",
      row.operation_id,
    ).toArray()[0] ?? null;
    const scopeLock = root ? sql.exec(
      "SELECT operation_id, revision, created_at FROM tenant_directory_registry_operation_scope_lock_events " +
      "WHERE tenant_id=? AND environment=? AND operation_type=? AND scheduler_namespace=? AND operation_id=? AND event_type='ACQUIRED'",
      tenantId, root.environment, root.operation_type, root.scheduler_namespace, row.operation_id,
    ).toArray()[0] ?? null : null;
    const auditEvent = root?.audit_event_id ? sql.exec(
      "SELECT event_id, tenant_id, project_id, actor_id, operation, target_digest, before_version, after_version, details_json, created_at " +
        "FROM tenant_directory_audit_events WHERE event_id=?",
      root.audit_event_id,
    ).toArray()[0] ?? null : null;

    const linkage = {
      admissionId: row.admission_id,
      attemptNumber: Number(row.attempt_number),
      claimAssertionJti: row.claim_assertion_jti,
      claimGeneration: Number(row.claim_generation),
      claimLeaseUntil: Number(row.claim_lease_until),
      claimPrincipal: row.claim_principal,
      claimRequestId: row.claim_request_id,
      environment: row.environment,
      linkageVersion: 1,
      operationId: row.operation_id,
      outboxId: row.outbox_id,
      projectId: row.project_id,
      registryAcceptanceReceiptDigest: row.registry_acceptance_receipt_digest,
      registryOperationDigest: row.registry_operation_digest,
      taskId: row.task_id,
      tenantId: row.tenant_id,
    };
    let linkageDigest;
    try {
      linkageDigest = await sha256Canonical(linkage);
    } catch {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID" };
    }

    const expectedAuditDetails = root && attempt ? {
      operationId: row.operation_id,
      taskId: root.task_id,
      operationType: root.operation_type,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      permitId: attempt.permit_id,
      permitJti: attempt.permit_jti,
      requestDigest: row.registry_operation_digest,
    } : null;
    const valid = Boolean(
      row.tenant_id === tenantId &&
      row.admission_id === admissionId &&
      (row.environment === "staging" || row.environment === "production") &&
      /^op-[a-f0-9]{64}$/.test(row.operation_id ?? "") &&
      typeof row.outbox_id === "string" && IDENTIFIER.test(row.outbox_id) &&
      typeof row.project_id === "string" && IDENTIFIER.test(row.project_id) &&
      typeof row.task_id === "string" && IDENTIFIER.test(row.task_id) &&
      Number.isSafeInteger(Number(row.attempt_number)) && Number(row.attempt_number) >= 1 && Number(row.attempt_number) <= 8 &&
      SHA256.test(row.registry_operation_digest ?? "") &&
      SHA256.test(row.registry_acceptance_receipt_digest ?? "") &&
      SHA256.test(row.registry_linkage_digest ?? "") &&
      row.registry_linkage_digest === linkageDigest &&
      row.claim_principal === "orchestrator-ledger" &&
      typeof row.claim_request_id === "string" && IDENTIFIER.test(row.claim_request_id) &&
      Number.isSafeInteger(Number(row.claim_generation)) && Number(row.claim_generation) >= 1 &&
      typeof row.claim_assertion_jti === "string" && IDENTIFIER.test(row.claim_assertion_jti) &&
      Number.isSafeInteger(Number(row.claim_lease_until)) && Number(row.claim_lease_until) > Number(row.reserved_at) &&
      typeof row.reservation_assertion_jti === "string" && IDENTIFIER.test(row.reservation_assertion_jti) &&
      typeof row.reservation_key_id === "string" && IDENTIFIER.test(row.reservation_key_id) &&
      typeof row.reservation_assertion === "string" && row.reservation_assertion.length > 0 && row.reservation_assertion.length <= 8192 &&
      Number.isSafeInteger(Number(row.reserved_at)) && Number(row.reserved_at) >= 1 &&
      root && root.tenant_id === tenantId && root.environment === row.environment &&
      root.operation_id === row.operation_id && root.project_id === row.project_id &&
      root.task_id === row.task_id && root.request_digest === row.registry_operation_digest &&
      typeof root.acceptance_id === "string" && IDENTIFIER.test(root.acceptance_id) &&
      typeof root.audit_event_id === "string" && IDENTIFIER.test(root.audit_event_id) &&
      attempt && attempt.tenant_id === tenantId && attempt.environment === row.environment &&
      Number(attempt.attempt_number) === Number(row.attempt_number) &&
      attempt.request_digest === row.registry_operation_digest &&
      claimEvent && claimEvent.provenance_status === "VERIFIED_V16" &&
      claimEvent.event_type === "registry.outbox.claimed" &&
      claimEvent.operation_id === row.operation_id && claimEvent.outbox_id === row.outbox_id &&
      Number(claimEvent.attempt_number) === Number(row.attempt_number) &&
      claimEvent.tenant_id === tenantId && claimEvent.environment === row.environment &&
      claimEvent.request_digest === row.registry_operation_digest &&
      claimEvent.claim_request_id === row.claim_request_id &&
      claimEvent.claim_principal === row.claim_principal &&
      claimEvent.claim_assertion_jti === row.claim_assertion_jti &&
      Number(claimEvent.claim_generation) === Number(row.claim_generation) &&
      Number(claimEvent.lease_until) === Number(row.claim_lease_until) &&
      acceptanceEvent && acceptanceEvent.operation_id === row.operation_id &&
      acceptanceEvent.event_id === root.acceptance_id &&
      Number(acceptanceEvent.aggregate_revision) === 1 &&
      acceptanceEvent.tenant_id === tenantId &&
      acceptanceEvent.environment === row.environment &&
      acceptanceEvent.event_type === "registry.operation.accepted" &&
      acceptanceEvent.from_state === null &&
      acceptanceEvent.to_state === "ACCEPTED" &&
      acceptanceEvent.actor_id === "tenant-registry" &&
      acceptanceEvent.request_digest === row.registry_operation_digest &&
      acceptanceEvent.acceptance_id === root.acceptance_id &&
      acceptanceEvent.outbox_id === row.outbox_id &&
      auditEvent && auditEvent.event_id === root.audit_event_id &&
      auditEvent.tenant_id === tenantId &&
      auditEvent.project_id === root.project_id &&
      auditEvent.actor_id === "tenant-registry" &&
      auditEvent.operation === "acceptRegistryOperation" &&
      auditEvent.target_digest === row.registry_operation_digest &&
      auditEvent.before_version === null &&
      Number(auditEvent.after_version) === 1 &&
      auditEvent.details_json === JSON.stringify(expectedAuditDetails) &&
      Number(auditEvent.created_at) === Number(root.created_at) &&
      scopeLock?.operation_id === row.operation_id &&
      outbox && outbox.outbox_id === row.outbox_id &&
      outbox.operation_id === row.operation_id &&
      Number(outbox.attempt_number) === Number(row.attempt_number) &&
      outbox.tenant_id === tenantId &&
      outbox.environment === row.environment
    );
    if (!valid) {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID" };
    }

    let publicKeys;
    let keyStatus;
    let verifiedHistoricalAssertion;
    try {
      publicKeys = JSON.parse(this.env?.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS ?? "");
      keyStatus = JSON.parse(this.env?.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS ?? "");
      const hasSnapshot = row.reservation_key_snapshot !== null;
      const hasSnapshotDigest = row.reservation_key_snapshot_digest !== null;
      if (hasSnapshot !== hasSnapshotDigest) {
        throw new TypeError("Reservation key snapshot pair is incomplete.");
      }
      if (hasSnapshot) {
        const snapshot = JSON.parse(row.reservation_key_snapshot);
        if (!registryAdmissionReservationSnapshotValid(snapshot, row.reservation_key_snapshot, {
          tenantId,
          admissionId,
          keyId: row.reservation_key_id,
          reservedAt: row.reserved_at,
        }) || await sha256Canonical(snapshot) !== row.reservation_key_snapshot_digest) {
          throw new TypeError("Reservation key snapshot integrity check failed.");
        }
        const currentStatus = keyStatus;
        const currentKeyStatus = currentStatus?.[row.reservation_key_id];
        const currentKeyStatusValid = currentKeyStatus === undefined ||
          (currentKeyStatus && typeof currentKeyStatus === "object" && !Array.isArray(currentKeyStatus) &&
            (currentKeyStatus.status === "active" ||
              (currentKeyStatus.status === "verify_only" &&
                Object.keys(currentKeyStatus).length === 2 &&
                Number.isSafeInteger(currentKeyStatus.verifyOnlyUntil) &&
                currentKeyStatus.verifyOnlyUntil > 0 &&
                Number(row.reserved_at) <= currentKeyStatus.verifyOnlyUntil)));
        if (!currentStatus || typeof currentStatus !== "object" || Array.isArray(currentStatus) ||
            !currentKeyStatusValid || currentKeyStatus?.status === "revoked") {
          throw new TypeError("Reservation signing key is currently revoked or key status is malformed.");
        }
        publicKeys = { [snapshot.keyId]: snapshot.publicJwk };
        keyStatus = { [snapshot.keyId]: { status: "active" } };
      }
      // Historical evidence may use a retained verify-only key, but only when
      // both the signed iat and persisted reservedAt precede verifyOnlyUntil.
      verifiedHistoricalAssertion = await verifyHistoricalRegistryAdmissionReservationAssertion(
        row.reservation_assertion,
        publicKeys,
        keyStatus,
        {
          admissionId: row.admission_id,
          tenantId,
          projectId: row.project_id,
          taskId: row.task_id,
          environment: row.environment,
          operationId: row.operation_id,
          outboxId: row.outbox_id,
          attemptNumber: Number(row.attempt_number),
          registryOperationDigest: row.registry_operation_digest,
          registryAcceptanceReceiptDigest: row.registry_acceptance_receipt_digest,
          registryLinkageDigest: linkageDigest,
          claimRequestId: row.claim_request_id,
          claimPrincipal: row.claim_principal,
          claimGeneration: Number(row.claim_generation),
          claimAssertionJti: row.claim_assertion_jti,
          claimLeaseUntil: Number(row.claim_lease_until),
        },
        Number(row.reserved_at),
      );
    } catch {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID" };
    }
    if (verifiedHistoricalAssertion.jti !== row.reservation_assertion_jti ||
        verifiedHistoricalAssertion.keyId !== row.reservation_key_id) {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID" };
    }

    let reservationDigest;
    try {
      const assertionBytes = new TextEncoder().encode(row.reservation_assertion);
      const digestBytes = await crypto.subtle.digest("SHA-256", assertionBytes);
      reservationDigest = Array.from(new Uint8Array(digestBytes), byte =>
        byte.toString(16).padStart(2, "0")).join("");
    } catch {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID" };
    }
    if (!SHA256.test(reservationDigest)) {
      return { found: true, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID" };
    }
    return {
      found: true,
      valid: true,
      ...linkage,
      registryLinkageDigest: linkageDigest,
      reservationAssertionJti: row.reservation_assertion_jti,
      reservationKeyId: row.reservation_key_id,
      reservationDigest,
      reservationAssertion: row.reservation_assertion,
      reservedAt: Number(row.reserved_at),
    };
  }

  async reserveRegistryAdmission(input = {}) {
    if (!this.ping().ok) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Tenant Directory Registry admission reservation storage is not ready.");
    }
    const expectedKeys = ["admissionId", "assertion", "attemptNumber", "operationId", "outboxId", "tenantId"]
      .sort(compareCodeUnits);
    const actualKeys = Object.keys(input ?? {}).sort(compareCodeUnits);
    if (actualKeys.length !== expectedKeys.length ||
        actualKeys.some((key, index) => key !== expectedKeys[index])) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry admission reservation contains unknown or missing fields.");
    }
    const tenantId = identifier(input.tenantId, "tenantId");
    const operationId = identifier(input.operationId, "operationId");
    const outboxId = identifier(input.outboxId, "outboxId");
    const admissionId = identifier(input.admissionId, "admissionId");
    if (!Number.isSafeInteger(input.attemptNumber) || input.attemptNumber < 1 || input.attemptNumber > 8 ||
        typeof input.assertion !== "string" || input.assertion.length < 1 || input.assertion.length > 8192) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry admission reservation scope is invalid.");
    }
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Registry admission reservation tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const root = sql.exec(
      "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
      operationId, tenantId,
    ).toArray()[0] ?? null;
    const outbox = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=?",
      outboxId, operationId, tenantId,
    ).toArray()[0] ?? null;
    const attempt = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? AND attempt_number=?",
      operationId, input.attemptNumber,
    ).toArray()[0] ?? null;
    if (!root || !outbox || !attempt ||
        Number(outbox.attempt_number) !== input.attemptNumber ||
        root.environment !== outbox.environment || attempt.environment !== root.environment ||
        attempt.tenant_id !== tenantId || attempt.request_digest !== root.request_digest ||
        outbox.delivery_state !== "LEASED" ||
        outbox.claim_principal !== "orchestrator-ledger" ||
        !outbox.claim_request_id || !outbox.claim_assertion_jti ||
        !Number.isSafeInteger(Number(outbox.claim_generation)) || Number(outbox.claim_generation) < 1 ||
        !Number.isSafeInteger(Number(outbox.lease_until)) || Number(outbox.lease_until) <= Date.now()) {
      throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH", "Registry admission reservation does not match a live, verified Registry claim.");
    }
    const claimEvent = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
      outboxId, outbox.claim_generation,
    ).toArray()[0] ?? null;
    if (!claimEvent || claimEvent.provenance_status !== "VERIFIED_V16" ||
        claimEvent.event_type !== "registry.outbox.claimed" ||
        claimEvent.claim_request_id !== outbox.claim_request_id ||
        claimEvent.claim_principal !== outbox.claim_principal ||
        claimEvent.claim_assertion_jti !== outbox.claim_assertion_jti ||
        Number(claimEvent.lease_until) !== Number(outbox.lease_until) ||
        claimEvent.request_digest !== root.request_digest) {
      throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH", "Registry admission reservation claim provenance is incomplete or stale.");
    }

    let publicKeys;
    let keyStatus;
    try {
      publicKeys = JSON.parse(this.env?.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS ?? "");
      keyStatus = JSON.parse(this.env?.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS ?? "");
    } catch {
      throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_UNAVAILABLE", "Registry admission reservation verification keys or status are unavailable.");
    }
    const nowMs = timestamp(Date.now());
    let verified;
    try {
      verified = await verifyRegistryAdmissionReservationAssertion(
        input.assertion,
        publicKeys,
        keyStatus,
        {
          admissionId,
          tenantId,
          projectId: root.project_id,
          taskId: root.task_id,
          environment: root.environment,
          operationId,
          outboxId,
          attemptNumber: input.attemptNumber,
          registryOperationDigest: root.request_digest,
          claimRequestId: outbox.claim_request_id,
          claimPrincipal: outbox.claim_principal,
          claimGeneration: Number(outbox.claim_generation),
          claimAssertionJti: outbox.claim_assertion_jti,
          claimLeaseUntil: Number(outbox.lease_until),
        },
        nowMs,
      );
    } catch (error) {
      if (error?.code === "REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH") {
        throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH", "Registry admission reservation assertion does not match the pinned Registry claim.");
      }
      throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED", "Registry admission reservation assertion is invalid or its signing key is not active.");
    }

    const reservationPublicJwk = publicKeys?.[verified.keyId];
    if (keyStatus?.[verified.keyId]?.status !== "active" ||
        !registryAdmissionReservationPublicJwkValid(reservationPublicJwk)) {
      throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED", "A reservation-time active public-only Ed25519 signing key is required.");
    }
    const reservationKeySnapshot = {
      v: 1,
      tenantId,
      admissionId,
      keyId: verified.keyId,
      statusAtReservation: "active",
      reservedAt: nowMs,
      publicJwk: JSON.parse(JSON.stringify(reservationPublicJwk)),
    };
    const reservationKeySnapshotJson = canonicalJson(reservationKeySnapshot);
    const reservationKeySnapshotDigest = await sha256Canonical(reservationKeySnapshot);

    let result;
    this.ctx.storage.transactionSync(() => {
      const currentRoot = sql.exec(
        "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
        operationId, tenantId,
      ).toArray()[0] ?? null;
      const currentOutbox = sql.exec(
        "SELECT * FROM tenant_directory_registry_operation_outbox WHERE outbox_id=? AND operation_id=? AND tenant_id=?",
        outboxId, operationId, tenantId,
      ).toArray()[0] ?? null;
      const currentEvent = sql.exec(
        "SELECT * FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=?",
        outboxId, verified.claimGeneration,
      ).toArray()[0] ?? null;
      if (!currentRoot || !currentOutbox || !currentEvent ||
          currentRoot.request_digest !== root.request_digest ||
          currentRoot.project_id !== root.project_id || currentRoot.task_id !== root.task_id ||
          currentOutbox.delivery_state !== "LEASED" ||
          currentOutbox.claim_request_id !== verified.claimRequestId ||
          currentOutbox.claim_assertion_jti !== verified.claimAssertionJti ||
          Number(currentOutbox.claim_generation) !== verified.claimGeneration ||
          Number(currentOutbox.lease_until) !== verified.claimLeaseUntil ||
          currentEvent.provenance_status !== "VERIFIED_V16") {
        throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH", "Registry claim changed before reservation commit.");
      }

      const existing = sql.exec(
        "SELECT * FROM tenant_directory_registry_admission_reservations WHERE admission_id=? OR outbox_id=?",
        admissionId, outboxId,
      ).toArray()[0] ?? null;
      if (existing) {
        const exactReplay =
          existing.admission_id === verified.admissionId &&
          existing.tenant_id === verified.tenantId &&
          existing.project_id === verified.projectId &&
          existing.task_id === verified.taskId &&
          existing.environment === verified.environment &&
          existing.operation_id === verified.operationId &&
          existing.outbox_id === verified.outboxId &&
          Number(existing.attempt_number) === verified.attemptNumber &&
          existing.registry_operation_digest === verified.registryOperationDigest &&
          existing.registry_acceptance_receipt_digest === verified.registryAcceptanceReceiptDigest &&
          existing.registry_linkage_digest === verified.registryLinkageDigest &&
          existing.claim_request_id === verified.claimRequestId &&
          existing.claim_principal === verified.claimPrincipal &&
          Number(existing.claim_generation) === verified.claimGeneration &&
          existing.claim_assertion_jti === verified.claimAssertionJti &&
          Number(existing.claim_lease_until) === verified.claimLeaseUntil;
        if (!exactReplay) {
          throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_CONFLICT", "Registry admission ID or claim is already reserved for different linkage.");
        }
        result = {
          reserved: true, replay: true, admissionId: existing.admission_id,
          operationId: existing.operation_id, outboxId: existing.outbox_id,
          attemptNumber: Number(existing.attempt_number),
          registryOperationDigest: existing.registry_operation_digest,
          registryAcceptanceReceiptDigest: existing.registry_acceptance_receipt_digest,
          registryLinkageDigest: existing.registry_linkage_digest,
          claimRequestId: existing.claim_request_id,
          claimGeneration: Number(existing.claim_generation),
          claimAssertionJti: existing.claim_assertion_jti,
          claimLeaseUntil: Number(existing.claim_lease_until),
          reservationAssertionJti: existing.reservation_assertion_jti,
          reservationKeyId: existing.reservation_key_id,
          reservationAssertion: existing.reservation_assertion,
          reservedAt: Number(existing.reserved_at),
        };
        return;
      }

      try {
        sql.exec(
          "INSERT INTO tenant_directory_registry_admission_reservations(" +
          "admission_id, tenant_id, project_id, task_id, environment, operation_id, outbox_id, attempt_number, " +
          "registry_operation_digest, registry_acceptance_receipt_digest, registry_linkage_digest, " +
          "claim_request_id, claim_principal, claim_generation, claim_assertion_jti, claim_lease_until, " +
          "reservation_assertion_jti, reservation_key_id, reservation_assertion, reserved_at, " +
          "reservation_key_snapshot, reservation_key_snapshot_digest) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verified.admissionId, verified.tenantId, verified.projectId, verified.taskId, verified.environment,
          verified.operationId, verified.outboxId, verified.attemptNumber,
          verified.registryOperationDigest, verified.registryAcceptanceReceiptDigest, verified.registryLinkageDigest,
          verified.claimRequestId, verified.claimPrincipal, verified.claimGeneration, verified.claimAssertionJti,
          verified.claimLeaseUntil, verified.jti, verified.keyId, input.assertion, nowMs,
          reservationKeySnapshotJson, reservationKeySnapshotDigest,
        );
      } catch (error) {
        const message = String(error?.message ?? error);
        if (message.includes("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH")) {
          throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH", "Registry admission reservation does not match a live, verified Registry claim.");
        }
        if (message.includes("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_CONFLICT") ||
            message.includes("UNIQUE constraint failed")) {
          throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_CONFLICT", "Registry admission reservation conflicts with an existing durable reservation.");
        }
        throw error;
      }
      const stored = sql.exec(
        "SELECT * FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        verified.admissionId,
      ).toArray()[0] ?? null;
      if (!stored || stored.registry_linkage_digest !== verified.registryLinkageDigest ||
          stored.reservation_assertion_jti !== verified.jti ||
          stored.claim_generation !== verified.claimGeneration ||
          stored.reservation_key_snapshot !== reservationKeySnapshotJson ||
          stored.reservation_key_snapshot_digest !== reservationKeySnapshotDigest) {
        throw fail("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_VERIFY_FAILED", "Registry admission reservation persistence verification failed.");
      }
      result = {
        reserved: true, replay: false, admissionId: stored.admission_id,
        operationId: stored.operation_id, outboxId: stored.outbox_id,
        attemptNumber: Number(stored.attempt_number),
        registryOperationDigest: stored.registry_operation_digest,
        registryAcceptanceReceiptDigest: stored.registry_acceptance_receipt_digest,
        registryLinkageDigest: stored.registry_linkage_digest,
        claimRequestId: stored.claim_request_id,
        claimGeneration: Number(stored.claim_generation),
        claimAssertionJti: stored.claim_assertion_jti,
        claimLeaseUntil: Number(stored.claim_lease_until),
        reservationAssertionJti: stored.reservation_assertion_jti,
        reservationKeyId: stored.reservation_key_id,
        reservationAssertion: stored.reservation_assertion,
        reservedAt: Number(stored.reserved_at),
      };
    });
    return result;
  }

  getRegistryOperationReceipt({ operationId, tenantId, environment, requestDigest } = {}) {
    identifier(operationId, "operationId");
    identifier(tenantId, "tenantId");
    if (!(environment === "staging" || environment === "production") || !SHA256.test(requestDigest ?? "")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry operation receipt scope is invalid.");
    }
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Registry operation receipt tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const root = sql.exec(
      "SELECT * FROM tenant_directory_registry_operations WHERE operation_id=? AND tenant_id=?",
      operationId, tenantId,
    ).toArray()[0] ?? null;
    if (!root) return { found: false, valid: false, terminal: false, reason: "DIRECTORY_OPERATION_NOT_FOUND" };

    const attempt = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_attempts WHERE operation_id=? ORDER BY attempt_number DESC LIMIT 1",
      operationId,
    ).toArray()[0] ?? null;
    const outbox = attempt ? sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_outbox WHERE operation_id=? AND attempt_number=?",
      operationId, attempt.attempt_number,
    ).toArray()[0] ?? null : null;
    const event = sql.exec(
      "SELECT * FROM tenant_directory_registry_operation_events WHERE operation_id=? ORDER BY aggregate_revision DESC LIMIT 1",
      operationId,
    ).toArray()[0] ?? null;
    const scopeLock = sql.exec(
      "SELECT operation_id, revision, created_at FROM tenant_directory_registry_operation_scope_lock_events " +
      "WHERE tenant_id=? AND environment=? AND operation_type=? AND scheduler_namespace=? AND operation_id=? AND event_type='ACQUIRED'",
      tenantId, root.environment, root.operation_type, root.scheduler_namespace, operationId,
    ).toArray()[0] ?? null;
    const auditEvent = sql.exec(
      "SELECT event_id, tenant_id, project_id, actor_id, operation, target_digest, before_version, after_version, details_json, created_at FROM tenant_directory_audit_events WHERE event_id=?",
      root.audit_event_id,
    ).toArray()[0] ?? null;

    const expectedAuditDetails = attempt ? {
      operationId,
      taskId: root.task_id,
      operationType: root.operation_type,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      permitId: attempt.permit_id,
      permitJti: attempt.permit_jti,
      requestDigest,
    } : null;
    const valid = Boolean(
      root.tenant_id === tenantId &&
      root.environment === environment &&
      root.request_digest === requestDigest &&
      root.acceptance_id &&
      root.audit_event_id &&
      attempt &&
      attempt.tenant_id === tenantId &&
      attempt.environment === environment &&
      attempt.request_digest === requestDigest &&
      Number.isSafeInteger(Number(attempt.attempt_number)) &&
      outbox &&
      outbox.tenant_id === tenantId &&
      outbox.environment === environment &&
      outbox.operation_id === operationId &&
      Number(outbox.attempt_number) === Number(attempt.attempt_number) &&
      ["READY", "LEASED", "ACKNOWLEDGED", "UNKNOWN", "OPERATOR_HOLD"].includes(outbox.delivery_state) &&
      event &&
      event.operation_id === operationId &&
      event.event_id === root.acceptance_id &&
      Number(event.aggregate_revision) === 1 &&
      event.tenant_id === tenantId &&
      event.environment === environment &&
      event.event_type === "registry.operation.accepted" &&
      event.to_state === "ACCEPTED" &&
      event.request_digest === requestDigest &&
      event.acceptance_id === root.acceptance_id &&
      event.outbox_id === outbox.outbox_id &&
      auditEvent &&
      auditEvent.event_id === root.audit_event_id &&
      auditEvent.tenant_id === tenantId &&
      auditEvent.project_id === root.project_id &&
      auditEvent.actor_id === "tenant-registry" &&
      auditEvent.operation === "acceptRegistryOperation" &&
      auditEvent.target_digest === requestDigest &&
      Number(auditEvent.after_version) === 1 &&
      auditEvent.details_json === JSON.stringify(expectedAuditDetails) &&
      Number(auditEvent.created_at) === Number(root.created_at) &&
      scopeLock?.operation_id === operationId
    );

    return {
      found: true,
      valid,
      terminal: false,
      environment,
      tenantId,
      projectId: root.project_id,
      taskId: root.task_id,
      operationId,
      acceptanceId: root.acceptance_id,
      operationType: root.operation_type,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      requestDigest,
      operationState: event?.to_state ?? "UNKNOWN",
      outboxState: outbox?.delivery_state ?? "UNKNOWN",
      outboxId: outbox?.outbox_id ?? null,
      attemptNumber: Number(attempt?.attempt_number ?? 0),
      eventId: event?.event_id ?? null,
      eventRevision: Number(event?.aggregate_revision ?? 0),
      sourceLedgerReceiptDigest: null,
    };
  }

  discoverActiveRegistryOperation(input = {}) {
    return this.#discoverActiveRegistryOperationByScope(input, true);
  }

  discoverUniqueActiveRegistryOperation(input = {}) {
    return this.#discoverActiveRegistryOperationByScope(input, false);
  }

  #discoverActiveRegistryOperationByScope({
    tenantId, projectId, taskId, environment, operationType, schedulerNamespace,
  } = {}, requireSchedulerNamespace) {
    identifier(tenantId, "tenantId");
    identifier(projectId, "projectId");
    identifier(taskId, "taskId");
    identifier(operationType, "operationType");
    if (requireSchedulerNamespace) identifier(schedulerNamespace, "schedulerNamespace");
    else if (schedulerNamespace !== undefined) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Task-scoped Registry discovery does not accept a scheduler namespace.");
    }
    if (!(environment === "staging" || environment === "production")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Registry discovery environment is invalid.");
    }
    if (this.ctx.id?.name !== tenantId) {
      throw fail("TENANT_DIRECTORY_NAMESPACE_MISMATCH", "Registry discovery tenant does not match this named TenantDirectory Durable Object.");
    }

    const sql = this.ctx.storage.sql;
    const namespacePredicate = requireSchedulerNamespace ? "AND root.scheduler_namespace=? " : "";
    const queryParameters = [tenantId, environment, projectId, taskId, operationType];
    if (requireSchedulerNamespace) queryParameters.push(schedulerNamespace);
    const matches = sql.exec(
      "SELECT root.operation_id, root.request_digest FROM tenant_directory_registry_operations AS root " +
      "INNER JOIN tenant_directory_registry_active_operation_scope_locks AS scope " +
      "ON scope.operation_id=root.operation_id AND scope.tenant_id=root.tenant_id " +
      "AND scope.environment=root.environment AND scope.operation_type=root.operation_type " +
      "AND scope.scheduler_namespace=root.scheduler_namespace " +
      "WHERE root.tenant_id=? AND root.environment=? AND root.project_id=? AND root.task_id=? " +
      "AND root.operation_type=? " + namespacePredicate +
      "ORDER BY root.created_at DESC LIMIT 2",
      ...queryParameters,
    ).toArray();

    if (matches.length === 0) {
      return { found: false, valid: false, reason: "DIRECTORY_ACTIVE_OPERATION_NOT_FOUND" };
    }
    if (matches.length !== 1) {
      return { found: false, valid: false, ambiguous: true, reason: "DIRECTORY_ACTIVE_OPERATION_AMBIGUOUS" };
    }

    const match = matches[0];
    const receipt = this.getRegistryOperationReceipt({
      operationId: match.operation_id,
      tenantId,
      environment,
      requestDigest: match.request_digest,
    });
    if (receipt.found !== true || receipt.valid !== true ||
        receipt.projectId !== projectId || receipt.taskId !== taskId ||
        receipt.operationType !== operationType ||
        (requireSchedulerNamespace && receipt.schedulerNamespace !== schedulerNamespace) ||
        receipt.operationId !== match.operation_id ||
        receipt.requestDigest !== match.request_digest ||
        !receipt.schedulerNamespace || !receipt.outboxId ||
        !Number.isSafeInteger(receipt.attemptNumber) || receipt.attemptNumber < 1 ||
        receipt.terminal === true || !["READY", "LEASED"].includes(receipt.outboxState)) {
      return {
        found: true,
        valid: false,
        operatorHold: true,
        reason: "DIRECTORY_ACTIVE_OPERATION_RECEIPT_INVALID",
      };
    }
    return {
      found: true,
      valid: true,
      tenantId,
      projectId,
      taskId,
      environment,
      operationType,
      schedulerNamespace: receipt.schedulerNamespace,
      operationId: receipt.operationId,
      requestDigest: receipt.requestDigest,
      outboxId: receipt.outboxId,
      attemptNumber: receipt.attemptNumber,
      eventId: receipt.eventId,
      eventRevision: receipt.eventRevision,
      acceptanceId: receipt.acceptanceId,
      ...(requireSchedulerNamespace ? {} : { outboxState: receipt.outboxState }),
    };
  }

  ping() {
    const sql = this.ctx.storage.sql;
    const row = sql.exec("SELECT MAX(version) AS version FROM tenant_directory_schema_migrations").one();
    const reservationTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_start_reservations'"
    ).toArray()[0];
    const signingKeyTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_signing_keys'"
    ).toArray()[0];
    const rotationTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'"
    ).toArray()[0];
    const verifyGraceColumn = sql.exec(
      "PRAGMA table_info(tenant_directory_execution_signing_keys)",
    ).toArray().some(column => column.name === "verify_only_until");
    const rewrapTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rewrap_operations'"
    ).toArray()[0];
    const emergencyTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'"
    ).toArray()[0];
    const membershipRevocationIntegrity = hasCompleteMembershipRevocationIntegrity(sql);
    const finalizationTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_membership_revocation_finalizations'"
    ).toArray()[0];
    const finalizationGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_membership_revocation_finalizations_no_update'," +
      "'tenant_directory_membership_revocation_finalizations_no_delete'," +
      "'tenant_directory_membership_revocation_finalizations_no_replace'," +
      "'tenant_directory_membership_revocation_finalizations_insert_guard')",
    ).toArray();
    const leaseRenewalReservationTable = sql.exec(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_lease_renewal_reservations'"
    ).toArray()[0];
    const leaseRenewalReservationGuards = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'tenant_directory_lease_renewal_reservations_no_update', " +
      "'tenant_directory_lease_renewal_reservations_no_delete', " +
      "'tenant_directory_lease_renewal_reservations_no_replace', " +
      "'tenant_directory_lease_renewal_reservations_insert_guard')",
    ).toArray();
    const membershipRevocationFinalizationIntegrity = Boolean(finalizationTable) &&
      finalizationGuards.length === 4;
    const leaseRenewalReservationIntegrity = Boolean(leaseRenewalReservationTable) &&
      leaseRenewalReservationGuards.length === 4;
    const registryOperationTables = TENANT_DIRECTORY_REGISTRY_TABLES;
    const registryOperationTriggers = TENANT_DIRECTORY_REGISTRY_TRIGGERS;
    const reservationSnapshotIntegrity = registryAdmissionReservationSnapshotIntegrityValid(sql);
    const registryScopeLockLifecycleIntegrity = registryScopeLockLifecycleIntegrityValid(sql);
    const registryOperationStorageIntegrity =
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_outbox)").toArray().some(column => column.name === "claim_request_id") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_outbox)").toArray().some(column => column.name === "claim_principal") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_outbox)").toArray().some(column => column.name === "claim_request_digest") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_outbox)").toArray().some(column => column.name === "claim_assertion_jti") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_claim_events)").toArray().some(column => column.name === "request_digest") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_claim_events)").toArray().some(column => column.name === "claim_assertion_jti") &&
      sql.exec("PRAGMA table_info(tenant_directory_registry_operation_claim_events)").toArray().some(column => column.name === "provenance_status") &&
      Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events e WHERE " +
        registryClaimEventProvenanceInvalidSql("e")).one().count) === 0 &&
      registryAdmissionReservationTriggersValid(sql) && reservationSnapshotIntegrity && registryScopeLockLifecycleIntegrity &&
      registryOperationTables.every(name =>
        sql.exec("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length === 1) &&
      registryOperationTriggers.every(name =>
        sql.exec("SELECT 1 AS present FROM sqlite_master WHERE type='trigger' AND name=?", name).toArray().length === 1);
    return {
      ok: Number(row.version) === 20 && Boolean(reservationTable) && Boolean(signingKeyTable) &&
        Boolean(rotationTable) && verifyGraceColumn && Boolean(rewrapTable) &&
        Boolean(emergencyTable) && membershipRevocationIntegrity &&
        membershipRevocationFinalizationIntegrity && leaseRenewalReservationIntegrity &&
        registryOperationStorageIntegrity,
      schemaVersion: Number(row.version ?? 0),
      membershipRevocationIntegrity,
      membershipRevocationFinalizationIntegrity,
      leaseRenewalReservationIntegrity,
      registryScopeLockLifecycleIntegrity,
    };
  }
  async #verifyAdmin(assertion, operation, tenantId, projectId, target, now) {
    try {
      return await verifyTenantDirectoryAdminAssertion(
        this.env?.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS,
        assertion,
        { subject: "tenant-directory-provisioner", operation, tenantId, projectId, target, nowMs: now },
        this.env?.TENANT_DIRECTORY_ADMIN_ASSERTION_KEY_POLICY
      );
    } catch {
      throw fail("TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED", "A valid tenant-scoped provisioning assertion is required.");
    }
  }

  #appendAuditEvent(sql, verified, operation, tenantId, projectId, target, beforeVersion, afterVersion, now, details = target) {
    const eventId = "td-audit-" + crypto.randomUUID();
    sql.exec(
      "INSERT INTO tenant_directory_audit_events(event_id, tenant_id, project_id, actor_id, operation, target_digest, before_version, after_version, details_json, created_at) " +
      "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      eventId, tenantId, projectId, verified.subject, operation, verified.targetDigest,
      beforeVersion, afterVersion, JSON.stringify(details), now
    );
    return eventId;
  }

  #advancePolicyScopeEpoch(sql, scope, now, { allowInitial = false } = {}) {
    const current = sql.exec(
      "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
      scope.tenantId, scope.projectId, scope.principalId, scope.action
    ).toArray()[0];
    const hasPolicyHistory = sql.exec(
      "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
      scope.tenantId, scope.projectId, scope.principalId, scope.action
    ).toArray()[0];

    if (!current && hasPolicyHistory && !allowInitial) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "A persisted policy scope is missing its monotonic epoch."
      );
    }
    const currentEpoch = current ? Number(current.epoch) : 0;
    if (current && (!Number.isSafeInteger(currentEpoch) || currentEpoch < 1)) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted policy scope epoch is invalid.");
    }
    const nextEpoch = current ? currentEpoch + 1 : 1;
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 1) {
      throw fail("TENANT_DIRECTORY_EPOCH_EXHAUSTED", "The policy scope epoch cannot be advanced safely.");
    }
    if (current) {
      sql.exec(
        "UPDATE tenant_policy_scope_epochs SET epoch=?, updated_at=? WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        nextEpoch, now, scope.tenantId, scope.projectId, scope.principalId, scope.action
      );
    } else {
      sql.exec(
        "INSERT INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
        scope.tenantId, scope.projectId, scope.principalId, scope.action, nextEpoch, now
      );
    }
    return nextEpoch;
  }

  #disableMembershipPolicies(sql, tenantId, principalId, now) {
    const affected = sql.exec(
      "SELECT DISTINCT project_id, action FROM tenant_project_policy_rules " +
      "WHERE tenant_id=? AND principal_id=? AND status='active' ORDER BY project_id, action",
      tenantId, principalId
    ).toArray();
    const activeVersions = sql.exec(
      "SELECT version FROM tenant_project_policy_rules WHERE tenant_id=? AND principal_id=? AND status='active'",
      tenantId, principalId
    ).toArray();
    for (const row of activeVersions) nextVersion(row.version, "Policy rule");
    sql.exec(
      "UPDATE tenant_project_policy_rules SET status='disabled', version=version+1, updated_at=? " +
      "WHERE tenant_id=? AND principal_id=? AND status='active'",
      now, tenantId, principalId
    );
    return affected.map(row => {
      const scope = {
        tenantId,
        projectId: row.project_id,
        principalId,
        action: row.action,
      };
      return {
        projectId: scope.projectId,
        action: scope.action,
        epoch: this.#advancePolicyScopeEpoch(sql, scope, now),
      };
    });
  }

  getActiveMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const row = this.ctx.storage.sql.exec(
      "SELECT tenant_id, principal_id, membership_id, role, status, version FROM tenant_memberships " +
      "WHERE tenant_id = ? AND principal_id = ? AND status = 'active'",
      tenantId, principalId
    ).toArray()[0];
    return membershipRecord(row);
  }

  async issueMembershipAssertion(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const projectId = identifier(input?.projectId, "projectId");
    const principalId = identifier(input?.principalId, "principalId");
    const membershipId = identifier(input?.membershipId, "membershipId");
    const membershipVersion = input?.membershipVersion;
    if (!Number.isSafeInteger(membershipVersion) || membershipVersion < 1) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "membershipVersion must be a positive safe integer.");
    }
    const trustedNowMs = Date.now();
    try {
      await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        input?.assertion,
        {
          subject: "orchestrator-ledger",
          role: "agent",
          operation: "issueMembershipAssertion",
          tenantId,
          projectId,
          taskId: null,
          nowMs: trustedNowMs,
        },
      );
    } catch {
      throw fail("AUTHENTICATED_LEDGER_REQUIRED", "A valid tenant-scoped Ledger assertion is required.");
    }

    // The signing key is deliberately separate from Reviewer assertion keys
    // and is never generated, rotated, or provisioned by this method.
    const keyId = this.env?.TENANT_MEMBERSHIP_SIGNING_KEY_ID;
    const privateKeyText = this.env?.TENANT_MEMBERSHIP_SIGNING_PRIVATE_KEY_PKCS8_B64URL;
    if (typeof keyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(keyId) ||
        typeof privateKeyText !== "string" || privateKeyText.length < 40 ||
        privateKeyText.length > 512) {
      throw fail("TENANT_MEMBERSHIP_SIGNER_UNAVAILABLE", "Tenant membership signing authority is not configured.");
    }

    const current = this.ctx.storage.sql.exec(
      "SELECT membership_id, status, version FROM tenant_memberships " +
        "WHERE tenant_id=? AND principal_id=?",
      tenantId, principalId,
    ).toArray()[0];
    if (!current || current.status !== "active" ||
        current.membership_id !== membershipId || current.version !== membershipVersion) {
      throw fail("TENANT_MEMBERSHIP_ASSERTION_STALE", "Membership is not active at the requested version.");
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const claims = {
      aud: "orchestrator-ledger",
      authorizationEpoch: 0,
      exp: nowSeconds + 45,
      iat: nowSeconds,
      iss: "tenant-directory-membership",
      jti: "tdm-" + crypto.randomUUID(),
      membershipId,
      membershipVersion,
      principalId,
      status: "ACTIVE",
      tenantId,
      v: 1,
    };
    let privateKey;
    try {
      privateKey = await crypto.subtle.importKey(
        "pkcs8", decodeBase64Url(privateKeyText), { name: "Ed25519" }, false, ["sign"],
      );
      const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
      const signingInput = "m1." + keyId + "." + payload;
      const signature = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, privateKey, new TextEncoder().encode(signingInput),
      ));
      // Re-read after signing. If membership changed while signing, discard the
      // assertion instead of returning a stale authorization snapshot.
      const latest = this.ctx.storage.sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships " +
          "WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId,
      ).toArray()[0];
      if (!latest || latest.status !== "active" ||
          latest.membership_id !== membershipId || latest.version !== membershipVersion) {
        throw fail("TENANT_MEMBERSHIP_ASSERTION_STALE", "Membership changed while the assertion was being signed.");
      }
      return signingInput + "." + encodeBase64Url(signature);
    } catch (error) {
      if (error?.code === "TENANT_MEMBERSHIP_ASSERTION_STALE") throw error;
      throw fail("TENANT_MEMBERSHIP_SIGNER_UNAVAILABLE", "Tenant membership assertion signing failed.");
    }
  }

  async upsertMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const membershipId = identifier(input?.membershipId, "membershipId");
    const role = requiredString(input?.role, "role", 80);
    const status = input?.status;
    if (!MEMBERSHIP_STATUSES.has(status)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Membership status must be active or suspended.");
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, membershipId, role, status, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "upsertMembership", tenantId, null, target, now);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT membership_id, version, status, created_at FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
        tenantId, principalId
      ).toArray()[0];
      const pendingRevocation = sql.exec(
        "SELECT transition_id FROM tenant_directory_membership_revocation_intents WHERE tenant_id=? AND membership_id=?",
        tenantId, membershipId,
      ).toArray()[0];
      if (current?.status === "revoked") {
        const finalizedRevocation = pendingRevocation && sql.exec(
          "SELECT transition_id FROM tenant_directory_membership_revocation_finalizations " +
            "WHERE transition_id=? AND tenant_id=? AND membership_id=? AND principal_id=?",
          pendingRevocation.transition_id, tenantId, membershipId, principalId,
        ).toArray()[0];
        if (finalizedRevocation) {
          throw fail("TENANT_DIRECTORY_MEMBERSHIP_REVOKED", "A finalized revoked membership is terminal and cannot be reactivated.");
        }
        throw fail("TENANT_DIRECTORY_REVOCATION_RECONCILIATION_REQUIRED", "Legacy revoked membership requires Ledger reconciliation before reactivation.");
      }
      if (pendingRevocation) {
        throw fail("TENANT_DIRECTORY_REVOCATION_PENDING", "Membership cannot be changed while its Ledger revocation fence is pending.");
      }
      if (current) {
        const epochRow = sql.exec(
          "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=? AND principal_id=?",
          tenantId, membershipId, principalId,
        ).toArray()[0];
        if (!epochRow) throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Membership authorization epoch is missing.");
      }
      if (!current && expectedVersion !== 0) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership does not exist at the expected version.");
      if (current && current.version !== expectedVersion) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership version changed.");
      if (current && current.membership_id !== membershipId) throw fail("TENANT_DIRECTORY_MEMBERSHIP_ID_IMMUTABLE", "Membership ID cannot be rebound.");
      const owner = sql.exec(
        "SELECT principal_id FROM tenant_memberships WHERE tenant_id=? AND membership_id=? AND principal_id<>?",
        tenantId, membershipId, principalId
      ).toArray()[0];
      if (owner) throw fail("TENANT_DIRECTORY_MEMBERSHIP_ID_CONFLICT", "Membership ID is already assigned.");
      const nextMembershipVersion = current ? nextVersion(current.version, "Membership") : 1;
      sql.exec(
        "INSERT INTO tenant_memberships(tenant_id, principal_id, membership_id, role, status, version, created_at, updated_at, revoked_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(tenant_id, principal_id) DO UPDATE SET " +
        "role=excluded.role, status=excluded.status, version=excluded.version, updated_at=excluded.updated_at, revoked_at=NULL",
        tenantId, principalId, membershipId, role, status, nextMembershipVersion, current?.created_at ?? now, now
      );
      if (!current) {
        sql.exec(
          "INSERT INTO tenant_directory_membership_authorization_epochs " +
            "(tenant_id,membership_id,principal_id,authorization_epoch,updated_at) VALUES(?,?,?,0,?)",
          tenantId, membershipId, principalId, now,
        );
      }
      const affectedPolicyScopes = status !== "active"
        ? this.#disableMembershipPolicies(sql, tenantId, principalId, now)
        : [];
      const auditDetails = affectedPolicyScopes.length
        ? { ...target, affectedPolicyScopes }
        : target;
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "upsertMembership", tenantId, null, target,
        current?.version ?? null, nextMembershipVersion, now, auditDetails
      );
      const membership = membershipRecord(sql.exec(
        "SELECT tenant_id, principal_id, membership_id, role, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).one());
      return { ...membership, auditEventId, affectedPolicyScopes };
    });
  }

  async revokeMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, expectedVersion };
    await this.#verifyAdmin(input?.assertion, "revokeMembership", tenantId, null, target, now);
    throw fail(
      "TENANT_DIRECTORY_REVOCATION_FENCE_REQUIRED",
      "Direct membership revocation is disabled. Begin a durable revocation intent and commit its Ledger fence first.",
    );
  }

  async beginMembershipRevocation(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const transitionId = identifier(input?.transitionId, "transitionId");
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, expectedVersion, transitionId };
    const verified = await this.#verifyAdmin(
      input?.assertion, "beginMembershipRevocation", tenantId, null, target, now,
    );
    const pending = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existingByTransition = sql.exec(
        "SELECT * FROM tenant_directory_membership_revocation_intents WHERE transition_id=?",
        transitionId,
      ).toArray()[0];
      if (existingByTransition) {
        if (existingByTransition.tenant_id !== tenantId ||
            existingByTransition.principal_id !== principalId ||
            existingByTransition.previous_membership_version !== expectedVersion) {
          throw fail("TENANT_DIRECTORY_TRANSITION_ID_CONFLICT", "The revocation transition ID is bound to another membership scope or version.");
        }
        const membership = sql.exec(
          "SELECT status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=? AND membership_id=?",
          tenantId, principalId, existingByTransition.membership_id,
        ).toArray()[0];
        const epoch = sql.exec(
          "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=? AND principal_id=?",
          tenantId, existingByTransition.membership_id, principalId,
        ).toArray()[0];
        const finalization = sql.exec(
          "SELECT * FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
          transitionId,
        ).toArray()[0];
        if (finalization) {
          if (membership?.status !== "revoked" ||
              membership.version !== existingByTransition.next_membership_version ||
              epoch?.authorization_epoch !== existingByTransition.next_authorization_epoch ||
              finalization.tenant_id !== tenantId ||
              finalization.membership_id !== existingByTransition.membership_id ||
              finalization.principal_id !== principalId ||
              finalization.previous_membership_version !== existingByTransition.previous_membership_version ||
              finalization.membership_version !== existingByTransition.next_membership_version ||
              finalization.previous_authorization_epoch !== existingByTransition.previous_authorization_epoch ||
              finalization.authorization_epoch !== existingByTransition.next_authorization_epoch ||
              typeof finalization.receipt_id !== "string" || !IDENTIFIER.test(finalization.receipt_id) ||
              typeof finalization.transition_key_id !== "string" || !IDENTIFIER.test(finalization.transition_key_id) ||
              typeof finalization.payload_digest !== "string" || !SHA256.test(finalization.payload_digest) ||
              !Number.isSafeInteger(finalization.fenced_lease_count) || finalization.fenced_lease_count < 0 ||
              !Number.isSafeInteger(finalization.committed_at) || finalization.committed_at < 1 ||
              !Number.isSafeInteger(finalization.finalized_at) || finalization.finalized_at < 1) {
            throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Finalized revocation replay does not match its immutable Ledger receipt and membership state.");
          }
          return {
            pending: false,
            finalized: true,
            replay: true,
            tenantId,
            principalId,
            membershipId: existingByTransition.membership_id,
            previousMembershipVersion: existingByTransition.previous_membership_version,
            membershipVersion: finalization.membership_version,
            authorizationEpoch: finalization.authorization_epoch,
            transitionId,
            receiptId: finalization.receipt_id,
            finalizedAt: finalization.finalized_at,
          };
        }
        if (membership?.status !== "suspended" ||
            membership.version !== existingByTransition.next_membership_version ||
            epoch?.authorization_epoch !== existingByTransition.next_authorization_epoch) {
          throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Persisted revocation intent does not match membership state.");
        }
        return {
          pending: true,
          replay: true,
          tenantId,
          principalId,
          membershipId: existingByTransition.membership_id,
          previousMembershipVersion: existingByTransition.previous_membership_version,
          nextMembershipVersion: existingByTransition.next_membership_version,
          previousAuthorizationEpoch: existingByTransition.previous_authorization_epoch,
          nextAuthorizationEpoch: existingByTransition.next_authorization_epoch,
          transitionId,
          transition: {
            v: 1,
            iss: "tenant-directory-authorization",
            aud: "orchestrator-ledger",
            op: "revokeMembership",
            tenantId,
            principalId,
            membershipId: existingByTransition.membership_id,
            previousMembershipVersion: existingByTransition.previous_membership_version,
            nextMembershipVersion: existingByTransition.next_membership_version,
            previousAuthorizationEpoch: existingByTransition.previous_authorization_epoch,
            nextAuthorizationEpoch: existingByTransition.next_authorization_epoch,
            transitionId,
          },
        };
      }

      const current = sql.exec(
        "SELECT membership_id, version, status FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId,
      ).toArray()[0];
      if (!current || current.version !== expectedVersion) {
        throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership is missing or its version changed.");
      }
      if (current.status === "revoked") {
        throw fail("TENANT_DIRECTORY_REVOCATION_RECONCILIATION_REQUIRED", "Legacy revoked membership requires Ledger reconciliation.");
      }
      const pendingForMembership = sql.exec(
        "SELECT transition_id FROM tenant_directory_membership_revocation_intents WHERE tenant_id=? AND membership_id=?",
        tenantId, current.membership_id,
      ).toArray()[0];
      if (pendingForMembership) {
        throw fail("TENANT_DIRECTORY_REVOCATION_PENDING", "A revocation intent already exists for this membership.");
      }
      const epochRow = sql.exec(
        "SELECT authorization_epoch, updated_at FROM tenant_directory_membership_authorization_epochs " +
          "WHERE tenant_id=? AND membership_id=? AND principal_id=?",
        tenantId, current.membership_id, principalId,
      ).toArray()[0];
      if (!epochRow || !Number.isSafeInteger(epochRow.authorization_epoch) ||
          epochRow.authorization_epoch < 0 || !Number.isSafeInteger(epochRow.updated_at) ||
          epochRow.updated_at < 1) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Membership authorization epoch is missing or invalid.");
      }
      const nextMembershipVersion = nextVersion(current.version, "Membership");
      if (epochRow.authorization_epoch >= Number.MAX_SAFE_INTEGER) {
        throw fail("TENANT_DIRECTORY_VERSION_EXHAUSTED", "Membership authorization epoch cannot be advanced safely.");
      }
      const nextAuthorizationEpoch = epochRow.authorization_epoch + 1;
      const epochUpdatedAt = Math.max(now, epochRow.updated_at + 1);

      sql.exec(
        "UPDATE tenant_memberships SET status='suspended', version=?, updated_at=?, revoked_at=NULL " +
          "WHERE tenant_id=? AND principal_id=? AND membership_id=? AND version=?",
        nextMembershipVersion, now, tenantId, principalId, current.membership_id, expectedVersion,
      );
      const affectedPolicyScopes = this.#disableMembershipPolicies(sql, tenantId, principalId, now);
      sql.exec(
        "UPDATE tenant_directory_membership_authorization_epochs SET authorization_epoch=?, updated_at=? " +
          "WHERE tenant_id=? AND membership_id=? AND principal_id=? AND authorization_epoch=?",
        nextAuthorizationEpoch, epochUpdatedAt, tenantId, current.membership_id, principalId,
        epochRow.authorization_epoch,
      );
      const persistedMembership = sql.exec(
        "SELECT status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId,
      ).toArray()[0];
      const persistedEpoch = sql.exec(
        "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=?",
        tenantId, current.membership_id,
      ).toArray()[0];
      if (persistedMembership?.status !== "suspended" ||
          persistedMembership.version !== nextMembershipVersion ||
          persistedEpoch?.authorization_epoch !== nextAuthorizationEpoch) {
        throw fail("PERSISTENCE_VERIFICATION_FAILED", "Revocation intent projection failed read-back verification.");
      }
      sql.exec(
        "INSERT INTO tenant_directory_membership_revocation_intents (" +
          "transition_id,tenant_id,membership_id,principal_id,previous_membership_version," +
          "next_membership_version,previous_authorization_epoch,next_authorization_epoch,status,created_at,updated_at" +
        ") VALUES (?,?,?,?,?,?,?,?, 'PENDING',?,?)",
        transitionId, tenantId, current.membership_id, principalId,
        current.version, nextMembershipVersion, epochRow.authorization_epoch,
        nextAuthorizationEpoch, now, now,
      );
      const auditDetails = {
        ...target,
        membershipId: current.membership_id,
        previousMembershipVersion: current.version,
        nextMembershipVersion,
        previousAuthorizationEpoch: epochRow.authorization_epoch,
        nextAuthorizationEpoch,
        status: "PENDING",
        affectedPolicyScopes,
      };
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "beginMembershipRevocation", tenantId, null, target,
        current.version, nextMembershipVersion, now, auditDetails,
      );
      return {
        pending: true,
        replay: false,
        tenantId,
        principalId,
        membershipId: current.membership_id,
        previousMembershipVersion: current.version,
        nextMembershipVersion,
        previousAuthorizationEpoch: epochRow.authorization_epoch,
        nextAuthorizationEpoch,
        transitionId,
        transition: {
          v: 1,
          iss: "tenant-directory-authorization",
          aud: "orchestrator-ledger",
          op: "revokeMembership",
          tenantId,
          principalId,
          membershipId: current.membership_id,
          previousMembershipVersion: current.version,
          nextMembershipVersion,
          previousAuthorizationEpoch: epochRow.authorization_epoch,
          nextAuthorizationEpoch,
          transitionId,
        },
        auditEventId,
        affectedPolicyScopes,
      };
    });
    if (pending.finalized) return pending;
    const transitionAssertion = await createMembershipRevocationTransitionAssertion({
      keyId: this.env?.TENANT_AUTHORIZATION_TRANSITION_SIGNING_KEY_ID,
      privateKeyPkcs8B64Url: this.env?.TENANT_AUTHORIZATION_TRANSITION_SIGNING_PRIVATE_KEY_PKCS8_B64URL,
      transition: pending.transition,
      nowMs: Date.now(),
    });
    return { ...pending, transitionAssertion };
  }

  async finalizeMembershipRevocation(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const transitionId = identifier(input?.transitionId, "transitionId");
    const sql = this.ctx.storage.sql;
    const intent = sql.exec(
      "SELECT * FROM tenant_directory_membership_revocation_intents WHERE tenant_id=? AND transition_id=?",
      tenantId, transitionId,
    ).toArray()[0];
    if (!intent) {
      throw fail("TENANT_DIRECTORY_REVOCATION_INTENT_NOT_FOUND", "No matching durable membership revocation intent exists.");
    }

    const existingFinalization = sql.exec(
      "SELECT * FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
      transitionId,
    ).toArray()[0];
    if (existingFinalization) {
      const membership = sql.exec(
        "SELECT status,version FROM tenant_memberships WHERE tenant_id=? AND principal_id=? AND membership_id=?",
        tenantId, intent.principal_id, intent.membership_id,
      ).toArray()[0];
      const epoch = sql.exec(
        "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=? AND principal_id=?",
        tenantId, intent.membership_id, intent.principal_id,
      ).toArray()[0];
      if (membership?.status !== "revoked" ||
          membership.version !== intent.next_membership_version ||
          epoch?.authorization_epoch !== intent.next_authorization_epoch ||
          existingFinalization.tenant_id !== tenantId ||
          existingFinalization.membership_id !== intent.membership_id ||
          existingFinalization.principal_id !== intent.principal_id ||
          existingFinalization.previous_membership_version !== intent.previous_membership_version ||
          existingFinalization.membership_version !== intent.next_membership_version ||
          existingFinalization.previous_authorization_epoch !== intent.previous_authorization_epoch ||
          existingFinalization.authorization_epoch !== intent.next_authorization_epoch ||
          typeof existingFinalization.receipt_id !== "string" ||
          !IDENTIFIER.test(existingFinalization.receipt_id) ||
          typeof existingFinalization.transition_key_id !== "string" ||
          !IDENTIFIER.test(existingFinalization.transition_key_id) ||
          typeof existingFinalization.payload_digest !== "string" ||
          !SHA256.test(existingFinalization.payload_digest) ||
          !Number.isSafeInteger(existingFinalization.committed_at) ||
          existingFinalization.committed_at < 1 ||
          !Number.isSafeInteger(existingFinalization.finalized_at) ||
          existingFinalization.finalized_at < 1) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Finalization record does not match the immutable intent and revoked membership projection.");
      }
      return {
        finalized: true,
        replay: true,
        transitionId,
        receiptId: existingFinalization.receipt_id,
        membershipVersion: existingFinalization.membership_version,
        authorizationEpoch: existingFinalization.authorization_epoch,
        finalizedAt: existingFinalization.finalized_at,
      };
    }

    const ledgerNamespace = this.env?.ORCHESTRATOR_LEDGER;
    if (!ledgerNamespace || typeof ledgerNamespace.idFromName !== "function" ||
        typeof ledgerNamespace.get !== "function") {
      throw fail("LEDGER_RECEIPT_AUTHORITY_UNAVAILABLE", "The trusted Ledger receipt authority is not bound to TenantDirectory.");
    }
    let lookup;
    try {
      const ledger = ledgerNamespace.get(ledgerNamespace.idFromName(tenantId));
      lookup = await ledger.getMembershipRevocationReceipt({ transitionId });
    } catch {
      throw fail("LEDGER_RECEIPT_LOOKUP_FAILED", "The trusted Ledger receipt lookup did not complete.");
    }
    if (!lookup?.found) {
      return {
        finalized: false,
        pending: true,
        replay: false,
        transitionId,
        reason: lookup?.reason === "RECEIPT_NOT_FOUND" ? "LEDGER_RECEIPT_NOT_FOUND" : "LEDGER_RECEIPT_UNAVAILABLE",
      };
    }

    const receipt = lookup.receipt;
    if (!receipt || receipt.transitionId !== transitionId ||
        receipt.tenantId !== tenantId ||
        receipt.membershipId !== intent.membership_id ||
        receipt.principalId !== intent.principal_id ||
        receipt.previousMembershipVersion !== intent.previous_membership_version ||
        receipt.membershipVersion !== intent.next_membership_version ||
        receipt.previousAuthorizationEpoch !== intent.previous_authorization_epoch ||
        receipt.authorizationEpoch !== intent.next_authorization_epoch ||
        typeof receipt.receiptId !== "string" || !IDENTIFIER.test(receipt.receiptId) ||
        typeof receipt.transitionKeyId !== "string" || !IDENTIFIER.test(receipt.transitionKeyId) ||
        typeof receipt.payloadDigest !== "string" || !SHA256.test(receipt.payloadDigest) ||
        !Number.isSafeInteger(receipt.fencedLeaseCount) || receipt.fencedLeaseCount < 0 ||
        !Number.isSafeInteger(receipt.committedAt) || receipt.committedAt < 1) {
      throw fail("LEDGER_RECEIPT_MISMATCH", "The trusted Ledger receipt does not match the immutable TenantDirectory intent.");
    }

    const finalizedAt = timestamp(Date.now());
    return this.ctx.storage.transactionSync(() => {
      const currentIntent = sql.exec(
        "SELECT * FROM tenant_directory_membership_revocation_intents WHERE tenant_id=? AND transition_id=?",
        tenantId, transitionId,
      ).toArray()[0];
      if (!currentIntent ||
          currentIntent.membership_id !== intent.membership_id ||
          currentIntent.principal_id !== intent.principal_id ||
          currentIntent.previous_membership_version !== intent.previous_membership_version ||
          currentIntent.next_membership_version !== intent.next_membership_version ||
          currentIntent.previous_authorization_epoch !== intent.previous_authorization_epoch ||
          currentIntent.next_authorization_epoch !== intent.next_authorization_epoch) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The durable revocation intent changed during receipt verification.");
      }

      const alreadyFinalized = sql.exec(
        "SELECT receipt_id,payload_digest FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
        transitionId,
      ).toArray()[0];
      if (alreadyFinalized) {
        if (alreadyFinalized.receipt_id !== receipt.receiptId ||
            alreadyFinalized.payload_digest !== receipt.payloadDigest) {
          throw fail("TENANT_DIRECTORY_TRANSITION_ID_CONFLICT", "A different Ledger receipt is already finalized for this transition.");
        }
        return {
          finalized: true,
          replay: true,
          transitionId,
          receiptId: receipt.receiptId,
          membershipVersion: receipt.membershipVersion,
          authorizationEpoch: receipt.authorizationEpoch,
        };
      }

      const membership = sql.exec(
        "SELECT status,version,updated_at FROM tenant_memberships WHERE tenant_id=? AND principal_id=? AND membership_id=?",
        tenantId, intent.principal_id, intent.membership_id,
      ).toArray()[0];
      const epoch = sql.exec(
        "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=? AND principal_id=?",
        tenantId, intent.membership_id, intent.principal_id,
      ).toArray()[0];
      if (membership?.status !== "suspended" ||
          membership.version !== intent.next_membership_version ||
          epoch?.authorization_epoch !== intent.next_authorization_epoch ||
          !Number.isSafeInteger(membership.updated_at) ||
          membership.updated_at >= Number.MAX_SAFE_INTEGER) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The local membership projection is not in the exact pending state.");
      }

      const updatedAt = Math.max(finalizedAt, membership.updated_at + 1);
      sql.exec(
        "UPDATE tenant_memberships SET status='revoked', revoked_at=?, updated_at=? " +
          "WHERE tenant_id=? AND principal_id=? AND membership_id=? AND status='suspended' AND version=?",
        receipt.committedAt, updatedAt, tenantId, intent.principal_id, intent.membership_id,
        intent.next_membership_version,
      );
      sql.exec(
        "INSERT INTO tenant_directory_membership_revocation_finalizations (" +
          "transition_id,receipt_id,transition_key_id,payload_digest,tenant_id,membership_id,principal_id," +
          "previous_membership_version,membership_version,previous_authorization_epoch,authorization_epoch," +
          "fenced_lease_count,committed_at,finalized_at" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        transitionId, receipt.receiptId, receipt.transitionKeyId, receipt.payloadDigest,
        tenantId, intent.membership_id, intent.principal_id,
        receipt.previousMembershipVersion, receipt.membershipVersion,
        receipt.previousAuthorizationEpoch, receipt.authorizationEpoch,
        receipt.fencedLeaseCount, receipt.committedAt, finalizedAt,
      );
      const auditEventId = this.#appendAuditEvent(
        sql,
        { subject: "orchestrator-ledger", targetDigest: receipt.payloadDigest },
        "finalizeMembershipRevocation",
        tenantId,
        null,
        { transitionId, principalId: intent.principal_id, membershipId: intent.membership_id },
        intent.next_membership_version,
        intent.next_membership_version,
        finalizedAt,
        {
          transitionId,
          receiptId: receipt.receiptId,
          payloadDigest: receipt.payloadDigest,
          previousStatus: "suspended",
          status: "revoked",
          membershipVersion: receipt.membershipVersion,
          authorizationEpoch: receipt.authorizationEpoch,
          fencedLeaseCount: receipt.fencedLeaseCount,
          ledgerCommittedAt: receipt.committedAt,
        },
      );
      const persistedMembership = sql.exec(
        "SELECT status,version,revoked_at FROM tenant_memberships WHERE tenant_id=? AND principal_id=? AND membership_id=?",
        tenantId, intent.principal_id, intent.membership_id,
      ).toArray()[0];
      const persistedFinalization = sql.exec(
        "SELECT receipt_id,payload_digest,membership_version,authorization_epoch FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
        transitionId,
      ).toArray()[0];
      if (persistedMembership?.status !== "revoked" ||
          persistedMembership.version !== receipt.membershipVersion ||
          persistedMembership.revoked_at !== receipt.committedAt ||
          persistedFinalization?.receipt_id !== receipt.receiptId ||
          persistedFinalization.payload_digest !== receipt.payloadDigest ||
          persistedFinalization.membership_version !== receipt.membershipVersion ||
          persistedFinalization.authorization_epoch !== receipt.authorizationEpoch) {
        throw fail("PERSISTENCE_VERIFICATION_FAILED", "Ledger receipt finalization failed read-back verification.");
      }
      return {
        finalized: true,
        replay: false,
        transitionId,
        receiptId: receipt.receiptId,
        membershipVersion: receipt.membershipVersion,
        authorizationEpoch: receipt.authorizationEpoch,
        fencedLeaseCount: receipt.fencedLeaseCount,
        finalizedAt,
        auditEventId,
      };
    });
  }

  async reconcileMembershipRevocations(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const limit = input?.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Reconciliation limit must be an integer from 1 to 50.");
    }
    const after = input?.after ?? null;
    if (after !== null &&
        (!after || typeof after !== "object" || Array.isArray(after) ||
         Object.keys(after).sort(compareCodeUnits).join(",") !== "createdAt,transitionId" ||
         !Number.isSafeInteger(after.createdAt) || after.createdAt < 1 ||
         typeof after.transitionId !== "string" || !IDENTIFIER.test(after.transitionId))) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Reconciliation cursor must contain a safe createdAt and exact transitionId.");
    }

    const sql = this.ctx.storage.sql;
    const rows = after
      ? sql.exec(
          "SELECT i.transition_id,i.created_at FROM tenant_directory_membership_revocation_intents i " +
            "LEFT JOIN tenant_directory_membership_revocation_finalizations f ON f.transition_id=i.transition_id " +
            "WHERE i.tenant_id=? AND f.transition_id IS NULL AND " +
            "(i.created_at>? OR (i.created_at=? AND i.transition_id>?)) " +
            "ORDER BY i.created_at,i.transition_id LIMIT ?",
          tenantId, after.createdAt, after.createdAt, after.transitionId, limit + 1,
        ).toArray()
      : sql.exec(
          "SELECT i.transition_id,i.created_at FROM tenant_directory_membership_revocation_intents i " +
            "LEFT JOIN tenant_directory_membership_revocation_finalizations f ON f.transition_id=i.transition_id " +
            "WHERE i.tenant_id=? AND f.transition_id IS NULL " +
            "ORDER BY i.created_at,i.transition_id LIMIT ?",
          tenantId, limit + 1,
        ).toArray();
    const hasMore = rows.length > limit;
    const pending = rows.slice(0, limit);
    const results = [];
    let finalized = 0;
    let waiting = 0;
    let failed = 0;
    for (const row of pending) {
      try {
        const result = await this.finalizeMembershipRevocation({
          tenantId,
          transitionId: row.transition_id,
        });
        if (result.finalized) finalized += 1;
        else waiting += 1;
        results.push({
          createdAt: Number(row.created_at),
          transitionId: row.transition_id,
          status: result.finalized ? "FINALIZED" : "PENDING",
          reason: result.reason ?? null,
        });
      } catch (error) {
        failed += 1;
        results.push({
          createdAt: Number(row.created_at),
          transitionId: row.transition_id,
          status: "FAILED",
          reason: typeof error?.code === "string" ? error.code : "REVOCATION_RECONCILIATION_FAILED",
        });
      }
    }
    const last = pending.at(-1);
    return {
      examined: pending.length,
      finalized,
      pending: waiting,
      failed,
      hasMore,
      nextCursor: hasMore && last
        ? { createdAt: last.created_at, transitionId: last.transition_id }
        : null,
      results,
    };
  }

  async upsertProjectPolicy(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const projectId = identifier(input?.projectId, "projectId");
    const principalId = identifier(input?.principalId, "principalId");
    const action = requiredString(input?.action, "action", 128);
    const resourceDigest = input?.resourceDigest;
    if (resourceDigest !== "*" && !SHA256.test(resourceDigest ?? "")) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest or wildcard.");
    const effect = input?.effect;
    const status = input?.status;
    if (!POLICY_EFFECTS.has(effect) || !POLICY_STATUSES.has(status)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Policy effect or status is invalid.");
    const policyVersion = requiredString(input?.policyVersion, "policyVersion", 128);
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { projectId, principalId, action, resourceDigest, effect, policyVersion, status, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "upsertProjectPolicy", tenantId, projectId, target, now);
    const decisionId = "policy-" + crypto.randomUUID();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT version, created_at FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND resource_digest=?",
        tenantId, projectId, principalId, action, resourceDigest
      ).toArray()[0];
      if (!current && expectedVersion !== 0) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Policy rule does not exist at the expected version.");
      if (current && current.version !== expectedVersion) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Policy rule version changed.");
      const scopeHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      const nextRuleVersion = current ? nextVersion(current.version, "Policy rule") : 1;
      sql.exec(
        "INSERT INTO tenant_project_policy_rules(tenant_id, project_id, principal_id, action, resource_digest, effect, policy_version, decision_id, status, version, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, project_id, principal_id, action, resource_digest) DO UPDATE SET " +
        "effect=excluded.effect, policy_version=excluded.policy_version, decision_id=excluded.decision_id, status=excluded.status, " +
        "version=excluded.version, updated_at=excluded.updated_at",
        tenantId, projectId, principalId, action, resourceDigest, effect, policyVersion, decisionId, status,
        nextRuleVersion, current?.created_at ?? now, now
      );
      const policyScopeEpoch = this.#advancePolicyScopeEpoch(
        sql, { tenantId, projectId, principalId, action }, now,
        { allowInitial: !scopeHistory }
      );
      const auditDetails = { ...target, policyScopeEpoch };
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "upsertProjectPolicy", tenantId, projectId, target,
        current?.version ?? null, nextRuleVersion, now, auditDetails
      );
      return {
        tenantId, projectId, principalId, action, resourceDigest, effect,
        policyVersion, decisionId, status, version: nextRuleVersion,
        policyScopeEpoch, auditEventId,
      };
    });
  }

  #executionSigningService() {
    const signer = this.env?.ADMISSION_SIGNER;
    const authKeySet = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS;
    const authKid = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID;
    if (!signer || typeof signer.fetch !== "function" ||
        typeof authKeySet !== "string" || !authKid) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The tenant execution signer is not configured.");
    }
    return { signer, authKeySet, authKid };
  }

  async #parseExecutionKeyEnvelope(response, tenantId, keyId, invalidMessage) {
    try {
      const envelope = await response.json();
      if (!envelope || envelope.version !== 1 || envelope.tenantId !== tenantId ||
          envelope.keyId !== keyId || typeof envelope.wrappingKeyId !== "string" ||
          typeof envelope.publicKey !== "string" || typeof envelope.kdfSalt !== "string" ||
          typeof envelope.iv !== "string" || typeof envelope.wrappedPrivateKey !== "string") {
        throw new TypeError("Invalid signing key envelope.");
      }
      base64ToBytes(envelope.publicKey, 32, 32).fill(0);
      base64ToBytes(envelope.kdfSalt, 32, 32).fill(0);
      base64ToBytes(envelope.iv, 12, 12).fill(0);
      base64ToBytes(envelope.wrappedPrivateKey, null, 4096).fill(0);
      return envelope;
    } catch {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", invalidMessage);
    }
  }

  async rotateExecutionSigningKey(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const expectedActiveKeyId = identifier(input?.expectedActiveKeyId, "expectedActiveKeyId");
    const newKeyId = identifier(input?.newKeyId, "newKeyId");
    const rotationId = identifier(input?.rotationId, "rotationId");
    const now = timestamp(input?.now ?? Date.now());
    if (Math.abs(Date.now() - now) > 5_000) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Key lifecycle operations require a current server-time assertion.");
    }
    const verifyOnlyUntil = timestamp(input?.verifyOnlyUntil);
    if (verifyOnlyUntil <= now || verifyOnlyUntil > now + MAX_EXECUTION_KEY_VERIFY_GRACE_MS) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "verifyOnlyUntil must be within the bounded 30-day verification grace window.");
    }
    if (expectedActiveKeyId === newKeyId) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "A rotation must use a distinct new key identifier.");
    }
    const target = { rotationId, expectedActiveKeyId, newKeyId, verifyOnlyUntil };
    const verified = await this.#verifyAdmin(
      input?.assertion, "rotateExecutionSigningKey", tenantId, null, target, now,
    );
    const { signer, authKeySet, authKid } = this.#executionSigningService();

    const sql = this.ctx.storage.sql;
    const prepared = this.ctx.storage.transactionSync(() => {
      const existing = sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rotations WHERE tenant_id=? AND rotation_id=?",
        tenantId, rotationId,
      ).toArray()[0];
      if (existing) {
        if (existing.expected_active_key_id !== expectedActiveKeyId || existing.new_key_id !== newKeyId ||
            existing.verify_only_until !== verifyOnlyUntil) {
          throw fail("EXECUTION_SIGNING_KEY_ROTATION_CONFLICT", "The rotation identifier is already bound to different key identifiers.");
        }
        if (existing.status === "completed") {
          return { completed: true, previousKeyId: expectedActiveKeyId, activeKeyId: newKeyId, verifyOnlyUntil };
        }
        const pendingKey = sql.exec(
          "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
          tenantId, newKeyId,
        ).toArray()[0];
        if (pendingKey?.status !== "provisioning") {
          throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The pending rotation key is missing or has an invalid state.");
        }
        return { completed: false, previousKeyId: expectedActiveKeyId, activeKeyId: newKeyId, verifyOnlyUntil };
      }

      const rewrap = sql.exec(
        "SELECT operation_id FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND status='in_progress'",
        tenantId,
      ).toArray()[0];
      if (rewrap) {
        throw fail("EXECUTION_KEY_REWRAP_IN_PROGRESS", "Signing-key rotation is paused while this tenant's envelopes are being rewrapped.");
      }
      const active = sql.exec(
        "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
        tenantId,
      ).toArray()[0];
      if (!active || active.key_id !== expectedActiveKeyId) {
        throw fail("EXECUTION_SIGNING_KEY_STATE_CHANGED", "The expected active signing key is no longer active.");
      }
      const inProgress = sql.exec(
        "SELECT rotation_id FROM tenant_directory_execution_key_rotations WHERE tenant_id=? AND status='provisioning'",
        tenantId,
      ).toArray()[0];
      if (inProgress) {
        throw fail("EXECUTION_SIGNING_KEY_ROTATION_IN_PROGRESS", "Another signing-key rotation is already in progress for this tenant.");
      }
      const collision = sql.exec(
        "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE key_id=?",
        newKeyId,
      ).toArray()[0];
      if (collision) {
        throw fail("EXECUTION_SIGNING_KEY_ID_CONFLICT", "The proposed signing-key identifier is already registered.");
      }
      sql.exec(
        "INSERT INTO tenant_directory_execution_key_rotations(tenant_id, rotation_id, expected_active_key_id, new_key_id, status, created_at, updated_at, verify_only_until) " +
        "VALUES(?, ?, ?, ?, 'provisioning', ?, ?, ?)",
        tenantId, rotationId, expectedActiveKeyId, newKeyId, now, now, verifyOnlyUntil,
      );
      sql.exec(
        "INSERT INTO tenant_directory_execution_signing_keys(key_id, tenant_id, status, public_key, envelope_json, created_at, updated_at) " +
        "VALUES(?, ?, 'provisioning', NULL, NULL, ?, ?)",
        newKeyId, tenantId, now, now,
      );
      return { completed: false, previousKeyId: expectedActiveKeyId, activeKeyId: newKeyId, verifyOnlyUntil };
    });

    if (prepared.completed) {
      return {
        rotated: true, replay: true, tenantId, rotationId,
        previousKey: { keyId: prepared.previousKeyId, status: "verify_only", verifyOnlyUntil: prepared.verifyOnlyUntil },
        activeKey: { keyId: prepared.activeKeyId, status: "active", algorithm: "Ed25519" },
      };
    }

    const assertion = await createTenantDirectorySignerAssertion(authKeySet, authKid, {
      operation: "provisionExecutionKey",
      tenantId,
      keyId: newKeyId,
      projectId: null,
      taskId: null,
      startReservationId: null,
      requestDigest: null,
      messageDigest: null,
      nowMs: Date.now(),
    }, this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY);
    let response;
    try {
      response = await signer.fetch(new Request("https://admission-signer.internal/internal/v1/tenant-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId, keyId: newKeyId, assertion }),
      }));
    } catch {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The tenant execution signer could not be reached during rotation.");
    }
    if (!response.ok) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The tenant execution signer rejected rotation key provisioning.");
    }

    const envelope = await this.#parseExecutionKeyEnvelope(
      response, tenantId, newKeyId, "The tenant execution signer returned an invalid rotation envelope.",
    );

    const envelopeJson = canonicalJson(envelope);
    return this.ctx.storage.transactionSync(() => {
      const rotation = sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rotations WHERE tenant_id=? AND rotation_id=?",
        tenantId, rotationId,
      ).toArray()[0];
      if (!rotation || rotation.expected_active_key_id !== expectedActiveKeyId ||
          rotation.new_key_id !== newKeyId || rotation.verify_only_until !== verifyOnlyUntil) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The signing-key rotation reservation changed unexpectedly.");
      }
      if (rotation.status === "completed") {
        return {
          rotated: true, replay: true, tenantId, rotationId,
          previousKey: { keyId: expectedActiveKeyId, status: "verify_only", verifyOnlyUntil },
          activeKey: { keyId: newKeyId, status: "active", algorithm: "Ed25519" },
        };
      }
      const oldActive = sql.exec(
        "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=? AND status='active'",
        tenantId, expectedActiveKeyId,
      ).toArray()[0];
      const newPending = sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, newKeyId,
      ).toArray()[0];
      if (!oldActive || newPending?.status !== "provisioning") {
        throw fail("EXECUTION_SIGNING_KEY_STATE_CHANGED", "The signing-key state changed before rotation could commit.");
      }

      sql.exec(
        "UPDATE tenant_directory_execution_signing_keys SET status='verify_only', verify_only_until=?, updated_at=? WHERE tenant_id=? AND key_id=? AND status='active'",
        verifyOnlyUntil, now, tenantId, expectedActiveKeyId,
      );
      sql.exec(
        "UPDATE tenant_directory_execution_signing_keys SET status='active', public_key=?, envelope_json=?, updated_at=? " +
        "WHERE tenant_id=? AND key_id=? AND status='provisioning'",
        envelope.publicKey, envelopeJson, now, tenantId, newKeyId,
      );
      sql.exec(
        "UPDATE tenant_directory_execution_key_rotations SET status='completed', updated_at=? WHERE tenant_id=? AND rotation_id=? AND status='provisioning'",
        now, tenantId, rotationId,
      );
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "rotateExecutionSigningKey", tenantId, null, rotationId,
        1, 2, now,
        {
          rotationId, previousKeyId: expectedActiveKeyId, previousKeyStatus: "verify_only",
          activeKeyId: newKeyId, activeKeyStatus: "active",
        },
      );
      return {
        rotated: true, replay: false, tenantId, rotationId,
        previousKey: { keyId: expectedActiveKeyId, status: "verify_only", verifyOnlyUntil },
        activeKey: { keyId: newKeyId, status: "active", algorithm: "Ed25519" },
        auditEventId,
      };
    });
  }


  async emergencyReplaceExecutionSigningKey(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const expectedActiveKeyId = identifier(input?.expectedActiveKeyId, "expectedActiveKeyId");
    const newKeyId = identifier(input?.newKeyId, "newKeyId");
    const operationId = identifier(input?.operationId, "operationId");
    const reasonCode = input?.reasonCode;
    const now = timestamp(input?.now ?? Date.now());
    if (Math.abs(Date.now() - now) > 5_000) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Key lifecycle operations require a current server-time assertion.");
    }
    if (expectedActiveKeyId === newKeyId || reasonCode !== "emergency_compromise") {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Emergency replacement requires a distinct key and emergency_compromise reason.");
    }
    const target = { operationId, expectedActiveKeyId, newKeyId, reasonCode };
    const verified = await this.#verifyAdmin(input?.assertion, "emergencyReplaceExecutionSigningKey", tenantId, null, target, now);
    const sql = this.ctx.storage.sql;
    const prepared = this.ctx.storage.transactionSync(() => {
      const existing = sql.exec("SELECT * FROM tenant_directory_emergency_key_replacements WHERE tenant_id=? AND operation_id=?", tenantId, operationId).toArray()[0];
      if (existing) {
        if (existing.expected_active_key_id !== expectedActiveKeyId || existing.new_key_id !== newKeyId || existing.reason_code !== reasonCode) {
          throw fail("EXECUTION_SIGNING_KEY_EMERGENCY_CONFLICT", "The emergency operation ID is bound to different key identifiers.");
        }
        if (existing.status === "completed") {
          const completedOldKey = sql.exec("SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, expectedActiveKeyId).toArray()[0];
          const completedNewKey = sql.exec("SELECT status, public_key, envelope_json FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, newKeyId).toArray()[0];
          if (completedOldKey?.status !== "revoked" || completedNewKey?.status !== "active" ||
              typeof completedNewKey.public_key !== "string" || typeof completedNewKey.envelope_json !== "string") {
            throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Completed emergency replacement does not match the persisted key states.");
          }
          return { completed: true };
        }
        const oldKey = sql.exec("SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, expectedActiveKeyId).toArray()[0];
        const newKey = sql.exec("SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, newKeyId).toArray()[0];
        if (oldKey?.status !== "revoked" || newKey?.status !== "provisioning") {
          throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Emergency replacement recovery state is inconsistent.");
        }
        return { completed: false };
      }
      const rewrap = sql.exec("SELECT operation_id FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND status='in_progress'", tenantId).toArray()[0];
      const rotation = sql.exec("SELECT rotation_id FROM tenant_directory_execution_key_rotations WHERE tenant_id=? AND status='provisioning'", tenantId).toArray()[0];
      const emergency = sql.exec("SELECT operation_id FROM tenant_directory_emergency_key_replacements WHERE tenant_id=? AND status='provisioning'", tenantId).toArray()[0];
      const pendingKey = sql.exec("SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='provisioning' LIMIT 1", tenantId).toArray()[0];
      if (rewrap || rotation || emergency || pendingKey) throw fail("EXECUTION_SIGNING_KEY_LIFECYCLE_BUSY", "Emergency replacement cannot overlap another key lifecycle operation.");
      const active = sql.exec("SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'", tenantId).toArray()[0];
      if (active?.key_id !== expectedActiveKeyId) throw fail("EXECUTION_SIGNING_KEY_STATE_CHANGED", "The expected compromised key is no longer active.");
      const collision = sql.exec("SELECT key_id FROM tenant_directory_execution_signing_keys WHERE key_id=?", newKeyId).toArray()[0];
      if (collision) throw fail("EXECUTION_SIGNING_KEY_ID_CONFLICT", "The replacement key identifier is already registered.");
      sql.exec("INSERT INTO tenant_directory_emergency_key_replacements(tenant_id, operation_id, expected_active_key_id, new_key_id, reason_code, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 'provisioning', ?, ?)", tenantId, operationId, expectedActiveKeyId, newKeyId, reasonCode, now, now);
      sql.exec("UPDATE tenant_directory_execution_signing_keys SET status='revoked', updated_at=? WHERE tenant_id=? AND key_id=? AND status='active'", now, tenantId, expectedActiveKeyId);
      sql.exec("INSERT INTO tenant_directory_execution_signing_keys(key_id, tenant_id, status, public_key, envelope_json, created_at, updated_at) VALUES(?, ?, 'provisioning', NULL, NULL, ?, ?)", newKeyId, tenantId, now, now);
      this.#appendAuditEvent(sql, verified, "emergencyReplaceExecutionSigningKey", tenantId, null, operationId, 1, 2, now,
        { operationId, compromisedKeyId: expectedActiveKeyId, compromisedKeyStatus: "revoked", replacementKeyId: newKeyId, replacementKeyStatus: "provisioning", reasonCode });
      return { completed: false };
    });
    if (prepared.completed) return { replaced: true, replay: true, tenantId, operationId,
      previousKey: { keyId: expectedActiveKeyId, status: "revoked" }, activeKey: { keyId: newKeyId, status: "active", algorithm: "Ed25519" } };
    const signer = this.env?.ADMISSION_SIGNER;
    const authKeySet = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS;
    const authKid = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID;
    if (!signer || typeof signer.fetch !== "function" || typeof authKeySet !== "string" || !authKid) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The compromised key has been revoked; signer configuration is unavailable. Retry with the same operationId after restoring signer access.");
    }
    const assertion = await createTenantDirectorySignerAssertion(authKeySet, authKid, {
      operation: "provisionExecutionKey", tenantId, keyId: newKeyId, projectId: null,
      taskId: null, startReservationId: null, requestDigest: null, messageDigest: null, nowMs: Date.now(),
    }, this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY);
    let response;
    try {
      response = await signer.fetch(new Request("https://admission-signer.internal/internal/v1/tenant-keys", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId, keyId: newKeyId, assertion }),
      }));
    } catch {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "Signer unavailable; compromised key remains revoked. Retry with the same operationId.");
    }
    if (!response.ok) throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "Signer rejected replacement provisioning; compromised key remains revoked.");
    let envelope;
    try {
      envelope = await response.json();
      if (!envelope || envelope.version !== 1 || envelope.tenantId !== tenantId || envelope.keyId !== newKeyId ||
          typeof envelope.wrappingKeyId !== "string" || typeof envelope.publicKey !== "string" ||
          typeof envelope.kdfSalt !== "string" || typeof envelope.iv !== "string" || typeof envelope.wrappedPrivateKey !== "string") throw new TypeError("Invalid envelope");
      base64ToBytes(envelope.publicKey, 32, 32).fill(0);
      base64ToBytes(envelope.kdfSalt, 32, 32).fill(0);
      base64ToBytes(envelope.iv, 12, 12).fill(0);
      base64ToBytes(envelope.wrappedPrivateKey, null, 4096).fill(0);
    } catch {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "Signer returned an invalid envelope; compromised key remains revoked.");
    }
    const envelopeJson = canonicalJson(envelope);
    return this.ctx.storage.transactionSync(() => {
      const operation = sql.exec("SELECT * FROM tenant_directory_emergency_key_replacements WHERE tenant_id=? AND operation_id=?", tenantId, operationId).toArray()[0];
      const oldKey = sql.exec("SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, expectedActiveKeyId).toArray()[0];
      const newKey = sql.exec("SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?", tenantId, newKeyId).toArray()[0];
      if (!operation || operation.status !== "provisioning" || operation.expected_active_key_id !== expectedActiveKeyId ||
          operation.new_key_id !== newKeyId || oldKey?.status !== "revoked" || newKey?.status !== "provisioning") {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Emergency replacement state changed before activation.");
      }
      sql.exec("UPDATE tenant_directory_execution_signing_keys SET status='active', public_key=?, envelope_json=?, updated_at=? WHERE tenant_id=? AND key_id=? AND status='provisioning'", envelope.publicKey, envelopeJson, now, tenantId, newKeyId);
      sql.exec("UPDATE tenant_directory_emergency_key_replacements SET status='completed', updated_at=? WHERE tenant_id=? AND operation_id=? AND status='provisioning'", now, tenantId, operationId);
      const auditEventId = this.#appendAuditEvent(sql, verified, "emergencyReplaceExecutionSigningKey", tenantId, null, operationId, 2, 3, now,
        { operationId, compromisedKeyId: expectedActiveKeyId, compromisedKeyStatus: "revoked", replacementKeyId: newKeyId, replacementKeyStatus: "active", reasonCode });
      return { replaced: true, replay: false, tenantId, operationId,
        previousKey: { keyId: expectedActiveKeyId, status: "revoked" }, activeKey: { keyId: newKeyId, status: "active", algorithm: "Ed25519" }, auditEventId };
    });
  }

  async revokeExecutionSigningKey(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const keyId = identifier(input?.keyId, "keyId");
    const now = timestamp(input?.now ?? Date.now());
    if (Math.abs(Date.now() - now) > 5_000) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Key lifecycle operations require a current server-time assertion.");
    }
    const force = input?.force ?? false;
    const reasonCode = input?.reasonCode;
    if (typeof force !== "boolean" || !EXECUTION_KEY_REVOCATION_REASONS.has(reasonCode) ||
        (force && !["emergency_compromise", "operator_request"].includes(reasonCode)) ||
        (!force && reasonCode !== "grace_expired")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "The key revocation reason and force flag are invalid.");
    }
    const target = { keyId, force, reasonCode };
    const verified = await this.#verifyAdmin(
      input?.assertion, "revokeExecutionSigningKey", tenantId, null, target, now,
    );
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const key = sql.exec(
        "SELECT key_id, status, verify_only_until FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, keyId,
      ).toArray()[0];
      if (!key) throw fail("EXECUTION_SIGNING_KEY_NOT_FOUND", "The tenant signing key does not exist.");
      if (key.status === "revoked") {
        return { revoked: true, replay: true, tenantId, keyId, status: "revoked" };
      }
      if (key.status !== "verify_only") {
        throw fail("EXECUTION_SIGNING_KEY_STATE_INVALID", "Only verification-only signing keys can be retired through this operation.");
      }
      if (!force && (!Number.isSafeInteger(key.verify_only_until) || key.verify_only_until > now)) {
        throw fail("EXECUTION_SIGNING_KEY_GRACE_ACTIVE", "The verification grace period has not expired.");
      }
      sql.exec(
        "UPDATE tenant_directory_execution_signing_keys SET status='revoked', updated_at=? " +
        "WHERE tenant_id=? AND key_id=? AND status='verify_only'",
        now, tenantId, keyId,
      );
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "revokeExecutionSigningKey", tenantId, null, keyId,
        1, 2, now,
        {
          keyId, previousStatus: "verify_only", status: "revoked",
          verifyOnlyUntil: key.verify_only_until ?? null, force, reasonCode,
        },
      );
      return { revoked: true, replay: false, tenantId, keyId, status: "revoked", auditEventId };
    });
  }

  async rewrapExecutionSigningKeys(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const operationId = identifier(input?.operationId, "operationId");
    const targetWrappingKeyId = identifier(input?.targetWrappingKeyId, "targetWrappingKeyId");
    const batchSize = input?.batchSize ?? 10;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 20) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "batchSize must be an integer from 1 to 20.");
    }
    const now = timestamp(input?.now ?? Date.now());
    if (Math.abs(Date.now() - now) > 5_000) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Key lifecycle operations require a current server-time assertion.");
    }
    const target = { operationId, targetWrappingKeyId };
    const verified = await this.#verifyAdmin(
      input?.assertion, "rewrapExecutionSigningKeys", tenantId, null, target, now,
    );
    const { signer, authKeySet, authKid } = this.#executionSigningService();

    const sql = this.ctx.storage.sql;
    const prepared = this.ctx.storage.transactionSync(() => {
      const existing = sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).toArray()[0];
      if (existing) {
        if (existing.target_wrapping_key_id !== targetWrappingKeyId) {
          throw fail("EXECUTION_KEY_REWRAP_CONFLICT", "The rewrap operation ID is already bound to another target key.");
        }
        return existing;
      }
      const provisioning = sql.exec(
        "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='provisioning' LIMIT 1",
        tenantId,
      ).toArray()[0];
      if (provisioning) {
        throw fail("EXECUTION_KEY_PROVISIONING_IN_PROGRESS", "Wait for pending signing-key provisioning before starting a rewrap batch.");
      }
      const inProgress = sql.exec(
        "SELECT operation_id FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND status='in_progress'",
        tenantId,
      ).toArray()[0];
      if (inProgress) {
        throw fail("EXECUTION_KEY_REWRAP_IN_PROGRESS", "Another master-key rewrap operation is already in progress for this tenant.");
      }
      sql.exec(
        "INSERT INTO tenant_directory_execution_key_rewrap_operations(" +
        "tenant_id, operation_id, target_wrapping_key_id, status, last_key_id, scanned_count, created_at, updated_at) " +
        "VALUES(?, ?, ?, 'in_progress', NULL, 0, ?, ?)",
        tenantId, operationId, targetWrappingKeyId, now, now,
      );
      return sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).one();
    });
    if (prepared.status === "completed") {
      return {
        tenantId, operationId, targetWrappingKeyId, tenantComplete: true,
        replay: true, processedThisBatch: 0, scannedCount: prepared.scanned_count,
        lastKeyId: prepared.last_key_id,
      };
    }

    let processedThisBatch = 0;
    while (processedThisBatch < batchSize) {
      const operation = sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).toArray()[0];
      if (!operation || operation.status !== "in_progress" ||
          operation.target_wrapping_key_id !== targetWrappingKeyId) {
        throw fail("EXECUTION_KEY_REWRAP_CONFLICT", "The rewrap operation changed before the next batch item.");
      }
      const row = sql.exec(
        "SELECT key_id, public_key, envelope_json FROM tenant_directory_execution_signing_keys " +
        "WHERE tenant_id=? AND envelope_json IS NOT NULL AND (? IS NULL OR key_id > ?) " +
        "ORDER BY key_id LIMIT 1",
        tenantId, operation.last_key_id, operation.last_key_id,
      ).toArray()[0];
      if (!row) break;

      let envelope;
      try {
        envelope = JSON.parse(row.envelope_json);
        if (!envelope || canonicalJson(envelope) !== row.envelope_json ||
            envelope.tenantId !== tenantId || envelope.keyId !== row.key_id ||
            envelope.publicKey !== row.public_key || typeof envelope.wrappingKeyId !== "string") {
          throw new TypeError("Persisted envelope metadata mismatch.");
        }
      } catch {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "A persisted signing-key envelope is malformed or mismatched.");
      }

      let nextEnvelope = envelope;
      if (envelope.wrappingKeyId !== targetWrappingKeyId) {
        const messageDigest = await sha256Canonical(envelope);
        const requestDigest = await sha256Canonical({
          tenantId, keyId: row.key_id, targetWrappingKeyId, messageDigest,
        });
        const assertion = await createTenantDirectorySignerAssertion(authKeySet, authKid, {
          operation: "rewrapExecutionKey",
          tenantId,
          keyId: row.key_id,
          projectId: null,
          taskId: null,
          startReservationId: null,
          requestDigest,
          messageDigest,
          nowMs: Date.now(),
        }, this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY);
        let response;
        try {
          response = await signer.fetch(new Request("https://admission-signer.internal/internal/v1/rewrap", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tenantId, keyId: row.key_id, targetWrappingKeyId,
              envelope, requestDigest, assertion,
            }),
          }));
        } catch {
          throw fail("EXECUTION_KEY_REWRAP_UNAVAILABLE", "The Admission Signer could not be reached during envelope rewrap.");
        }
        let result;
        try { result = await response.json(); } catch { result = null; }
        if (!response.ok) {
          const code = result?.error?.code === "WRAPPING_KEY_RETIRED"
            ? "WRAPPING_KEY_RETIRED"
            : "EXECUTION_KEY_REWRAP_UNAVAILABLE";
          throw fail(code, "The Admission Signer rejected a signing-key envelope rewrap.");
        }
        nextEnvelope = result?.envelope;
        if (result?.rewrapped !== true || !nextEnvelope ||
            nextEnvelope.version !== 1 || nextEnvelope.tenantId !== tenantId ||
            nextEnvelope.keyId !== row.key_id || nextEnvelope.publicKey !== row.public_key ||
            nextEnvelope.wrappingKeyId !== targetWrappingKeyId) {
          throw fail("EXECUTION_KEY_REWRAP_INVALID", "The Admission Signer returned an invalid rewrapped envelope.");
        }
        try {
          base64ToBytes(nextEnvelope.publicKey, 32, 32).fill(0);
          base64ToBytes(nextEnvelope.kdfSalt, 32, 32).fill(0);
          base64ToBytes(nextEnvelope.iv, 12, 12).fill(0);
          base64ToBytes(nextEnvelope.wrappedPrivateKey, null, 4096).fill(0);
        } catch {
          throw fail("EXECUTION_KEY_REWRAP_INVALID", "The Admission Signer returned malformed envelope material.");
        }
      }

      const nextEnvelopeJson = canonicalJson(nextEnvelope);
      const committedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        const currentOperation = sql.exec(
          "SELECT * FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
          tenantId, operationId,
        ).toArray()[0];
        if (!currentOperation || currentOperation.status !== "in_progress" ||
            currentOperation.last_key_id !== operation.last_key_id ||
            currentOperation.scanned_count !== operation.scanned_count) {
          throw fail("EXECUTION_KEY_REWRAP_CONFLICT", "The rewrap cursor changed concurrently; retry the same operation ID.");
        }
        const currentKey = sql.exec(
          "SELECT envelope_json FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
          tenantId, row.key_id,
        ).toArray()[0];
        if (!currentKey || currentKey.envelope_json !== row.envelope_json) {
          throw fail("EXECUTION_KEY_REWRAP_CONFLICT", "The signing-key envelope changed concurrently; retry the same operation ID.");
        }
        if (nextEnvelopeJson !== row.envelope_json) {
          sql.exec(
            "UPDATE tenant_directory_execution_signing_keys SET envelope_json=?, updated_at=? WHERE tenant_id=? AND key_id=?",
            nextEnvelopeJson, committedAt, tenantId, row.key_id,
          );
        }
        sql.exec(
          "UPDATE tenant_directory_execution_key_rewrap_operations SET last_key_id=?, scanned_count=scanned_count+1, updated_at=? " +
          "WHERE tenant_id=? AND operation_id=? AND status='in_progress'",
          row.key_id, committedAt, tenantId, operationId,
        );
        this.#appendAuditEvent(
          sql, verified, "rewrapExecutionSigningKeys", tenantId, null, operationId,
          operation.scanned_count, operation.scanned_count + 1, committedAt,
          {
            operationId, targetWrappingKeyId, keyId: row.key_id,
            previousWrappingKeyId: envelope.wrappingKeyId,
            newWrappingKeyId: nextEnvelope.wrappingKeyId,
          },
        );
      });
      processedThisBatch += 1;
    }

    const finalState = this.ctx.storage.transactionSync(() => {
      const operation = sql.exec(
        "SELECT * FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).toArray()[0];
      if (!operation) throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The rewrap operation record disappeared.");
      const remaining = sql.exec(
        "SELECT key_id FROM tenant_directory_execution_signing_keys " +
        "WHERE tenant_id=? AND envelope_json IS NOT NULL AND (? IS NULL OR key_id > ?) ORDER BY key_id LIMIT 1",
        tenantId, operation.last_key_id, operation.last_key_id,
      ).toArray()[0];
      if (!remaining && operation.status === "in_progress") {
        sql.exec(
          "UPDATE tenant_directory_execution_key_rewrap_operations SET status='completed', updated_at=? " +
          "WHERE tenant_id=? AND operation_id=? AND status='in_progress'",
          Date.now(), tenantId, operationId,
        );
        this.#appendAuditEvent(
          sql, verified, "rewrapExecutionSigningKeys", tenantId, null, operationId,
          operation.scanned_count, operation.scanned_count, Date.now(),
          { operationId, targetWrappingKeyId, tenantComplete: true, scannedCount: operation.scanned_count },
        );
        return { ...operation, status: "completed" };
      }
      return operation;
    });
    return {
      tenantId, operationId, targetWrappingKeyId,
      tenantComplete: finalState.status === "completed",
      replay: false,
      processedThisBatch,
      scannedCount: finalState.scanned_count,
      lastKeyId: finalState.last_key_id,
    };
  }

  async #getOrProvisionExecutionSigningKey(tenantId) {
    const { signer, authKeySet, authKid } = this.#executionSigningService();

    const sql = this.ctx.storage.sql;
    const candidateKeyId = "exec-" + crypto.randomUUID();
    const reservation = this.ctx.storage.transactionSync(() => {
      const active = sql.exec(
        "SELECT * FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
        tenantId,
      ).toArray()[0];
      if (active) return active;

      const rewrap = sql.exec(
        "SELECT operation_id FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND status='in_progress'",
        tenantId,
      ).toArray()[0];
      if (rewrap) {
        throw fail("EXECUTION_KEY_REWRAP_IN_PROGRESS", "New signing-key provisioning is paused while this tenant's envelopes are being rewrapped.");
      }

      // A retired tenant key is an explicit trust-boundary change, not a
      // request to silently mint a replacement during an ordinary claim.
      // Rotation/revocation must be performed by an authenticated lifecycle
      // operation; until then, new Start Permits fail closed.
      const retired = sql.exec(
        "SELECT key_id, status FROM tenant_directory_execution_signing_keys " +
          "WHERE tenant_id=? AND status IN ('verify_only','revoked') ORDER BY updated_at DESC, key_id LIMIT 1",
        tenantId,
      ).toArray()[0];
      if (retired) {
        throw fail(
          "EXECUTION_START_SIGNER_UNAVAILABLE",
          "Tenant execution signing-key lifecycle requires an explicit rotation before replacement provisioning.",
        );
      }

      const provisioning = sql.exec(
        "SELECT * FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='provisioning' ORDER BY created_at, key_id LIMIT 1",
        tenantId,
      ).toArray()[0];
      if (provisioning) return provisioning;

      const now = Date.now();
      sql.exec(
        "INSERT INTO tenant_directory_execution_signing_keys(key_id, tenant_id, status, public_key, envelope_json, created_at, updated_at) " +
        "VALUES(?, ?, 'provisioning', NULL, NULL, ?, ?)",
        candidateKeyId, tenantId, now, now,
      );
      return sql.exec(
        "SELECT * FROM tenant_directory_execution_signing_keys WHERE key_id=? AND tenant_id=?",
        candidateKeyId, tenantId,
      ).one();
    });

    if (reservation.status === "active") {
      if (!reservation.public_key || !reservation.envelope_json) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The active execution signing key is incomplete.");
      }
      return reservation;
    }
    if (reservation.status !== "provisioning") {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The execution signing key has an invalid provisioning state.");
    }

    const keyId = reservation.key_id;
    const assertion = await createTenantDirectorySignerAssertion(authKeySet, authKid, {
      operation: "provisionExecutionKey",
      tenantId,
      keyId,
      projectId: null,
      taskId: null,
      startReservationId: null,
      requestDigest: null,
      messageDigest: null,
      nowMs: Date.now(),
    }, this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY);
    let response;
    try {
      response = await signer.fetch(new Request("https://admission-signer.internal/internal/v1/tenant-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId, keyId, assertion }),
      }));
    } catch {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The tenant execution signer could not be reached.");
    }
    if (!response.ok) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The tenant execution signer rejected key provisioning.");
    }

    const envelope = await this.#parseExecutionKeyEnvelope(
      response, tenantId, keyId, "The tenant execution signer returned an invalid key envelope.",
    );

    const envelopeJson = canonicalJson(envelope);
    const now = Date.now();
    const activeRecord = this.ctx.storage.transactionSync(() => {
      const current = sql.exec(
        "SELECT * FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, keyId,
      ).toArray()[0];
      if (!current) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The execution signing-key reservation disappeared.");
      }
      if (current.status === "active") return current;
      if (current.status !== "provisioning") {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The execution signing key changed during provisioning.");
      }
      sql.exec(
        "UPDATE tenant_directory_execution_signing_keys SET status='active', public_key=?, envelope_json=?, updated_at=? " +
        "WHERE tenant_id=? AND key_id=? AND status='provisioning'",
        envelope.publicKey, envelopeJson, now, tenantId, keyId,
      );
      return sql.exec(
        "SELECT * FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
        tenantId,
      ).toArray()[0] ?? null;
    });
    if (!activeRecord || !activeRecord.public_key || !activeRecord.envelope_json) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "The execution signing key was not activated.");
    }
    return activeRecord;
  }

  async #signTenantPermit({ reservation, keyRecord, claims, permitType }) {
    const isRenewal = permitType === "lease-renewal";
    if (!isRenewal && permitType !== "execution-start") {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Unsupported execution Permit type.");
    }
    const failureCode = isRenewal
      ? "LEASE_RENEWAL_SIGNER_UNAVAILABLE"
      : "EXECUTION_START_SIGNER_UNAVAILABLE";
    const permitName = isRenewal ? "Lease-renewal Permit" : "Start Permit";
    const requestReservationScope = isRenewal
      ? { leaseRenewalReservationId: reservation.leaseRenewalReservationId }
      : { startReservationId: reservation.startReservationId };
    const assertionReservationScope = isRenewal
      ? { startReservationId: null, leaseRenewalReservationId: reservation.leaseRenewalReservationId }
      : { startReservationId: reservation.startReservationId };
    const requestDigest = reservation.requestDigest;
    const signingInput = (isRenewal ? "lrp1." : "esp1.") + keyRecord.key_id + "." +
      encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const messageBytes = new TextEncoder().encode(signingInput);
    const messageDigest = await sha256Text(signingInput);

    const authKeySet = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS;
    const authKid = this.env?.TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID;
    const signer = this.env?.ADMISSION_SIGNER;
    if (!signer || typeof signer.fetch !== "function" ||
        typeof authKeySet !== "string" || !authKid) {
      messageBytes.fill(0);
      throw fail(failureCode, "The tenant execution signer is not configured.");
    }

    const assertion = await createTenantDirectorySignerAssertion(authKeySet, authKid, {
      operation: isRenewal ? "signLeaseRenewalPermit" : "signExecutionPermit",
      tenantId: reservation.tenantId,
      keyId: keyRecord.key_id,
      projectId: reservation.projectId,
      taskId: reservation.taskId,
      ...assertionReservationScope,
      requestDigest,
      messageDigest,
      nowMs: Date.now(),
    }, this.env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY);

    let response;
    try {
      const envelope = JSON.parse(keyRecord.envelope_json);
      response = await signer.fetch(new Request("https://admission-signer.internal/internal/v1/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...envelope,
          tenantId: reservation.tenantId,
          projectId: reservation.projectId,
          taskId: reservation.taskId,
          ...requestReservationScope,
          requestDigest,
          message: bytesToBase64(messageBytes),
          assertion,
        }),
      }));
    } catch {
      messageBytes.fill(0);
      throw fail(failureCode, "The tenant execution signer could not sign the " + permitName + ".");
    }
    if (!response.ok) {
      messageBytes.fill(0);
      throw fail(failureCode, "The tenant execution signer rejected the " + permitName + ".");
    }

    let signed;
    try {
      signed = await response.json();
    } catch {
      messageBytes.fill(0);
      throw fail(failureCode, "The tenant execution signer returned malformed permit data.");
    }
    messageBytes.fill(0);
    if (signed?.keyId !== keyRecord.key_id || signed?.algorithm !== "Ed25519" ||
        typeof signed?.signature !== "string") {
      throw fail(failureCode, "The tenant execution signer returned an invalid signature record.");
    }

    const signatureBytes = base64ToBytes(signed.signature, 64, 128);
    const signature = encodeBase64Url(signatureBytes);
    const publicKeyBytes = base64ToBytes(keyRecord.public_key, 32, 32);
    try {
      const publicKey = await crypto.subtle.importKey("raw", publicKeyBytes, ED25519, false, ["verify"]);
      const signatureValid = await crypto.subtle.verify(
        ED25519, publicKey, signatureBytes, new TextEncoder().encode(signingInput),
      );
      if (!signatureValid) {
        throw fail(failureCode, "The " + permitName + " signature does not match the tenant public key.");
      }
    } finally {
      signatureBytes.fill(0);
      publicKeyBytes.fill(0);
    }

    return {
      token: signingInput + "." + signature,
      keyId: keyRecord.key_id,
      algorithm: "Ed25519",
      status: keyRecord.status,
      publicKey: keyRecord.public_key,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      jti: claims.jti,
      requestDigest,
    };
  }

  async #issueExecutionStartPermit(reservation) {
    const keyRecord = await this.#getOrProvisionExecutionSigningKey(reservation.tenantId);
    if (keyRecord.status !== "active" || keyRecord.tenant_id !== reservation.tenantId) {
      throw fail("EXECUTION_START_SIGNER_UNAVAILABLE", "No active tenant execution signing key is available.");
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + START_PERMIT_LIFETIME_SECONDS;
    const jti = "esp-" + crypto.randomUUID();
    const claims = {
      v: 1,
      iss: START_PERMIT_ISSUER,
      aud: START_PERMIT_AUDIENCE,
      sub: reservation.principalId,
      tenantId: reservation.tenantId,
      projectId: reservation.projectId,
      taskId: reservation.taskId,
      taskDigest: reservation.taskDigest,
      admissionId: reservation.admissionId,
      admissionReceiptJti: reservation.admissionReceiptJti,
      membershipId: reservation.membershipId,
      membershipVersion: reservation.membershipVersion,
      policyScopeEpoch: reservation.policyScopeEpoch,
      policyRuleVersion: reservation.policyRuleVersion,
      policyDecisionId: reservation.policyDecisionId,
      policyRuleResourceDigest: reservation.policyRuleResourceDigest,
      action: reservation.action,
      resourceDigest: reservation.resourceDigest,
      taskVersion: reservation.taskVersion,
      taskState: reservation.taskState,
      executorId: reservation.executorId,
      startReservationId: reservation.startReservationId,
      leaseGeneration: reservation.leaseGeneration,
      requestDigest: reservation.requestDigest,
      claimOperationId: reservation.claimOperationId,
      iat: issuedAt,
      exp: expiresAt,
      jti,
    };
    const signed = await this.#signTenantPermit({
      reservation,
      keyRecord,
      claims,
      permitType: "execution-start",
    });

    // The signer RPC is an asynchronous boundary. A rotation or revocation
    // may commit while it is in flight, so never return a Permit using the
    // stale active-key snapshot captured before the RPC.
    const stillActive = this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql.exec(
        "SELECT status, public_key, envelope_json FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        reservation.tenantId, keyRecord.key_id,
      ).toArray()[0];
      return Boolean(
        current &&
        current.status === "active" &&
        current.public_key === keyRecord.public_key &&
        current.envelope_json === keyRecord.envelope_json
      );
    });
    if (!stillActive) {
      throw fail(
        "EXECUTION_START_SIGNER_UNAVAILABLE",
        "The tenant execution signing key was retired while the Start Permit was being signed.",
      );
    }

    if (Math.floor(Date.now() / 1000) >= expiresAt) {
      throw fail("EXECUTION_START_PERMIT_EXPIRED", "The Start Permit expired before it could be returned.");
    }
    return signed;
  }

  async #issueLeaseRenewalPermit(reservation) {
    const initial = this.ctx.storage.transactionSync(() => this.ctx.storage.sql.exec(
      "SELECT request_digest, expires_at FROM tenant_directory_lease_renewal_reservations " +
      "WHERE lease_renewal_reservation_id=?",
      reservation.leaseRenewalReservationId,
    ).toArray()[0] ?? null);
    if (!initial || initial.request_digest !== reservation.requestDigest ||
        initial.expires_at <= Date.now()) {
      throw fail("LEASE_RENEWAL_RESERVATION_EXPIRED", "The immutable Lease-renewal reservation is missing or expired.");
    }

    const keyRecord = await this.#getOrProvisionExecutionSigningKey(reservation.tenantId);
    if (keyRecord.status !== "active" || keyRecord.tenant_id !== reservation.tenantId) {
      throw fail("LEASE_RENEWAL_SIGNER_UNAVAILABLE", "No active tenant execution signing key is available.");
    }

    // Permit claims are immutable parts of the reservation snapshot.
    // Exact retries must reproduce the same signed token byte-for-byte.
    const issuedAt = Math.floor(reservation.createdAt / 1000);
    const expiresAt = Math.min(
      issuedAt + START_PERMIT_LIFETIME_SECONDS,
      Math.floor(reservation.expiresAt / 1000),
    );
    if (expiresAt <= issuedAt) {
      throw fail("LEASE_RENEWAL_RESERVATION_EXPIRED", "The Lease-renewal reservation expired before permit issuance.");
    }
    // One immutable reservation has one stable one-time JTI. Re-signing the
    // exact reservation after a lost response must not create another consumable
    // permit identity for the same authorization decision.
    const jti = "lrp-" + await sha256Canonical({
      leaseRenewalReservationId: reservation.leaseRenewalReservationId,
      requestDigest: reservation.requestDigest,
    });
    const claims = {
      v: 1,
      iss: START_PERMIT_ISSUER,
      aud: START_PERMIT_AUDIENCE,
      sub: reservation.principalId,
      tenantId: reservation.tenantId,
      projectId: reservation.projectId,
      taskId: reservation.taskId,
      taskDigest: reservation.taskDigest,
      membershipId: reservation.membershipId,
      membershipVersion: reservation.membershipVersion,
      workerId: reservation.workerId,
      action: reservation.action,
      taskVersion: reservation.taskVersion,
      taskState: reservation.taskState,
      leaseWorkerId: reservation.leaseWorkerId,
      leaseGeneration: reservation.leaseGeneration,
      leaseUntil: reservation.leaseUntil,
      leaseMs: reservation.leaseMs,
      renewalOperationId: reservation.renewalOperationId,
      leaseRenewalReservationId: reservation.leaseRenewalReservationId,
      requestDigest: reservation.requestDigest,
      iat: issuedAt,
      exp: expiresAt,
      jti,
    };
    const signed = await this.#signTenantPermit({
      reservation,
      keyRecord,
      claims,
      permitType: "lease-renewal",
    });

    // The signer RPC is an asynchronous boundary. Confirm both the key snapshot
    // and immutable reservation are still current, without re-reading membership:
    // a reserve-first authorization survives a later revocation.
    const stillCurrent = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const currentKey = sql.exec(
        "SELECT status, public_key, envelope_json FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        reservation.tenantId, keyRecord.key_id,
      ).toArray()[0];
      const currentReservation = sql.exec(
        "SELECT request_digest, expires_at FROM tenant_directory_lease_renewal_reservations " +
        "WHERE lease_renewal_reservation_id=?",
        reservation.leaseRenewalReservationId,
      ).toArray()[0];
      return Boolean(
        currentKey &&
        currentKey.status === "active" &&
        currentKey.public_key === keyRecord.public_key &&
        currentKey.envelope_json === keyRecord.envelope_json &&
        currentReservation &&
        currentReservation.request_digest === reservation.requestDigest &&
        currentReservation.expires_at === reservation.expiresAt &&
        currentReservation.expires_at > Date.now()
      );
    });
    if (!stillCurrent) {
      throw fail("LEASE_RENEWAL_RESERVATION_EXPIRED", "The Lease-renewal reservation or signing key changed while the permit was being signed.");
    }
    if (Math.floor(Date.now() / 1000) >= expiresAt) {
      throw fail("LEASE_RENEWAL_PERMIT_EXPIRED", "The Lease-renewal Permit expired before it could be returned.");
    }
    return signed;
  }

  async reserveExecutionStart(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const projectId = identifier(input?.projectId, "projectId");
    const principalId = identifier(input?.principalId, "principalId");
    const taskId = identifier(input?.taskId, "taskId");
    const startReservationId = identifier(input?.startReservationId, "startReservationId");
    const claimOperationId = identifier(input?.claimOperationId, "claimOperationId");
    const admissionId = identifier(input?.admissionId, "admissionId");
    const admissionReceiptJti = identifier(input?.admissionReceiptJti, "admissionReceiptJti");
    const membershipId = identifier(input?.membershipId, "membershipId");
    const executorId = identifier(input?.executorId, "executorId");
    const action = requiredString(input?.action, "action", 128);
    const policyDecisionId = identifier(input?.policyDecisionId, "policyDecisionId");
    const taskDigest = input?.taskDigest;
    const resourceDigest = input?.resourceDigest;
    const policyRuleResourceDigest = input?.policyRuleResourceDigest;
    if (!SHA256.test(taskDigest ?? "") || !SHA256.test(resourceDigest ?? "") ||
        (policyRuleResourceDigest !== "*" && policyRuleResourceDigest !== resourceDigest)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Task and resource digests or selected policy scope are invalid.");
    }
    const positive = (value, field) => {
      if (!Number.isSafeInteger(value) || value < 1) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " must be a positive safe integer.");
      return value;
    };
    const nonNegative = (value, field) => {
      if (!Number.isSafeInteger(value) || value < 0) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " must be a non-negative safe integer.");
      return value;
    };
    const membershipVersion = positive(input?.membershipVersion, "membershipVersion");
    const policyScopeEpoch = nonNegative(input?.policyScopeEpoch, "policyScopeEpoch");
    const policyRuleVersion = positive(input?.policyRuleVersion, "policyRuleVersion");
    const taskVersion = positive(input?.taskVersion, "taskVersion");
    const leaseGeneration = positive(input?.leaseGeneration, "leaseGeneration");
    const taskState = input?.taskState;
    if (!["SCHEDULED", "RUNNING", "VERIFYING"].includes(taskState)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Task state is not eligible for execution start.");
    }

    const request = {
      tenantId, projectId, principalId, taskId, taskDigest,
      admissionId, admissionReceiptJti, membershipId, membershipVersion,
      policyScopeEpoch, policyRuleVersion, policyDecisionId,
      policyRuleResourceDigest, action, resourceDigest,
      taskVersion, taskState, executorId, leaseGeneration, startReservationId, claimOperationId,
    };
    const requestDigest = await sha256Canonical(request);

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        input?.assertion,
        {
          subject: "orchestrator-ledger",
          role: "agent",
          operation: "reserveExecutionStart",
          tenantId,
          projectId,
          taskId,
          requestDigest,
          nowMs: Date.now(),
        },
      );
    } catch {
      return { reserved: false, reason: "AUTHENTICATED_LEDGER_REQUIRED" };
    }
    const reservation = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const commitTime = Date.now();
      if (verifiedAssertion.expiresAt <= Math.floor(commitTime / 1000)) {
        return { reserved: false, reason: "AUTHENTICATED_LEDGER_REQUIRED" };
      }

      // Exact replay is resolved before current-policy reads. Once the immutable
      // reservation committed, later revocation does not retroactively erase it.
      const existing = sql.exec(
        "SELECT * FROM tenant_directory_execution_start_reservations WHERE start_reservation_id=?",
        startReservationId,
      ).toArray()[0];
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          return { reserved: false, conflict: true, reason: "START_RESERVATION_CONFLICT" };
        }
        return {
          reserved: true,
          replay: true,
          startReservationId,
          claimOperationId,
          requestDigest,
          tenantId,
          projectId,
          principalId,
          taskId,
          admissionId,
          admissionReceiptJti,
          taskDigest,
          executorId,
          taskVersion,
          taskState,
          leaseGeneration,
          membershipId,
          membershipVersion,
          policyScopeEpoch,
          policyRuleVersion,
          policyDecisionId,
          policyRuleResourceDigest,
          action,
          resourceDigest,
          createdAt: existing.created_at,
        };
      }

      const operationOwner = sql.exec(
        "SELECT start_reservation_id, request_digest FROM tenant_directory_execution_start_reservations " +
        "WHERE tenant_id=? AND project_id=? AND claim_operation_id=?",
        tenantId, projectId, claimOperationId,
      ).toArray()[0];
      if (operationOwner &&
          (operationOwner.request_digest !== requestDigest || operationOwner.start_reservation_id !== startReservationId)) {
        return { reserved: false, conflict: true, reason: "CLAIM_OPERATION_CONFLICT" };
      }

      const generationOwner = sql.exec(
        "SELECT start_reservation_id FROM tenant_directory_execution_start_reservations " +
        "WHERE tenant_id=? AND project_id=? AND task_id=? AND lease_generation=?",
        tenantId, projectId, taskId, leaseGeneration,
      ).toArray()[0];
      if (generationOwner) {
        return { reserved: false, conflict: true, reason: "START_RESERVATION_CONFLICT" };
      }

      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId,
      ).toArray()[0];
      if (!membership || membership.status !== "active" ||
          membership.membership_id !== membershipId || membership.version !== membershipVersion) {
        return { reserved: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
      }

      const epochRow = sql.exec(
        "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, projectId, principalId, action,
      ).toArray()[0];
      const hasPolicyHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, projectId, principalId, action,
      ).toArray()[0];
      if (!epochRow && hasPolicyHistory) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "A policy scope with persisted rules is missing its monotonic epoch.");
      }
      const currentEpoch = epochRow ? Number(epochRow.epoch) : 0;
      if (!Number.isSafeInteger(currentEpoch) || currentEpoch !== policyScopeEpoch) {
        return { reserved: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
      }

      // Match the exact-resource-before-wildcard precedence used by
      // authorizeProjectAction(). A different active rule is never substituted.
      const rule = sql.exec(
        "SELECT effect, decision_id, version, resource_digest FROM tenant_project_policy_rules " +
        "WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND status='active' " +
        "AND resource_digest IN (?, '*') ORDER BY CASE WHEN resource_digest=? THEN 0 ELSE 1 END LIMIT 1",
        tenantId, projectId, principalId, action, resourceDigest, resourceDigest,
      ).toArray()[0];
      if (!rule || rule.effect !== "allow" ||
          rule.version !== policyRuleVersion ||
          rule.decision_id !== policyDecisionId ||
          rule.resource_digest !== policyRuleResourceDigest) {
        return { reserved: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
      }

      sql.exec(
        "INSERT INTO tenant_directory_execution_start_reservations (" +
        "start_reservation_id, request_digest, tenant_id, project_id, principal_id, task_id, task_digest, " +
        "admission_id, admission_receipt_jti, membership_id, membership_version, policy_scope_epoch, " +
        "policy_rule_version, policy_decision_id, policy_rule_resource_digest, action, resource_digest, " +
        "task_version, task_state, executor_id, lease_generation, created_at, claim_operation_id" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        startReservationId, requestDigest, tenantId, projectId, principalId, taskId, taskDigest,
        admissionId, admissionReceiptJti, membershipId, membershipVersion, policyScopeEpoch,
        policyRuleVersion, policyDecisionId, policyRuleResourceDigest, action, resourceDigest,
        taskVersion, taskState, executorId, leaseGeneration, commitTime, claimOperationId,
      );
      // The immutable row and its audit record share this Directory transaction.
      const auditEventId = this.#appendAuditEvent(
        sql,
        { subject: verifiedAssertion.subject, targetDigest: requestDigest },
        "reserveExecutionStart",
        tenantId,
        projectId,
        startReservationId,
        null,
        leaseGeneration,
        commitTime,
        { startReservationId, claimOperationId, requestDigest, taskId, executorId, leaseGeneration, admissionId },
      );
      return {
        reserved: true,
        replay: false,
        startReservationId,
        claimOperationId,
        requestDigest,
        tenantId,
        projectId,
        principalId,
        taskId,
        admissionId,
        admissionReceiptJti,
        taskDigest,
        executorId,
        taskVersion,
        taskState,
        leaseGeneration,
        membershipId,
        membershipVersion,
        policyScopeEpoch,
        policyRuleVersion,
        policyDecisionId,
        policyRuleResourceDigest,
        action,
        resourceDigest,
        createdAt: commitTime,
        auditEventId,
      };
    });
    if (!reservation.reserved) return reservation;

    try {
      const permit = await this.#issueExecutionStartPermit(reservation);
      return {
        ...reservation,
        permitIssued: true,
        startPermit: permit.token,
        startPermitKey: {
          keyId: permit.keyId,
          algorithm: permit.algorithm,
          status: permit.status,
          publicKey: permit.publicKey,
        },
        startPermitIssuedAt: permit.issuedAt,
        startPermitExpiresAt: permit.expiresAt,
        startPermitJti: permit.jti,
      };
    } catch (error) {
      // The immutable Directory reservation has committed. A missing Permit must
      // never authorize Ledger Lease creation; retry the same reservation ID.
      return {
        ...reservation,
        permitIssued: false,
        startPermit: null,
        permitErrorCode: error?.code === "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED"
          ? "EXECUTION_START_SIGNER_UNAVAILABLE"
          : (typeof error?.code === "string" ? error.code : "EXECUTION_START_SIGNER_UNAVAILABLE"),
      };
    }
  }

  async reserveLeaseRenewal(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const projectId = identifier(input?.projectId, "projectId");
    const taskId = identifier(input?.taskId, "taskId");
    const principalId = identifier(input?.principalId, "principalId");
    const membershipId = identifier(input?.membershipId, "membershipId");
    const workerId = identifier(input?.workerId, "workerId");
    const leaseWorkerId = identifier(input?.leaseWorkerId, "leaseWorkerId");
    const leaseRenewalReservationId = identifier(input?.leaseRenewalReservationId, "leaseRenewalReservationId");
    const renewalOperationId = identifier(input?.renewalOperationId, "renewalOperationId");
    const action = requiredString(input?.action, "action", 128);
    const taskDigest = input?.taskDigest;
    if (!SHA256.test(taskDigest ?? "")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "taskDigest must be a SHA-256 digest.");
    }
    const positive = (value, field) => {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " must be a positive safe integer.");
      }
      return value;
    };
    const membershipVersion = positive(input?.membershipVersion, "membershipVersion");
    const taskVersion = positive(input?.taskVersion, "taskVersion");
    const leaseGeneration = positive(input?.leaseGeneration, "leaseGeneration");
    const leaseUntil = positive(input?.leaseUntil, "leaseUntil");
    const leaseMs = positive(input?.leaseMs, "leaseMs");
    if (leaseMs > MAX_LEASE_RENEWAL_MS) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "leaseMs exceeds the configured maximum.");
    }
    const taskState = input?.taskState;
    if (!["SCHEDULED", "RUNNING", "VERIFYING"].includes(taskState)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Task state is not eligible for Lease renewal.");
    }
    if (workerId !== leaseWorkerId) {
      return { reserved: false, reason: "LEASE_RENEWAL_SNAPSHOT_MISMATCH" };
    }

    const request = {
      tenantId,
      projectId,
      taskId,
      principalId,
      membershipId,
      membershipVersion,
      workerId,
      action,
      taskDigest,
      taskVersion,
      taskState,
      leaseWorkerId,
      leaseGeneration,
      leaseUntil,
      leaseMs,
      renewalOperationId,
      leaseRenewalReservationId,
    };
    const expectedInputKeys = [...Object.keys(request), "assertion", "requestDigest"].sort(compareCodeUnits);
    const actualInputKeys = Object.keys(input ?? {}).sort(compareCodeUnits);
    if (actualInputKeys.length !== expectedInputKeys.length ||
        actualInputKeys.some((key, index) => key !== expectedInputKeys[index])) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Lease-renewal reservation contains unknown or missing fields.");
    }
    const requestDigest = await sha256Canonical(request);
    if (input.requestDigest !== requestDigest) {
      return { reserved: false, reason: "LEASE_RENEWAL_REQUEST_DIGEST_MISMATCH" };
    }

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        input.assertion,
        {
          subject: "orchestrator-ledger",
          role: "agent",
          operation: "reserveLeaseRenewal",
          tenantId,
          projectId,
          taskId,
          requestDigest,
          leaseRenewalReservationId,
          nowMs: Date.now(),
        },
      );
    } catch {
      return { reserved: false, reason: "AUTHENTICATED_LEDGER_REQUIRED" };
    }

    const reservation = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const commitTime = Date.now();
      if (verifiedAssertion.expiresAt <= Math.floor(commitTime / 1000)) {
        return { reserved: false, reason: "AUTHENTICATED_LEDGER_REQUIRED" };
      }

      // Exact replay precedes the current membership read: a reservation that
      // won the Directory transaction remains recoverable after later revocation.
      const existing = sql.exec(
        "SELECT * FROM tenant_directory_lease_renewal_reservations WHERE lease_renewal_reservation_id=?",
        leaseRenewalReservationId,
      ).toArray()[0];
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          return { reserved: false, conflict: true, reason: "LEASE_RENEWAL_RESERVATION_CONFLICT" };
        }
        if (existing.expires_at <= commitTime) {
          return { reserved: false, replay: true, reason: "LEASE_RENEWAL_RESERVATION_EXPIRED" };
        }
        return {
          reserved: true,
          replay: true,
          leaseRenewalReservationId: existing.lease_renewal_reservation_id,
          renewalOperationId: existing.renewal_operation_id,
          requestDigest: existing.request_digest,
          tenantId: existing.tenant_id,
          projectId: existing.project_id,
          taskId: existing.task_id,
          principalId: existing.principal_id,
          membershipId: existing.membership_id,
          membershipVersion: existing.membership_version,
          workerId: existing.worker_id,
          action: existing.action,
          taskDigest: existing.task_digest,
          taskVersion: existing.task_version,
          taskState: existing.task_state,
          leaseWorkerId: existing.lease_worker_id,
          leaseGeneration: existing.lease_generation,
          leaseUntil: existing.lease_until,
          leaseMs: existing.lease_ms,
          createdAt: existing.created_at,
          expiresAt: existing.expires_at,
          auditEventId: existing.audit_event_id,
        };
      }

      const operationOwner = sql.exec(
        "SELECT lease_renewal_reservation_id, request_digest FROM tenant_directory_lease_renewal_reservations " +
        "WHERE tenant_id=? AND project_id=? AND renewal_operation_id=?",
        tenantId,
        projectId,
        renewalOperationId,
      ).toArray()[0];
      if (operationOwner) {
        return { reserved: false, conflict: true, reason: "LEASE_RENEWAL_OPERATION_CONFLICT" };
      }

      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId,
        principalId,
      ).toArray()[0];
      if (!membership || membership.status !== "active" ||
          membership.membership_id !== membershipId ||
          membership.version !== membershipVersion) {
        return { reserved: false, reason: "LEASE_RENEWAL_AUTHORIZATION_STALE" };
      }
      if (leaseUntil <= commitTime || leaseUntil > commitTime + MAX_LEASE_RENEWAL_MS) {
        return { reserved: false, reason: "LEASE_RENEWAL_SNAPSHOT_EXPIRED" };
      }

      const createdAt = commitTime;
      const expiresAt = createdAt + LEASE_RENEWAL_RESERVATION_TTL_MS;
      const auditTarget = {
        leaseRenewalReservationId,
        renewalOperationId,
        taskId,
        workerId,
        leaseGeneration,
        leaseUntil,
        leaseMs,
      };
      const auditEventId = this.#appendAuditEvent(
        sql,
        { subject: "orchestrator-ledger", targetDigest: requestDigest },
        "reserveLeaseRenewal",
        tenantId,
        projectId,
        auditTarget,
        membershipVersion,
        membershipVersion,
        createdAt,
        { ...request, requestDigest, expiresAt },
      );
      sql.exec(
        "INSERT INTO tenant_directory_lease_renewal_reservations (" +
        "lease_renewal_reservation_id, request_digest, tenant_id, project_id, task_id, principal_id, " +
        "membership_id, membership_version, worker_id, action, task_digest, task_version, task_state, " +
        "lease_worker_id, lease_generation, lease_until, lease_ms, renewal_operation_id, " +
        "created_at, expires_at, audit_event_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        leaseRenewalReservationId, requestDigest, tenantId, projectId, taskId, principalId,
        membershipId, membershipVersion, workerId, action, taskDigest, taskVersion, taskState,
        leaseWorkerId, leaseGeneration, leaseUntil, leaseMs, renewalOperationId,
        createdAt, expiresAt, auditEventId,
      );
      return {
        reserved: true,
        replay: false,
        ...request,
        requestDigest,
        createdAt,
        expiresAt,
        auditEventId,
      };
    });
    if (!reservation.reserved) return reservation;

    try {
      const permit = await this.#issueLeaseRenewalPermit(reservation);
      return {
        ...reservation,
        permitIssued: true,
        leaseRenewalPermit: permit.token,
        leaseRenewalPermitKey: {
          keyId: permit.keyId,
          algorithm: permit.algorithm,
          status: permit.status,
          publicKey: permit.publicKey,
        },
        leaseRenewalPermitIssuedAt: permit.issuedAt,
        leaseRenewalPermitExpiresAt: permit.expiresAt,
        leaseRenewalPermitJti: permit.jti,
      };
    } catch (error) {
      return {
        ...reservation,
        permitIssued: false,
        leaseRenewalPermit: null,
        permitErrorCode: error?.code === "LEASE_RENEWAL_RESERVATION_EXPIRED" ||
          error?.code === "LEASE_RENEWAL_PERMIT_EXPIRED"
          ? error.code
          : "LEASE_RENEWAL_SIGNER_UNAVAILABLE",
      };
    }
  }

  authorizeProjectAction(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const projectId = identifier(input?.projectId, "projectId");
    const action = requiredString(input?.action, "action", 128);
    const resourceDigest = input?.resourceDigest;
    if (!SHA256.test(resourceDigest ?? "")) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest.");
    const expectedMembershipVersion = input?.expectedMembershipVersion;
    if (!Number.isSafeInteger(expectedMembershipVersion) || expectedMembershipVersion < 1) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedMembershipVersion must be a positive safe integer.");
    }

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).toArray()[0];
      const epochRow = sql.exec(
        "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      const hasPolicyHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      if (!epochRow && hasPolicyHistory) {
        throw fail(
          "TENANT_DIRECTORY_SCHEMA_CORRUPT",
          "A policy scope with persisted rules is missing its monotonic epoch."
        );
      }
      const numericEpoch = epochRow ? Number(epochRow.epoch) : 0;
      if (!Number.isSafeInteger(numericEpoch) || (epochRow ? numericEpoch < 1 : numericEpoch !== 0)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The tenant policy scope epoch is invalid.");
      }
      const membershipVersion = membership ? Number(membership.version) : null;
      if (membership && (!Number.isSafeInteger(membershipVersion) || membershipVersion < 1)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted membership version is invalid.");
      }
      const snapshot = {
        membershipId: membership?.membership_id ?? null,
        membershipVersion,
        policyScopeEpoch: numericEpoch,
      };

      if (!membership || membership.status !== "active") {
        return defaultDeny({
          principalId, tenantId, projectId, action, resourceDigest, ...snapshot,
        });
      }
      if (Number(membership.version) !== expectedMembershipVersion) {
        throw fail(
          "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE",
          "Tenant membership changed after its context was resolved."
        );
      }

      const rule = sql.exec(
        "SELECT effect, policy_version, decision_id, version, resource_digest FROM tenant_project_policy_rules " +
        "WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND status='active' " +
        "AND resource_digest IN (?, '*') ORDER BY CASE WHEN resource_digest=? THEN 0 ELSE 1 END LIMIT 1",
        tenantId, projectId, principalId, action, resourceDigest, resourceDigest
      ).toArray()[0];
      if (!rule) {
        return defaultDeny({
          principalId, tenantId, projectId, action, resourceDigest, ...snapshot,
        });
      }
      const policyRuleVersion = Number(rule.version);
      if (!Number.isSafeInteger(policyRuleVersion) || policyRuleVersion < 1) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted policy-rule version is invalid.");
      }
      return {
        principalId, tenantId, projectId, action, resourceDigest,
        ...snapshot,
        effect: rule.effect,
        decisionId: rule.decision_id,
        policyVersion: rule.policy_version,
        policyRuleVersion,
        policyRuleResourceDigest: rule.resource_digest,
      };
    });
  }


  async issueTaskAdmissionGrant(input) {
    const principalId = identifier(input?.principalId, "principalId");
    if (!/^oidc:v1:[a-f0-9]{64}$/.test(principalId)) {
      throw fail("TASK_ADMISSION_HUMAN_PRINCIPAL_REQUIRED", "A verified OIDC human Principal is required.");
    }
    const tenantId = identifier(input?.tenantId, "tenantId");
    if (Object.prototype.hasOwnProperty.call(input, "now")) {
      throw fail("TENANT_DIRECTORY_CALLER_TIMESTAMP_FORBIDDEN", "Grant time is derived from the Tenant Directory clock.");
    }
    const nowMs = Date.now();
    const now = timestamp(nowMs);
    const task = input?.task;
    if (!task || typeof task !== "object" || Array.isArray(task)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "task must be a Task projection.");
    }
    let taskDigest;
    let idempotencyKeyDigest;
    try {
      taskDigest = await taskAdmissionDigest(task);
      idempotencyKeyDigest = await admissionTextDigest(input?.idempotencyKey);
    } catch {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Task or idempotency binding is invalid.");
    }
    const taskTenantId = identifier(task.tenantId, "task.tenantId");
    const projectId = identifier(task.projectId, "task.projectId");
    const taskId = identifier(task.taskId, "task.taskId");
    if (taskTenantId !== tenantId) {
      throw fail("TENANT_DIRECTORY_SCOPE_MISMATCH", "Task tenant does not match the Tenant Directory scope.");
    }
    const expectedMembershipVersion = input?.expectedMembershipVersion;
    if (!Number.isSafeInteger(expectedMembershipVersion) || expectedMembershipVersion < 1) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedMembershipVersion must be a positive safe integer.");
    }
    if (typeof input?.inputHash !== "string" || !SHA256.test(input.inputHash)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "inputHash must be a SHA-256 digest.");
    }
    const privateKeySet = this.env?.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS;
    const activeKid = this.env?.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID;
    if (typeof privateKeySet !== "string" || privateKeySet.length < 1 ||
        typeof activeKid !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(activeKid)) {
      throw fail("TENANT_DIRECTORY_ADMISSION_SIGNING_UNAVAILABLE", "Tenant Directory Admission signing is not configured.");
    }

    const decision = await this.authorizeProjectAction({
      tenantId,
      principalId,
      projectId,
      action: "task.create",
      resourceDigest: taskDigest,
      expectedMembershipVersion,
    });
    if (!decision || decision.effect !== "allow" ||
        decision.principalId !== principalId ||
        decision.tenantId !== tenantId ||
        decision.projectId !== projectId ||
        decision.action !== "task.create" ||
        decision.resourceDigest !== taskDigest ||
        typeof decision.membershipId !== "string" ||
        decision.membershipVersion !== expectedMembershipVersion ||
        !Number.isSafeInteger(decision.policyScopeEpoch) || decision.policyScopeEpoch < 1 ||
        !Number.isSafeInteger(decision.policyRuleVersion) || decision.policyRuleVersion < 1 ||
        (decision.policyRuleResourceDigest !== "*" && decision.policyRuleResourceDigest !== taskDigest) ||
        typeof decision.decisionId !== "string" || decision.decisionId.length < 1) {
      throw fail("TASK_ADMISSION_DENIED", "Current Tenant Directory policy does not allow this Task.");
    }

    const issuedAt = Math.floor(nowMs / 1000);
    if (issuedAt < 1) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "now is outside the supported Grant time range.");
    const expiresAt = issuedAt + 300;
    const admissionId = "admission-" + crypto.randomUUID();
    const jti = "jti-" + crypto.randomUUID().replace(/-/g, "");
    const grantInput = {
      admissionMode: "human_oidc",
      principalId,
      tenantId,
      projectId,
      taskId,
      taskDigest,
      idempotencyKeyDigest,
      inputHash: input.inputHash,
      membershipId: decision.membershipId,
      membershipVersion: decision.membershipVersion,
      policyScopeEpoch: decision.policyScopeEpoch,
      policyRuleVersion: decision.policyRuleVersion,
      policyRuleResourceDigest: decision.policyRuleResourceDigest,
      policyDecisionId: decision.decisionId,
      admissionId,
      jti,
      issuedAt,
      expiresAt,
      nowMs,
    };

    let grant;
    let grantDigest;
    try {
      grant = await createHumanTaskAdmissionGrant(privateKeySet, activeKid, grantInput);
      grantDigest = await taskAdmissionGrantDigest(grant);
    } catch {
      throw fail("TENANT_DIRECTORY_ADMISSION_SIGNING_FAILED", "Tenant Directory could not sign the Task Admission Grant.");
    }

    const auditDetails = {
      admissionMode: "human_oidc",
      principalId,
      projectId,
      taskId,
      taskDigest,
      idempotencyKeyDigest,
      inputHash: input.inputHash,
      membershipId: decision.membershipId,
      membershipVersion: decision.membershipVersion,
      policyScopeEpoch: decision.policyScopeEpoch,
      policyRuleVersion: decision.policyRuleVersion,
      policyRuleResourceDigest: decision.policyRuleResourceDigest,
      policyDecisionId: decision.decisionId,
      admissionId,
      jti,
      grantDigest,
      issuedAt,
      expiresAt,
    };
    const auditTarget = {
      principalId,
      projectId,
      taskId,
      taskDigest,
      admissionId,
      policyDecisionId: decision.decisionId,
    };

    const auditEventId = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).toArray()[0];
      if (!membership || membership.status !== "active" ||
          membership.membership_id !== decision.membershipId ||
          membership.version !== decision.membershipVersion) {
        throw fail("TENANT_DIRECTORY_ADMISSION_STALE", "Membership changed while the Task Admission Grant was being issued.");
      }

      const epochRow = sql.exec(
        "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, projectId, principalId, "task.create"
      ).toArray()[0];
      const currentEpoch = epochRow ? Number(epochRow.epoch) : 0;
      if (!Number.isSafeInteger(currentEpoch) || currentEpoch !== decision.policyScopeEpoch) {
        throw fail("TENANT_DIRECTORY_ADMISSION_STALE", "Policy epoch changed while the Task Admission Grant was being issued.");
      }

      const rule = sql.exec(
        "SELECT effect, decision_id, version, resource_digest FROM tenant_project_policy_rules " +
        "WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND status='active' " +
        "AND resource_digest IN (?, '*') ORDER BY CASE WHEN resource_digest=? THEN 0 ELSE 1 END LIMIT 1",
        tenantId, projectId, principalId, "task.create", taskDigest, taskDigest
      ).toArray()[0];
      if (!rule || rule.effect !== "allow" ||
          rule.decision_id !== decision.decisionId ||
          rule.version !== decision.policyRuleVersion ||
          rule.resource_digest !== decision.policyRuleResourceDigest) {
        throw fail("TENANT_DIRECTORY_ADMISSION_STALE", "Task Admission policy changed while the Grant was being issued.");
      }

      return this.#appendAuditEvent(
        sql,
        { subject: principalId, targetDigest: grantDigest },
        "issueTaskAdmissionGrant",
        tenantId,
        projectId,
        auditTarget,
        null,
        decision.membershipVersion,
        now,
        auditDetails,
      );
    });

    return Object.freeze({
      grant,
      admissionId,
      expiresAt,
      keyId: activeKid,
      auditEventId,
    });
  }

}
