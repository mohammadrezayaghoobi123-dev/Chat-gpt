import { DurableObject } from "cloudflare:workers";
import { transitionTask as transitionTaskCore, TASK_STATES, isTerminalTaskState } from "./orchestrator-core.js";
import {
  assertAgentRoundLimit, canonicalJson, isValidRegistryIdentifier,
  isValidRegistryTaskScope, sha256Canonical, validateMessageEnvelope,
} from "./orchestrator-protocol.js";
import { createAgentWorkerAssertion, verifyWorkerAssertion } from "./orchestrator-worker-identity.js";
import { verifyReviewerAssertion } from "./orchestrator-reviewer-identity.js";
import { verifyMembershipRevocationTransition } from "./orchestrator-authorization-transition.js";
import { verifyTenantMembershipAssertion } from "./orchestrator-membership-identity.js";
import { createTenantDirectoryAdapters } from "./identity/tenant-directory-adapter.js";
import { verifyExecutionStartPermit, verifyLeaseRenewalPermit } from "./orchestrator-execution-permit.js";
import { isReconciliationEvidenceTimeValidAt, verifyReconciliationEvidence } from "./orchestrator-reconciliation-evidence.js";
import { isReconciliationBlocked } from "./orchestrator-reconciliation-probe.js";
import { verifyOwnerAssertion } from "./orchestrator-owner-assertion.js";
import { applyIndexMigration, applyNullableUniqueColumnMigration } from "./sqlite-migration-helpers.js";
import { admissionTextDigest, decodeTaskAdmissionGrantClaims, normalizeTaskForAdmission, taskAdmissionDigest, taskAdmissionGrantDigest, taskAdmissionProofDigest, taskAdmissionRequestDigest, taskAdmissionKeysetFingerprint, taskRegistryLinkageDigest, verifyTaskAdmissionGrant } from "./orchestrator-admission.js";

const SHA256 = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const TASK_ADMISSION_RECEIPT_TRIGGER_DEFINITIONS = Object.freeze({
  orchestrator_task_admission_receipts_no_update: `CREATE TRIGGER IF NOT EXISTS orchestrator_task_admission_receipts_no_update
    BEFORE UPDATE ON orchestrator_task_admission_receipts
    BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END`,
  orchestrator_task_admission_receipts_no_delete: `CREATE TRIGGER IF NOT EXISTS orchestrator_task_admission_receipts_no_delete
    BEFORE DELETE ON orchestrator_task_admission_receipts
    BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END`,
});

const REGISTRY_RESERVATION_RECEIPT_TRIGGER_DEFINITIONS = Object.freeze({
  orchestrator_registry_reservation_receipts_no_update: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_reservation_receipts_no_update
    BEFORE UPDATE ON orchestrator_registry_reservation_receipts
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_RESERVATION_RECEIPT_IMMUTABLE'); END`,
  orchestrator_registry_reservation_receipts_no_delete: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_reservation_receipts_no_delete
    BEFORE DELETE ON orchestrator_registry_reservation_receipts
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_RESERVATION_RECEIPT_IMMUTABLE'); END`,
  orchestrator_registry_reservation_receipts_no_replace: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_reservation_receipts_no_replace
    BEFORE INSERT ON orchestrator_registry_reservation_receipts
    WHEN EXISTS (
      SELECT 1 FROM orchestrator_registry_reservation_receipts
      WHERE admission_id=NEW.admission_id OR task_id=NEW.task_id
    )
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_RESERVATION_RECEIPT_CONFLICT'); END`,
  orchestrator_registry_reservation_receipts_insert_guard: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_reservation_receipts_insert_guard
    BEFORE INSERT ON orchestrator_registry_reservation_receipts
    WHEN NOT EXISTS (
      SELECT 1 FROM orchestrator_task_admission_receipts AS admission
      JOIN orchestrator_registry_claim_receipts AS claim
        ON claim.admission_id=admission.admission_id
      WHERE admission.admission_id=NEW.admission_id
        AND admission.task_id=NEW.task_id
        AND admission.tenant_id=NEW.tenant_id
        AND admission.project_id=NEW.project_id
        AND admission.registry_linkage_digest=json_extract(NEW.directory_reservation_json, '$.registryLinkageDigest')
        AND claim.task_id=NEW.task_id
        AND claim.tenant_id=NEW.tenant_id
        AND claim.project_id=NEW.project_id
        AND claim.linkage_digest=json_extract(NEW.ledger_claim_receipt_json, '$.linkageDigest')
        AND claim.claim_event_id=json_extract(NEW.ledger_claim_receipt_json, '$.claimEventId')
    )
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_RESERVATION_RECEIPT_PROVENANCE_MISMATCH'); END`,
});

const REGISTRY_CLAIM_TRIGGER_DEFINITIONS = Object.freeze({
  orchestrator_registry_claim_intents_no_update: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_intents_no_update
    BEFORE UPDATE ON orchestrator_registry_claim_intents
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_INTENT_IMMUTABLE'); END`,
  orchestrator_registry_claim_intents_no_delete: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_intents_no_delete
    BEFORE DELETE ON orchestrator_registry_claim_intents
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_INTENT_IMMUTABLE'); END`,
  orchestrator_registry_claim_intents_no_replace: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_intents_no_replace
    BEFORE INSERT ON orchestrator_registry_claim_intents
    WHEN EXISTS (
      SELECT 1 FROM orchestrator_registry_claim_intents
      WHERE admission_id=NEW.admission_id OR operation_id=NEW.operation_id OR
            outbox_id=NEW.outbox_id OR claim_request_id=NEW.claim_request_id
    )
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_INTENT_CONFLICT'); END`,
  orchestrator_registry_claim_intents_insert_guard: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_intents_insert_guard
    BEFORE INSERT ON orchestrator_registry_claim_intents
    WHEN NEW.admission_id <> ('pa-' || substr(NEW.operation_id, 4))
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_INTENT_ADMISSION_OPERATION_MISMATCH'); END`,
  orchestrator_registry_claim_receipts_no_update: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_receipts_no_update
    BEFORE UPDATE ON orchestrator_registry_claim_receipts
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_RECEIPT_IMMUTABLE'); END`,
  orchestrator_registry_claim_receipts_no_delete: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_receipts_no_delete
    BEFORE DELETE ON orchestrator_registry_claim_receipts
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_RECEIPT_IMMUTABLE'); END`,
  orchestrator_registry_claim_receipts_no_replace: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_receipts_no_replace
    BEFORE INSERT ON orchestrator_registry_claim_receipts
    WHEN EXISTS (
      SELECT 1 FROM orchestrator_registry_claim_receipts
      WHERE admission_id=NEW.admission_id OR operation_id=NEW.operation_id OR
            outbox_id=NEW.outbox_id OR claim_request_id=NEW.claim_request_id OR
            claim_assertion_jti=NEW.claim_assertion_jti OR claim_event_id=NEW.claim_event_id
    )
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_RECEIPT_CONFLICT'); END`,
  orchestrator_registry_claim_receipts_insert_guard: `CREATE TRIGGER IF NOT EXISTS orchestrator_registry_claim_receipts_insert_guard
    BEFORE INSERT ON orchestrator_registry_claim_receipts
    WHEN NOT EXISTS (
      SELECT 1 FROM orchestrator_registry_claim_intents i
      WHERE i.admission_id=NEW.admission_id AND i.tenant_id=NEW.tenant_id AND
            i.environment=NEW.environment AND i.operation_id=NEW.operation_id AND
            i.outbox_id=NEW.outbox_id AND i.attempt_number=NEW.attempt_number AND
            i.project_id=NEW.project_id AND i.task_id=NEW.task_id AND
            i.request_digest=NEW.request_digest AND
            i.acceptance_receipt_digest=NEW.acceptance_receipt_digest AND
            i.lease_ms=NEW.lease_ms AND
            i.claim_request_id=NEW.claim_request_id
    ) OR NOT EXISTS (
      SELECT 1 FROM orchestrator_audit_events a
      WHERE a.event_id=NEW.audit_event_id AND a.event_hash=NEW.audit_event_hash AND
            a.task_id=NEW.task_id AND a.tenant_id=NEW.tenant_id AND
            a.project_id=NEW.project_id AND a.actor_id='orchestrator-ledger' AND
            a.actor_role='agent' AND a.event_type='REGISTRY_OUTBOX_CLAIMED'
    )
    BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_RECEIPT_REQUIRES_MATCHING_INTENT_AND_AUDIT'); END`,
});


const MAX_RECORD_BYTES = 32_768;
const MAX_LEASE_MS = 86_400_000;
const MAX_OUTBOX_ATTEMPTS = 8;
const LEDGER_CLOCK_BACKWARD_TOLERANCE_MS = 5_000;
const OUTBOX_RETRY_BASE_MS = 1_000;
const OUTBOX_RETRY_MAX_MS = 900_000;
const SECRET_FIELD = /(?:secret|token|password|credential|api[_-]?key|private[_-]?key)/i;

function fail(message, code = "INVALID_INPUT") {
  return Object.assign(new TypeError(message), { code });
}

function observeAdmissionKeysetHighWater(sql, keysetVersion, keysetFingerprint, observedAt) {
  const current = sql.exec(
    "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
  ).toArray()[0];
  if (!current) {
    sql.exec(
      "INSERT INTO orchestrator_admission_keyset_high_water (singleton_id, keyset_version, keyset_fingerprint, observed_at) VALUES (1, ?, ?, ?)",
      keysetVersion, keysetFingerprint, observedAt,
    );
    return true;
  }
  if (keysetVersion < current.keyset_version) return false;
  if (keysetVersion === current.keyset_version) {
    return keysetFingerprint === current.keyset_fingerprint;
  }
  sql.exec(
    "UPDATE orchestrator_admission_keyset_high_water SET keyset_version = ?, keyset_fingerprint = ?, observed_at = ? WHERE singleton_id = 1 AND keyset_version < ?",
    keysetVersion, keysetFingerprint, observedAt, keysetVersion,
  );
  const advanced = sql.exec(
    "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
  ).toArray()[0];
  return advanced?.keyset_version === keysetVersion &&
    advanced?.keyset_fingerprint === keysetFingerprint;
}


function hasExpectedAdmissionKeysetTable(sql) {
  const row = sql.exec(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_admission_keyset_high_water'",
  ).toArray()[0];
  const definition = typeof row?.sql === "string"
    ? row.sql.replace(/\s+/g, " ").trim().toLowerCase()
    : "";
  return definition ===
    "create table orchestrator_admission_keyset_high_water (" +
    " singleton_id integer primary key check(singleton_id = 1)," +
    " keyset_version integer not null check(keyset_version > 0)," +
    " keyset_fingerprint text not null check(length(keyset_fingerprint) = 64 and keyset_fingerprint not glob '*[^0-9a-f]*')," +
    " observed_at integer not null check(observed_at > 0)" +
    " )";
}

function hasExpectedAdmissionKeysetTriggers(sql) {
  const expected = new Map([
    ["orchestrator_admission_keyset_high_water_monotonic",
      "create trigger orchestrator_admission_keyset_high_water_monotonic before update on orchestrator_admission_keyset_high_water when new.singleton_id != old.singleton_id or new.keyset_version <= old.keyset_version begin select raise(abort, 'admission keyset high-water version must increase'); end"],
    ["orchestrator_admission_keyset_high_water_no_delete",
      "create trigger orchestrator_admission_keyset_high_water_no_delete before delete on orchestrator_admission_keyset_high_water begin select raise(abort, 'admission keyset high-water is immutable'); end"],
    ["orchestrator_admission_keyset_high_water_no_replace",
      "create trigger orchestrator_admission_keyset_high_water_no_replace before insert on orchestrator_admission_keyset_high_water when exists ( select 1 from orchestrator_admission_keyset_high_water where singleton_id = new.singleton_id ) begin select raise(abort, 'admission keyset high-water cannot be replaced'); end"],
  ]);
  const rows = sql.exec(
    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'orchestrator_admission_keyset_high_water_monotonic'," +
      "'orchestrator_admission_keyset_high_water_no_delete'," +
      "'orchestrator_admission_keyset_high_water_no_replace')",
  ).toArray();
  if (rows.length !== expected.size) return false;
  for (const row of rows) {
    const expectedSql = expected.get(row.name);
    const actualSql = typeof row.sql === "string"
      ? row.sql.replace(/\s+/g, " ").trim().toLowerCase()
      : "";
    if (!expectedSql || actualSql !== expectedSql) return false;
  }
  return true;
}

function hasExpectedTriggerDefinitions(sql, definitions) {
  const normalize = value => value.replace(/\s+/g, " ").trim().toLowerCase()
    .replace("create trigger if not exists ", "create trigger ");
  const entries = Object.entries(definitions);
  const expected = new Map(entries.map(([name, definition]) => [name, normalize(definition)]));
  const names = entries.map(([name]) => "'" + name + "'").join(",");
  const rows = sql.exec(
    "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN (" + names + ")",
  ).toArray();
  if (rows.length !== expected.size) return false;
  for (const row of rows) {
    const expectedSql = expected.get(row.name);
    const actualSql = typeof row.sql === "string" ? normalize(row.sql) : "";
    if (!expectedSql || actualSql !== expectedSql) return false;
  }
  return true;
}

function hasExpectedRegistryClaimTriggers(sql) {
  return hasExpectedTriggerDefinitions(sql, REGISTRY_CLAIM_TRIGGER_DEFINITIONS);
}

function hasExpectedTaskAdmissionReceiptTriggers(sql) {
  return hasExpectedTriggerDefinitions(sql, TASK_ADMISSION_RECEIPT_TRIGGER_DEFINITIONS);
}

function hasExpectedRegistryReservationReceiptTriggers(sql) {
  return hasExpectedTriggerDefinitions(sql, REGISTRY_RESERVATION_RECEIPT_TRIGGER_DEFINITIONS);
}

function hasExpectedRegistryReservationReceiptTable(sql) {
  const definition = sql.exec(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_registry_reservation_receipts'",
  ).toArray()[0]?.sql;
  if (typeof definition !== "string") return false;
  const normalized = definition.replace(/\s+/g, " ").toLowerCase();
  return [
    "admission_id text primary key references orchestrator_task_admission_receipts(admission_id) on delete restrict",
    "task_id text not null unique references orchestrator_tasks(task_id) on delete restrict",
    "directory_reservation_json text not null check(json_valid(directory_reservation_json))",
    "directory_reservation_digest text not null check(length(directory_reservation_digest)=64 and directory_reservation_digest not glob '*[^0-9a-f]*')",
    "ledger_claim_receipt_json text not null check(json_valid(ledger_claim_receipt_json))",
    "ledger_claim_receipt_digest text not null check(length(ledger_claim_receipt_digest)=64 and ledger_claim_receipt_digest not glob '*[^0-9a-f]*')",
    "recorded_at integer not null check(recorded_at > 0)",
  ].every(fragment => normalized.includes(fragment));
}

function hasExpectedReconciliationIndex(sql) {
  const row = sql.exec(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_execution_leases_by_scope_expiry_task'",
  ).toArray()[0];
  const definition = typeof row?.sql === "string"
    ? row.sql.replace(/\s+/g, " ").trim().toLowerCase()
    : "";
  return definition ===
    "create index orchestrator_execution_leases_by_scope_expiry_task " +
    "on orchestrator_execution_leases(tenant_id, project_id, lease_until, task_id) " +
    "where worker_id is not null";
}

function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw fail(field + " must be a valid bounded identifier.");
  }
  return value;
}

function hash(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw fail(field + " must be a lowercase SHA-256 digest.");
  }
  return value;
}

function timestamp(value, field = "now") {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw fail(field + " must be a positive safe integer.");
  }
  return value;
}

function hasTenantProjectScope(tenantId, projectId) {
  try {
    identifier(tenantId, "tenantId");
    identifier(projectId, "projectId");
    return true;
  } catch {
    return false;
  }
}

function assertNoSecretFields(value, path = "record") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) assertNoSecretFields(value[index], path + "[" + index + "]");
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw fail(path + " contains a sensitive field.", "SENSITIVE_FIELD_REJECTED");
    assertNoSecretFields(child, path + "." + key);
  }
}

function serializeBounded(value, field) {
  assertNoSecretFields(value, field);
  const serialized = canonicalJson(value);
  if (new TextEncoder().encode(serialized).byteLength > MAX_RECORD_BYTES) {
    throw fail(field + " exceeds the 32 KiB ledger record limit.", "RECORD_TOO_LARGE");
  }
  return serialized;
}

function registryClaimAuditDetails({
  admissionId, attemptNumber, leaseMs, claimAssertionJti, claimEventId,
  claimGeneration, claimLeaseUntil, claimRequestId, environment, operationId,
  outboxId, registryAcceptanceReceiptDigest, registryLinkageDigest,
  registryOperationDigest, tenantId, projectId, taskId,
}) {
  return {
    admissionId, attemptNumber, leaseMs, claimAssertionJti, claimEventId,
    claimGeneration, claimLeaseUntil, claimPrincipal: "orchestrator-ledger",
    claimRequestId, environment, operationId, outboxId,
    registryAcceptanceReceiptDigest, registryLinkageDigest, registryOperationDigest,
    tenantId, projectId, taskId,
  };
}

function registryClaimAuditHashPayload({ eventId, taskId, eventType, details, occurredAt, previousHash }) {
  return {
    eventId, taskId, actorId: "orchestrator-ledger", actorRole: "agent",
    eventType, details, occurredAt, previousHash,
  };
}

function hasExpectedDirectoryRegistryReservation(
  reservation, linkage, expectedDigest, nowMs, exactCommittedReplay,
) {
  const expectedKeys = new Set([
    "admissionId", "attemptNumber", "claimAssertionJti", "claimGeneration",
    "claimLeaseUntil", "claimPrincipal", "claimRequestId", "environment",
    "found", "linkageVersion", "operationId", "outboxId", "projectId",
    "registryAcceptanceReceiptDigest", "registryLinkageDigest",
    "registryOperationDigest", "reservationAssertionJti", "reservationDigest",
    "reservationKeyId", "reservedAt", "taskId", "tenantId", "valid",
  ]);
  const actualKeys = reservation && typeof reservation === "object" && !Array.isArray(reservation)
    ? Object.keys(reservation)
    : [];
  if (actualKeys.length !== expectedKeys.size ||
      actualKeys.some(key => !expectedKeys.has(key))) return false;

  return reservation.found === true &&
    reservation.valid === true &&
    reservation.admissionId === linkage.admissionId &&
    reservation.tenantId === linkage.tenantId &&
    reservation.projectId === linkage.projectId &&
    reservation.taskId === linkage.taskId &&
    reservation.environment === linkage.environment &&
    reservation.linkageVersion === linkage.linkageVersion &&
    reservation.operationId === linkage.operationId &&
    reservation.outboxId === linkage.outboxId &&
    reservation.attemptNumber === linkage.attemptNumber &&
    reservation.registryOperationDigest === linkage.registryOperationDigest &&
    reservation.registryAcceptanceReceiptDigest === linkage.registryAcceptanceReceiptDigest &&
    reservation.claimPrincipal === linkage.claimPrincipal &&
    reservation.claimRequestId === linkage.claimRequestId &&
    reservation.claimGeneration === linkage.claimGeneration &&
    reservation.claimAssertionJti === linkage.claimAssertionJti &&
    reservation.claimLeaseUntil === linkage.claimLeaseUntil &&
    reservation.registryLinkageDigest === expectedDigest &&
    typeof reservation.reservationAssertionJti === "string" &&
    IDENTIFIER.test(reservation.reservationAssertionJti) &&
    typeof reservation.reservationKeyId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(reservation.reservationKeyId) &&
    typeof reservation.reservationDigest === "string" &&
    SHA256.test(reservation.reservationDigest) &&
    Number.isSafeInteger(reservation.reservedAt) &&
    reservation.reservedAt > 0 &&
    reservation.reservedAt <= nowMs + 5000 &&
    Number.isSafeInteger(reservation.claimLeaseUntil) &&
    reservation.claimLeaseUntil > 0 &&
    reservation.reservedAt <= reservation.claimLeaseUntil &&
    (reservation.claimLeaseUntil > nowMs || exactCommittedReplay);
}

async function verifyLedgerRegistryClaimReceipt(
  sql, admission, task, directoryReservation, nowMs, grantDigest,
) {
  const admissionId = admission?.admissionId;
  if (typeof admissionId !== "string" || !IDENTIFIER.test(admissionId)) return false;
  const intent = sql.exec(
    "SELECT * FROM orchestrator_registry_claim_intents WHERE admission_id=?",
    admissionId,
  ).toArray()[0] ?? null;
  const receipt = sql.exec(
    "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
    admissionId,
  ).toArray()[0] ?? null;

  // A Registry Claim for this Admission ID cannot be silently downgraded to a
  // non-Registry Task Admission by omitting the digest from the signed Grant.
  if (admission.registryLinkageDigest === undefined) return !intent && !receipt;
  const expectedDigest = admission.registryLinkageDigest;
  if (!SHA256.test(expectedDigest) || !intent || !receipt ||
      !hasExpectedRegistryClaimTriggers(sql)) return false;

  let linkage;
  try {
    linkage = JSON.parse(receipt.linkage_json);
  } catch {
    return false;
  }
  const expectedLinkageKeys = new Set([
    "admissionId", "attemptNumber", "claimAssertionJti", "claimGeneration",
    "claimLeaseUntil", "claimPrincipal", "claimRequestId", "environment",
    "linkageVersion", "operationId", "outboxId", "projectId",
    "registryAcceptanceReceiptDigest", "registryOperationDigest", "taskId", "tenantId",
  ]);
  const actualLinkageKeys = linkage && typeof linkage === "object" && !Array.isArray(linkage)
    ? Object.keys(linkage)
    : [];
  if (actualLinkageKeys.length !== expectedLinkageKeys.size ||
      actualLinkageKeys.some(key => !expectedLinkageKeys.has(key)) ||
      canonicalJson(linkage) !== receipt.linkage_json) return false;

  let linkageDigest;
  try {
    linkageDigest = await taskRegistryLinkageDigest(linkage);
  } catch {
    return false;
  }
  if (linkageDigest !== expectedDigest || receipt.linkage_digest !== expectedDigest) return false;

  const scopeMatches = Boolean(
    linkage.admissionId === admissionId &&
    linkage.tenantId === task.tenantId &&
    linkage.projectId === task.projectId &&
    linkage.taskId === task.taskId &&
    linkage.linkageVersion === 1 &&
    linkage.environment === intent.environment &&
    (linkage.environment === "staging" || linkage.environment === "production") &&
    /^op-[a-f0-9]{64}$/.test(linkage.operationId ?? "") &&
    typeof linkage.outboxId === "string" && IDENTIFIER.test(linkage.outboxId) &&
    Number.isSafeInteger(linkage.attemptNumber) && linkage.attemptNumber >= 1 && linkage.attemptNumber <= 8 &&
    SHA256.test(linkage.registryOperationDigest ?? "") &&
    SHA256.test(linkage.registryAcceptanceReceiptDigest ?? "") &&
    linkage.claimPrincipal === "orchestrator-ledger" &&
    typeof linkage.claimRequestId === "string" && IDENTIFIER.test(linkage.claimRequestId) &&
    Number.isSafeInteger(linkage.claimGeneration) && linkage.claimGeneration >= 1 &&
    typeof linkage.claimAssertionJti === "string" && IDENTIFIER.test(linkage.claimAssertionJti) &&
    Number.isSafeInteger(linkage.claimLeaseUntil) && linkage.claimLeaseUntil >= 1
  );
  const intentMatches = Boolean(
    intent.admission_id === admissionId &&
    intent.tenant_id === task.tenantId &&
    intent.project_id === task.projectId &&
    intent.task_id === task.taskId &&
    intent.environment === linkage.environment &&
    intent.operation_id === linkage.operationId &&
    intent.outbox_id === linkage.outboxId &&
    Number(intent.attempt_number) === linkage.attemptNumber &&
    intent.request_digest === linkage.registryOperationDigest &&
    intent.acceptance_receipt_digest === linkage.registryAcceptanceReceiptDigest &&
    intent.claim_request_id === linkage.claimRequestId &&
    Number.isSafeInteger(Number(intent.lease_ms)) &&
    Number(intent.lease_ms) >= 1000 && Number(intent.lease_ms) <= 300000 &&
    Number.isSafeInteger(Number(intent.prepared_at)) && Number(intent.prepared_at) >= 1
  );
  const receiptMatches = Boolean(
    receipt.admission_id === admissionId &&
    receipt.tenant_id === task.tenantId &&
    receipt.project_id === task.projectId &&
    receipt.task_id === task.taskId &&
    receipt.environment === linkage.environment &&
    receipt.operation_id === linkage.operationId &&
    receipt.outbox_id === linkage.outboxId &&
    Number(receipt.attempt_number) === linkage.attemptNumber &&
    receipt.request_digest === linkage.registryOperationDigest &&
    receipt.acceptance_receipt_digest === linkage.registryAcceptanceReceiptDigest &&
    receipt.claim_request_id === linkage.claimRequestId &&
    receipt.claim_principal === linkage.claimPrincipal &&
    Number(receipt.lease_ms) === Number(intent.lease_ms) &&
    Number(receipt.claim_generation) === linkage.claimGeneration &&
    receipt.claim_assertion_jti === linkage.claimAssertionJti &&
    Number(receipt.claim_lease_until) === linkage.claimLeaseUntil &&
    typeof receipt.claim_event_id === "string" && IDENTIFIER.test(receipt.claim_event_id) &&
    typeof receipt.audit_event_id === "string" && IDENTIFIER.test(receipt.audit_event_id) &&
    SHA256.test(receipt.audit_event_hash ?? "") &&
    Number.isSafeInteger(Number(receipt.claimed_at)) &&
    Number(receipt.claimed_at) >= Number(intent.prepared_at)
  );
  if (!scopeMatches || !intentMatches || !receiptMatches) return false;

  const audit = sql.exec(
    "SELECT * FROM orchestrator_audit_events WHERE event_id=? AND tenant_id=? AND project_id=?",
    receipt.audit_event_id, task.tenantId, task.projectId,
  ).toArray()[0] ?? null;
  if (!audit || audit.task_id !== task.taskId ||
      audit.actor_id !== "orchestrator-ledger" || audit.actor_role !== "agent" ||
      audit.event_type !== "REGISTRY_OUTBOX_CLAIMED" ||
      Number(audit.created_at) !== Number(receipt.claimed_at) ||
      audit.event_hash !== receipt.audit_event_hash ||
      !(audit.previous_hash === null || SHA256.test(audit.previous_hash))) return false;

  const expectedAuditDetails = registryClaimAuditDetails({
    admissionId,
    attemptNumber: linkage.attemptNumber,
    leaseMs: Number(intent.lease_ms),
    claimAssertionJti: linkage.claimAssertionJti,
    claimEventId: receipt.claim_event_id,
    claimGeneration: linkage.claimGeneration,
    claimLeaseUntil: linkage.claimLeaseUntil,
    claimRequestId: linkage.claimRequestId,
    environment: linkage.environment,
    operationId: linkage.operationId,
    outboxId: linkage.outboxId,
    registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
    registryLinkageDigest: expectedDigest,
    registryOperationDigest: linkage.registryOperationDigest,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
  });
  let storedAuditDetails;
  try {
    storedAuditDetails = JSON.parse(audit.details_json);
  } catch {
    return false;
  }
  if (canonicalJson(storedAuditDetails) !== audit.details_json ||
      canonicalJson(storedAuditDetails) !== canonicalJson(expectedAuditDetails)) return false;

  let recomputedAuditHash;
  try {
    recomputedAuditHash = await sha256Canonical(registryClaimAuditHashPayload({
      eventId: receipt.audit_event_id,
      taskId: task.taskId,
      eventType: audit.event_type,
      details: expectedAuditDetails,
      occurredAt: Number(audit.created_at),
      previousHash: audit.previous_hash,
    }));
  } catch {
    return false;
  }
  const committedTaskReceipt = sql.exec(
    "SELECT admission_id,jti,task_id,tenant_id,project_id,grant_digest,registry_linkage_digest " +
      "FROM orchestrator_task_admission_receipts WHERE admission_id=?",
    admissionId,
  ).toArray()[0] ?? null;
  const exactCommittedReplay = Boolean(
    committedTaskReceipt &&
    committedTaskReceipt.admission_id === admissionId &&
    committedTaskReceipt.jti === admission.jti &&
    committedTaskReceipt.task_id === task.taskId &&
    committedTaskReceipt.tenant_id === task.tenantId &&
    committedTaskReceipt.project_id === task.projectId &&
    committedTaskReceipt.grant_digest === grantDigest &&
    committedTaskReceipt.registry_linkage_digest === expectedDigest
  );

  const auditChainValid = recomputedAuditHash === receipt.audit_event_hash &&
    recomputedAuditHash === audit.event_hash;
  if (!auditChainValid) return false;

  // Context-only readers retain the historical local Ledger proof check.
  // Task Admission explicitly supplies all three Directory-proof arguments,
  // making an absent or malformed reservation fail closed at the admission boundary.
  if (directoryReservation === undefined && nowMs === undefined && grantDigest === undefined) {
    return true;
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 1 || !SHA256.test(grantDigest ?? "")) {
    return false;
  }
  return hasExpectedDirectoryRegistryReservation(
    directoryReservation, linkage, expectedDigest, nowMs, exactCommittedReplay,
  );
}

function parseJson(value, field) {
  try {
    return JSON.parse(value);
  } catch {
    throw fail("Stored " + field + " is invalid JSON.", "LEDGER_CORRUPT");
  }
}

function validLeaseMs(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LEASE_MS) {
    throw fail("leaseMs must be an integer between 1 and 86400000.");
  }
}


function advanceLedgerClock(sql, nowMs, clockDomain) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
      !(clockDomain === "owner" || clockDomain === "ledger" ||
        (typeof clockDomain === "string" &&
          /^(?:worker|reviewer):[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(clockDomain)))) {
    return null;
  }
  const previous = sql.exec(
    "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
    clockDomain,
  ).toArray()[0];
  if (previous && nowMs < previous.last_seen_ms - LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
    return null;
  }
  const effectiveNowMs = Math.max(nowMs, previous?.last_seen_ms ?? nowMs);
  sql.exec(
    "INSERT INTO orchestrator_ledger_clock (clock_domain, last_seen_ms) VALUES (?, ?) " +
      "ON CONFLICT(clock_domain) DO UPDATE SET last_seen_ms = MAX(last_seen_ms, excluded.last_seen_ms)",
    clockDomain, effectiveNowMs,
  );
  return effectiveNowMs;
}

function consumeWorkerAssertion(sql, assertion, nowMs) {
  const effectiveNowMs = advanceLedgerClock(sql, nowMs, "worker:" + assertion.subject);
  if (effectiveNowMs === null) return null;
  const nowSeconds = Math.floor(effectiveNowMs / 1000);
  if (assertion.issuedAt > nowSeconds + 5 || assertion.expiresAt < nowSeconds - 5) return null;
  // Retain each issuer's consumed IDs independently; one busy worker must not
  // prune another issuer's replay record from a future clock position.
  sql.exec(
    "DELETE FROM orchestrator_consumed_assertions WHERE subject = ? AND expires_at < ?",
    assertion.subject, nowSeconds - 600,
  );
  const existing = sql.exec(
    "SELECT jti FROM orchestrator_consumed_assertions WHERE jti = ?",
    assertion.jti,
  ).toArray()[0];
  if (existing) return null;
  sql.exec(
    "INSERT INTO orchestrator_consumed_assertions (jti, subject, role, operation, key_id, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    assertion.jti, assertion.subject, assertion.role, assertion.operation,
    assertion.kid, assertion.issuedAt, assertion.expiresAt, nowSeconds,
  );
  return effectiveNowMs;
}

function consumeReviewerAssertion(sql, assertion, nowMs) {
  // Keep reviewer clocks isolated by principal while satisfying the existing
  // ledger-clock CHECK constraint, which admits only the worker: namespace.
  const effectiveNowMs = advanceLedgerClock(sql, nowMs, "worker:reviewer:" + assertion.sub);
  if (effectiveNowMs === null) return null;
  const nowSeconds = Math.floor(effectiveNowMs / 1000);
  if (assertion.iat > nowSeconds + 5 || assertion.exp < nowSeconds - 5) return null;
  sql.exec(
    "DELETE FROM orchestrator_consumed_assertions WHERE subject = ? AND expires_at < ?",
    assertion.sub, nowSeconds - 600,
  );
  const existing = sql.exec(
    "SELECT jti FROM orchestrator_consumed_assertions WHERE jti = ?",
    assertion.jti,
  ).toArray()[0];
  if (existing) return null;
  sql.exec(
    "INSERT INTO orchestrator_consumed_assertions (jti, subject, role, operation, key_id, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    assertion.jti, assertion.sub, "reviewer", assertion.op,
    assertion.kid, assertion.iat, assertion.exp, nowSeconds,
  );
  return effectiveNowMs;
}

function recordExecutionStartFenceInTransaction(sql, {
  startReservationId,
  requestDigest,
  taskId,
  tenantId,
  projectId,
  claimOperationId,
  leaseGeneration,
  preflightTaskVersion,
  observedTaskVersion,
  preflightLeaseGeneration,
  observedLeaseGeneration,
  reason,
  createdAt,
}) {
  sql.exec(
    "INSERT INTO orchestrator_execution_start_fence_events (" +
      "start_reservation_id, request_digest, task_id, tenant_id, project_id, claim_operation_id, " +
      "lease_generation, preflight_task_version, observed_task_version, " +
      "preflight_lease_generation, observed_lease_generation, reason, created_at" +
    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    startReservationId,
    requestDigest,
    taskId,
    tenantId,
    projectId,
    claimOperationId,
    leaseGeneration,
    preflightTaskVersion,
    observedTaskVersion,
    preflightLeaseGeneration,
    observedLeaseGeneration,
    reason,
    createdAt,
  );
}

function fencePreparedExecutionStartAttemptInTransaction(sql, attempt, {
  observedTaskRow,
  observedLease,
  reason,
  nowMs,
}) {
  recordExecutionStartFenceInTransaction(sql, {
    startReservationId: attempt.start_reservation_id,
    requestDigest: attempt.request_digest,
    taskId: attempt.task_id,
    tenantId: attempt.tenant_id,
    projectId: attempt.project_id,
    claimOperationId: attempt.claim_operation_id,
    leaseGeneration: attempt.lease_generation,
    preflightTaskVersion: attempt.preflight_task_version,
    observedTaskVersion: observedTaskRow?.version ?? null,
    preflightLeaseGeneration: attempt.preflight_lease_generation,
    observedLeaseGeneration: observedLease?.lease_generation ?? 0,
    reason,
    createdAt: nowMs,
  });
  sql.exec(
    "UPDATE orchestrator_execution_start_attempts SET status = 'FENCED', fence_reason = ?, updated_at = ? " +
      "WHERE start_reservation_id = ? AND status = 'PREPARED'",
    reason, nowMs, attempt.start_reservation_id,
  );
  const updated = sql.exec(
    "SELECT status, fence_reason FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
    attempt.start_reservation_id,
  ).toArray()[0];
  if (!updated || updated.status !== "FENCED" || updated.fence_reason !== reason) {
    throw fail("Execution-start attempt fence did not commit its terminal state.", "LEDGER_SCHEMA_CORRUPT");
  }
}

function transitionExecutionStartAttemptInTransaction(sql, startReservationId, status, nowMs) {
  if (!["COMMITTED", "REJECTED"].includes(status)) {
    throw new TypeError("Unsupported execution-start attempt terminal state.");
  }
  sql.exec(
    "UPDATE orchestrator_execution_start_attempts SET status = ?, updated_at = ? " +
      "WHERE start_reservation_id = ? AND status = 'PREPARED'",
    status, nowMs, startReservationId,
  );
  const updated = sql.exec(
    "SELECT status FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
    startReservationId,
  ).toArray()[0];
  if (!updated || updated.status !== status) {
    throw fail("Execution-start attempt transition did not commit.", "LEDGER_SCHEMA_CORRUPT");
  }
}

function taskFromRow(row) {
  return row ? parseJson(row.task_json, "task") : null;
}

const CLAIM_FALLBACK_BATCH_SIZE = 32;
const RECONCILIATION_EVIDENCE_RETENTION_MS = 600_000;
const RECONCILIATION_EVIDENCE_PRUNE_BATCH = 100;

function syncClaimCandidateInTransaction(sql, taskId) {
  const candidate = sql.exec(`
    SELECT task.task_id, task.tenant_id, task.project_id,
           COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) AS executor_id,
           task.created_at
    FROM orchestrator_tasks AS task
    WHERE task.task_id = ?
      AND task.state IN ('SCHEDULED','RUNNING','VERIFYING')
      AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM orchestrator_task_admission_receipts AS admission
        WHERE admission.task_id = task.task_id
          AND admission.tenant_id = task.tenant_id
          AND admission.project_id = task.project_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestrator_execution_leases AS lease
        WHERE lease.task_id = task.task_id AND lease.worker_id IS NOT NULL
      )
  `, taskId).toArray()[0];

  if (!candidate) {
    sql.exec("DELETE FROM orchestrator_claim_candidates WHERE task_id = ?", taskId);
    return false;
  }
  sql.exec(
    "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET executor_id = excluded.executor_id, created_at = excluded.created_at, tenant_id = excluded.tenant_id, project_id = excluded.project_id",
    candidate.task_id, candidate.executor_id, candidate.created_at, candidate.tenant_id, candidate.project_id,
  );
  return true;
}

function reconcileClaimCandidatesInBoundedBatch(sql, executorId, tenantId, projectId, now) {
  const cursorKey = canonicalJson([executorId, tenantId, projectId]);
  const cursor = sql.exec(
    "SELECT last_created_at, last_task_id, scan_complete FROM orchestrator_claim_scan_cursors WHERE executor_id = ? AND tenant_id = ? AND project_id = ?",
    cursorKey, tenantId, projectId,
  ).toArray()[0];
  if (cursor?.scan_complete === 1) return { scanned: 0, complete: true };

  const rows = cursor
    ? sql.exec(
      "SELECT task_id, created_at FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? AND (created_at, task_id) > (?, ?) ORDER BY created_at, task_id LIMIT ?",
      tenantId, projectId, executorId, cursor.last_created_at, cursor.last_task_id,
      CLAIM_FALLBACK_BATCH_SIZE,
    ).toArray()
    : sql.exec(
      "SELECT task_id, created_at FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? ORDER BY created_at, task_id LIMIT ?",
      tenantId, projectId, executorId, CLAIM_FALLBACK_BATCH_SIZE,
    ).toArray();

  for (const row of rows) syncClaimCandidateInTransaction(sql, row.task_id);

  const last = rows.at(-1) ?? cursor;
  if (last) {
    const scanComplete = rows.length < CLAIM_FALLBACK_BATCH_SIZE ? 1 : 0;
    sql.exec(
      "INSERT INTO orchestrator_claim_scan_cursors (executor_id, last_created_at, last_task_id, scan_complete, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(executor_id) DO UPDATE SET last_created_at = excluded.last_created_at, last_task_id = excluded.last_task_id, scan_complete = excluded.scan_complete, updated_at = excluded.updated_at, tenant_id = excluded.tenant_id, project_id = excluded.project_id",
      cursorKey, last.created_at ?? last.last_created_at, last.task_id ?? last.last_task_id,
      scanComplete, now, tenantId, projectId,
    );
  }
  return { scanned: rows.length, complete: rows.length < CLAIM_FALLBACK_BATCH_SIZE };
}

function pruneConsumedReconciliationEvidenceInTransaction(sql, tenantId, projectId, now) {
  const cutoff = now - RECONCILIATION_EVIDENCE_RETENTION_MS;
  if (cutoff < 1) return;
  sql.exec(
    "DELETE FROM orchestrator_consumed_reconciliation_evidence WHERE tenant_id = ? AND project_id = ? AND evidence_id IN (SELECT evidence_id FROM orchestrator_consumed_reconciliation_evidence WHERE tenant_id = ? AND project_id = ? AND expires_at < ? ORDER BY expires_at LIMIT ?)",
    tenantId, projectId, tenantId, projectId, cutoff, RECONCILIATION_EVIDENCE_PRUNE_BATCH,
  );
}

function outboxFromRow(row) {
  if (!row) return null;
  return {
    eventId: row.event_id,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    eventType: row.event_type,
    payload: parseJson(row.payload_json, "outbox payload"),
    status: row.status,
    attempts: row.attempts,
    leaseWorkerId: row.lease_worker_id,
    leaseGeneration: row.lease_generation,
    leaseUntil: row.lease_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retryState: row.retry_state ?? "READY",
    nextAttemptAt: row.next_attempt_at ?? 0,
    lastErrorCode: row.last_error_code ?? null,
    deadLetteredAt: row.dead_lettered_at ?? null,
  };
}

function completionReviewReceiptFromRow(row) {
  if (!row) return null;
  return {
    receiptId: row.receipt_id,
    reviewRequestId: row.review_request_id,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    taskVersion: row.task_version,
    taskVersionAfter: row.task_version_after,
    reviewerId: row.reviewer_id,
    leaseGeneration: row.lease_generation,
    outcome: row.review_outcome,
    reviewReportDigest: row.review_report_digest,
    reviewReport: parseJson(row.review_report_json, "completion review report"),
    commitSha: row.commit_sha,
    evidenceDigest: row.evidence_digest,
    policyVersion: row.policy_version,
    reviewerKeyId: row.reviewer_key_id,
    reviewerJti: row.reviewer_jti,
    reviewerRole: row.reviewer_role ?? null,
    reviewerOperation: row.reviewer_operation ?? null,
    reviewerIssuedAt: row.reviewer_issued_at ?? null,
    reviewerExpiresAt: row.reviewer_expires_at ?? null,
    reviewerConsumedAt: row.reviewer_consumed_at ?? null,
    provisionalCompletionAuthorized: Number(row.provisional_completion_authorized) === 1,
    provisionalCompletionPolicyVersion: row.provisional_completion_policy_version ?? "",
    taskStateBefore: row.task_state_before,
    taskStateAfter: row.task_state_after,
    requestStatusAfter: row.request_status_after,
    createdAt: row.created_at,
  };
}

function hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId }) {
  return Boolean(sql.exec(
    "SELECT 1 FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ? LIMIT 1",
    taskId, tenantId, projectId,
  ).toArray()[0]);
}
function taskAdmissionReceiptFromRow(row) {
  if (!row) return null;
  return {
    admissionId: row.admission_id,
    jti: row.jti,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    principalId: row.principal_id,
    action: row.action ?? "",
    resourceDigest: row.resource_digest ?? "",
    taskDigest: row.task_digest,
    idempotencyKeyDigest: row.idempotency_key_digest,
    inputHash: row.input_hash,
    membershipId: row.membership_id,
    membershipVersion: row.membership_version,
    policyScopeEpoch: row.policy_scope_epoch,
    policyRuleVersion: row.policy_rule_version,
    policyRuleResourceDigest: row.policy_rule_resource_digest,
    policyDecisionId: row.policy_decision_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    keyId: row.key_id,
    grantDigest: row.grant_digest,
    ...(typeof row.registry_linkage_digest === "string"
      ? { registryLinkageDigest: row.registry_linkage_digest }
      : {}),
    createdAt: row.created_at,
  };
}
function tenantProjectIdempotencyKey(tenantId, projectId, idempotencyKey) {
  // The reserved legacy scope is valid only for rows being migrated; public
  // APIs independently require a verified, non-legacy tenant/project scope.
  if (tenantId !== "__legacy__") identifier(tenantId, "tenantId");
  if (projectId !== "__legacy__") identifier(projectId, "projectId");
  identifier(idempotencyKey, "idempotencyKey");
  // Length-prefixing makes the tuple encoding injective even when identifiers
  // contain punctuation. The global UNIQUE constraint remains a safe physical
  // constraint while callers receive independent tenant/project key spaces.
  return "tp1:" + tenantId.length + ":" + tenantId +
    ":" + projectId.length + ":" + projectId +
    ":" + idempotencyKey.length + ":" + idempotencyKey;
}

function validateOutboxInput(input) {
  if (!input || typeof input !== "object") throw fail("outbox input must be an object.");
  const eventId = identifier(input.eventId, "eventId");
  const tenantId = identifier(input.tenantId, "tenantId");
  const projectId = identifier(input.projectId, "projectId");
  const idempotencyKey = tenantProjectIdempotencyKey(tenantId, projectId, input.idempotencyKey);
  const taskId = identifier(input.taskId, "taskId");
  const eventType = identifier(input.eventType, "eventType");
  const payloadJson = serializeBounded(input.payload, "outbox payload");
  const now = timestamp(input.now);
  return { eventId, idempotencyKey, tenantId, projectId, taskId, eventType, payloadJson, now };
}

function enqueueOutboxInTransaction(sql, input) {
  const taskScope = sql.exec(
    "SELECT tenant_id, project_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
    input.taskId, input.tenantId, input.projectId,
  ).toArray()[0];
  if (!taskScope) return { enqueued: false, reason: "TASK_NOT_FOUND" };
  if (!hasTaskAdmissionReceipt(sql, input)) {
    return { enqueued: false, reason: "TASK_ADMISSION_REQUIRED" };
  }
  const existing = sql.exec(
    "SELECT * FROM orchestrator_outbox_events WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ?",
    input.idempotencyKey, input.tenantId, input.projectId,
  ).toArray()[0];
  if (existing) {
    if (existing.task_id === input.taskId && existing.event_type === input.eventType &&
        existing.payload_json === input.payloadJson) {
      return { enqueued: false, replay: true, event: outboxFromRow(existing) };
    }
    return { enqueued: false, conflict: true, reason: "IDEMPOTENCY_CONFLICT" };
  }
  const eventIdRow = sql.exec(
    "SELECT event_id FROM orchestrator_outbox_events WHERE event_id = ?",
    input.eventId,
  ).toArray()[0];
  if (eventIdRow) return { enqueued: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
  sql.exec(
    "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
    input.eventId, input.idempotencyKey, input.taskId, input.eventType, input.payloadJson,
    input.now, input.now, taskScope.tenant_id, taskScope.project_id,
  );
  const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", input.eventId).toArray()[0];
  return { enqueued: true, event: outboxFromRow(row) };
}

export class OrchestratorLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec("PRAGMA foreign_keys = ON");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_tasks (
        task_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        state TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version > 0),
        task_json TEXT NOT NULL CHECK(json_valid(task_json)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_state ON orchestrator_tasks(state, created_at)");
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_executor_state_created ON orchestrator_tasks(state, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)");
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_executor_created ON orchestrator_tasks(COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_processed_messages (
        message_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json)),
        received_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ACCEPTED','QUARANTINED'))
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_messages_by_task ON orchestrator_processed_messages(task_id, received_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_execution_leases (
        task_id TEXT PRIMARY KEY,
        worker_id TEXT,
        lease_generation INTEGER NOT NULL CHECK(lease_generation >= 0),
        lease_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_claim_candidates (
        task_id TEXT PRIMARY KEY REFERENCES orchestrator_tasks(task_id) ON DELETE CASCADE,
        executor_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_claim_candidates_by_executor_order ON orchestrator_claim_candidates(executor_id, created_at, task_id)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_claim_scan_cursors (
        executor_id TEXT PRIMARY KEY,
        last_created_at INTEGER NOT NULL,
        last_task_id TEXT NOT NULL,
        scan_complete INTEGER NOT NULL CHECK(scan_complete IN (0,1)),
        updated_at INTEGER NOT NULL
      )
    `);
    // Legacy task discovery is performed incrementally by the bounded claim fallback.
    // No full-table scan runs while a Durable Object starts.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_events (
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
        status TEXT NOT NULL CHECK(status IN ('PENDING','IN_PROGRESS','COMPLETED')),
        attempts INTEGER NOT NULL CHECK(attempts >= 0),
        lease_worker_id TEXT,
        lease_generation INTEGER NOT NULL CHECK(lease_generation >= 0),
        lease_until INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_by_status ON orchestrator_outbox_events(status, created_at)");
    const outboxColumns = sql.exec("PRAGMA table_info(orchestrator_outbox_events)").toArray().map(column => column.name);
    if (!outboxColumns.includes("retry_state")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN retry_state TEXT NOT NULL DEFAULT 'READY' CHECK(retry_state IN ('READY','RETRY_WAIT','DEAD_LETTER'))");
    }
    if (!outboxColumns.includes("next_attempt_at")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK(next_attempt_at >= 0)");
    }
    if (!outboxColumns.includes("last_error_code")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN last_error_code TEXT");
    }
    if (!outboxColumns.includes("dead_lettered_at")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN dead_lettered_at INTEGER");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_retry_schedule ON orchestrator_outbox_events(status, retry_state, next_attempt_at, created_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_receipts (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        schema_version INTEGER NOT NULL CHECK(schema_version = 1),
        envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256) = 64),
        consumer_id TEXT NOT NULL,
        received_at INTEGER NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_dead_letters (
        source_queue TEXT NOT NULL,
        message_id TEXT NOT NULL,
        message_attempts INTEGER NOT NULL CHECK(message_attempts BETWEEN 1 AND 100),
        message_timestamp INTEGER NOT NULL,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        body_json TEXT NOT NULL CHECK(json_valid(body_json)),
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (source_queue, message_id)
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_dead_letters_by_time ON orchestrator_outbox_dead_letters(archived_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_consumed_assertions (
        jti TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        role TEXT NOT NULL,
        operation TEXT NOT NULL,
        key_id TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_consumed_assertions_by_expiry ON orchestrator_consumed_assertions(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_consumed_reconciliation_evidence (
        evidence_id TEXT PRIMARY KEY,
        evidence_hash TEXT NOT NULL CHECK(length(evidence_hash) = 64),
        task_id TEXT NOT NULL,
        prior_generation INTEGER NOT NULL CHECK(prior_generation > 0),
        issuer TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_consumed_reconciliation_evidence_by_expiry ON orchestrator_consumed_reconciliation_evidence(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_github_webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        event_name TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_github_deliveries_by_expiry ON orchestrator_github_webhook_deliveries(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_github_business_idempotency (
        idempotency_key TEXT PRIMARY KEY,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        first_delivery_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_github_business_idempotency_by_expiry ON orchestrator_github_business_idempotency(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_owner_consumed_assertions (
        jti TEXT PRIMARY KEY,
        assertion_hash TEXT NOT NULL CHECK(length(assertion_hash) = 64),
        repository_id INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_owner_assertions_by_expiry ON orchestrator_owner_consumed_assertions(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_owner_command_receipts (
        delivery_id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL UNIQUE,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        command_hash TEXT NOT NULL CHECK(length(command_hash) = 64),
        assertion_jti TEXT NOT NULL,
        task_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        repository TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        comment_created_at INTEGER NOT NULL,
        result_json TEXT NOT NULL CHECK(json_valid(result_json)),
        created_at INTEGER NOT NULL
      )
    `);
    const ownerReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_owner_command_receipts)").toArray().map(column => column.name),
    );
    if (!ownerReceiptColumns.has("task_id")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN task_id TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("operation")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN operation TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("repository")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN repository TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("issue_number")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN issue_number INTEGER NOT NULL DEFAULT 0");
    if (!ownerReceiptColumns.has("comment_created_at")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN comment_created_at INTEGER NOT NULL DEFAULT 0");

    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_audit_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        event_type TEXT NOT NULL,
        details_json TEXT NOT NULL CHECK(json_valid(details_json)),
        previous_hash TEXT,
        event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),
        created_at INTEGER NOT NULL
      )
    `);
    const auditColumns = sql.exec("PRAGMA table_info(orchestrator_audit_events)").toArray().map(column => column.name);
    if (!auditColumns.includes("actor_role")) {
      sql.exec("ALTER TABLE orchestrator_audit_events ADD COLUMN actor_role TEXT NOT NULL DEFAULT 'unknown'");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_audit_by_task ON orchestrator_audit_events(task_id, sequence)");

    // Schema v8: additive tenant/project attribution. Existing rows are retained
    // and explicitly isolated under the legacy scope until an authenticated
    // migration maps them to a verified tenant and project.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at INTEGER NOT NULL,
          description TEXT NOT NULL
        )
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 8",
      ).toArray()[0];
      if (applied) return;

      const scopedTables = [
        "orchestrator_tasks",
        "orchestrator_processed_messages",
        "orchestrator_execution_leases",
        "orchestrator_claim_candidates",
        "orchestrator_claim_scan_cursors",
        "orchestrator_outbox_events",
        "orchestrator_outbox_receipts",
        "orchestrator_outbox_dead_letters",
        "orchestrator_consumed_assertions",
        "orchestrator_consumed_reconciliation_evidence",
        "orchestrator_github_webhook_deliveries",
        "orchestrator_github_business_idempotency",
        "orchestrator_owner_consumed_assertions",
        "orchestrator_owner_command_receipts",
        "orchestrator_audit_events",
      ];
      for (const table of scopedTables) {
        const columns = new Set(sql.exec(`PRAGMA table_info(${table})`).toArray().map(column => column.name));
        if (!columns.has("tenant_id")) {
          sql.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '__legacy__'`);
        }
        if (!columns.has("project_id")) {
          sql.exec(`ALTER TABLE ${table} ADD COLUMN project_id TEXT NOT NULL DEFAULT '__legacy__'`);
        }
      }

      // Recover explicit scope only from already-persisted task projections.
      // Missing/invalid legacy attributes never inherit a caller-supplied scope.
      sql.exec(`
        UPDATE orchestrator_tasks
        SET tenant_id = COALESCE(NULLIF(CAST(json_extract(task_json, '$.tenantId') AS TEXT), ''), '__legacy__'),
            project_id = COALESCE(NULLIF(CAST(json_extract(task_json, '$.projectId') AS TEXT), ''), '__legacy__')
      `);
      const taskScopedTables = [
        "orchestrator_processed_messages",
        "orchestrator_execution_leases",
        "orchestrator_claim_candidates",
        "orchestrator_outbox_events",
        "orchestrator_consumed_reconciliation_evidence",
        "orchestrator_owner_consumed_assertions",
        "orchestrator_owner_command_receipts",
        "orchestrator_audit_events",
      ];
      for (const table of taskScopedTables) {
        sql.exec(`
          UPDATE ${table}
          SET tenant_id = COALESCE((
                SELECT task.tenant_id FROM orchestrator_tasks AS task
                WHERE task.task_id = ${table}.task_id
              ), '__legacy__'),
              project_id = COALESCE((
                SELECT task.project_id FROM orchestrator_tasks AS task
                WHERE task.task_id = ${table}.task_id
              ), '__legacy__')
          WHERE task_id IS NOT NULL
        `);
      }
      sql.exec(`
        UPDATE orchestrator_outbox_receipts
        SET tenant_id = COALESCE((
              SELECT event.tenant_id FROM orchestrator_outbox_events AS event
              WHERE event.event_id = orchestrator_outbox_receipts.event_id
            ), '__legacy__'),
            project_id = COALESCE((
              SELECT event.project_id FROM orchestrator_outbox_events AS event
              WHERE event.event_id = orchestrator_outbox_receipts.event_id
            ), '__legacy__')
      `);

      for (const table of scopedTables) {
        sql.exec(`CREATE INDEX IF NOT EXISTS ${table}_by_tenant_project ON ${table}(tenant_id, project_id)`);
      }
      sql.exec(
        "INSERT OR IGNORE INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (8, ?, ?)",
        Date.now(),
        "Add tenant/project attribution to all ledger persistence tables; preserve unmapped records in legacy scope",
      );
    });

    // Schema v9: encode caller idempotency keys as an injective tenant/project
    // tuple. This preserves old global UNIQUE constraints and all primary keys,
    // while allowing independent tenants to reuse the same caller-supplied key.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 9",
      ).toArray()[0];
      if (applied) return;

      const tasks = sql.exec(
        "SELECT task_id, idempotency_key, tenant_id, project_id FROM orchestrator_tasks",
      ).toArray();
      for (const row of tasks) {
        sql.exec(
          "UPDATE orchestrator_tasks SET idempotency_key = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          tenantProjectIdempotencyKey(row.tenant_id, row.project_id, row.idempotency_key),
          row.task_id, row.tenant_id, row.project_id,
        );
      }

      const events = sql.exec(
        "SELECT event_id, idempotency_key, tenant_id, project_id FROM orchestrator_outbox_events",
      ).toArray();
      for (const row of events) {
        sql.exec(
          "UPDATE orchestrator_outbox_events SET idempotency_key = ? WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
          tenantProjectIdempotencyKey(row.tenant_id, row.project_id, row.idempotency_key),
          row.event_id, row.tenant_id, row.project_id,
        );
      }

      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_tasks_by_tenant_project_idempotency ON orchestrator_tasks(tenant_id, project_id, idempotency_key)",
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_outbox_by_tenant_project_idempotency ON orchestrator_outbox_events(tenant_id, project_id, idempotency_key)",
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_claim_candidates_by_scope_executor_order ON orchestrator_claim_candidates(executor_id, tenant_id, project_id, created_at, task_id)",
      );
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (9, ?, ?)",
        Date.now(),
        "Namespace task and outbox idempotency keys by injective tenant/project tuple; preserve existing identifiers and rows",
      );
    }); 

    // Schema v10: scope the bounded legacy-task discovery scan before executor
    // ordering. The v9 executor-only index can walk other tenants' rows before
    // satisfying the LIMIT when worker identifiers are shared across scopes.
    applyIndexMigration(this.ctx, {
      migrationTable: "orchestrator_schema_migrations",
      version: 10,
      statement: "CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_scope_executor_created ON orchestrator_tasks(tenant_id, project_id, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)",
      description: "Index bounded candidate backfill by tenant, project, executor and stable task order",
    });

    // Schema v11: make claim failure diagnostics scope/state selective.
    // The v10 scope/executor index leaves state as a residual predicate for
    // existence probes; this index covers tenant, project, state and executor.
    applyIndexMigration(this.ctx, {
      migrationTable: "orchestrator_schema_migrations",
      version: 11,
      statement: "CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_scope_state_executor_created ON orchestrator_tasks(tenant_id, project_id, state, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)",
      description: "Scope claim diagnostic existence probes by tenant, project, state and executor",
    });

    // Schema v12: remove the superseded task-only tenant/project index.
    // The v10/v11 indexes retain this prefix; other tables keep their v8 indexes.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 12",
      ).toArray()[0];
      if (applied) return;
      sql.exec("DROP INDEX IF EXISTS orchestrator_tasks_by_tenant_project");
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (12, ?, ?)",
        Date.now(),
        "Drop superseded tenant/project index from orchestrator_tasks; retain scoped indexes on other ledger tables",
      );
    });

    // Schema v13: persist monotonic high-water timestamps per worker issuer and Owner.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_ledger_clock (
          clock_domain TEXT PRIMARY KEY CHECK(
            clock_domain IN ('owner','ledger') OR
            (substr(clock_domain, 1, 7) = 'worker:' AND length(clock_domain) BETWEEN 8 AND 167)
          ),
          last_seen_ms INTEGER NOT NULL CHECK(last_seen_ms > 0)
        )
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 13",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (13, ?, ?)",
        Date.now(),
        "Persist per-issuer monotonic assertion clock high-water timestamps",
      );
    });

    // Schema v14: bind each durable Outbox Receipt to the Lease generation
    // that authorized delivery. Existing receipts default to generation 0 and
    // remain explicitly untrusted; they are never promoted during migration.
    this.ctx.storage.transactionSync(() => {
      const receiptColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(column => column.name),
      );
      if (!receiptColumns.has("lease_generation")) {
        sql.exec(
          "ALTER TABLE orchestrator_outbox_receipts ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0)",
        );
      }
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 14",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (14, ?, ?)",
        Date.now(),
        "Bind Outbox receipts to the authorizing Lease generation; keep legacy receipts unverified at generation zero",
      );
    });
    // Schema v15: persist an immutable, one-time Admission Receipt before a
    // Task can enter the claimable projection. Legacy Tasks are not backfilled:
    // they remain unadmitted until an explicit, independently authorized migration.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          action TEXT NOT NULL DEFAULT '' CHECK(action = '' OR length(action) BETWEEN 1 AND 128),
          resource_digest TEXT NOT NULL DEFAULT '' CHECK(resource_digest = '' OR (length(resource_digest) = 64 AND resource_digest NOT GLOB '*[^0-9a-f]*')),
          task_digest TEXT NOT NULL CHECK(length(task_digest) = 64 AND task_digest NOT GLOB '*[^0-9a-f]*'),
          idempotency_key_digest TEXT NOT NULL CHECK(length(idempotency_key_digest) = 64 AND idempotency_key_digest NOT GLOB '*[^0-9a-f]*'),
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch >= 0),
          policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version > 0),
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL CHECK(issued_at > 0),
          expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL CHECK(length(grant_digest) = 64 AND grant_digest NOT GLOB '*[^0-9a-f]*'),
          created_at INTEGER NOT NULL,
          UNIQUE(tenant_id, project_id, idempotency_key_digest)
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)");
      for (const definition of Object.values(TASK_ADMISSION_RECEIPT_TRIGGER_DEFINITIONS)) {
        sql.exec(definition);
      }
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 15",
      ).toArray()[0];
      if (applied) return;

      // The quarantine below is a one-time migration effect, not a recurring
      // repair loop. All runtime entry points independently fail closed for
      // Tasks without an Admission Receipt after this marker is committed.
      // Legacy Tasks without an Admission Receipt are quarantined from the
      // claim index. No synthetic Receipt is created during this migration.
      sql.exec(`
        DELETE FROM orchestrator_claim_candidates
        WHERE NOT EXISTS (
          SELECT 1 FROM orchestrator_task_admission_receipts AS admission
          WHERE admission.task_id = orchestrator_claim_candidates.task_id
            AND admission.tenant_id = orchestrator_claim_candidates.tenant_id
            AND admission.project_id = orchestrator_claim_candidates.project_id
        )
      `);
      // Old in-flight/pending delivery attempts without an Admission Receipt
      // are quarantined. Incrementing the generation fences any late Publisher
      // acknowledgement from before this migration.
      const admissionMigrationNow = Date.now();
      // Invalidate every pre-Admission execution Lease. A late worker's
      // generation cannot renew, release, or transition after this boundary.
      sql.exec(`
        UPDATE orchestrator_execution_leases
        SET worker_id = NULL,
            lease_generation = lease_generation + 1,
            lease_until = 0,
            updated_at = ?
        WHERE (worker_id IS NOT NULL OR lease_until != 0)
          AND NOT EXISTS (
            SELECT 1 FROM orchestrator_task_admission_receipts AS admission
            WHERE admission.task_id = orchestrator_execution_leases.task_id
              AND admission.tenant_id = orchestrator_execution_leases.tenant_id
              AND admission.project_id = orchestrator_execution_leases.project_id
          )
      `, admissionMigrationNow);
      sql.exec(`
        UPDATE orchestrator_outbox_events
        SET status = 'PENDING',
            retry_state = 'DEAD_LETTER',
            last_error_code = 'TASK_ADMISSION_REQUIRED',
            dead_lettered_at = COALESCE(dead_lettered_at, ?),
            lease_worker_id = NULL,
            lease_generation = lease_generation + 1,
            lease_until = 0,
            updated_at = ?
        WHERE retry_state != 'DEAD_LETTER'
          AND NOT EXISTS (
            SELECT 1 FROM orchestrator_task_admission_receipts AS admission
            WHERE admission.task_id = orchestrator_outbox_events.task_id
              AND admission.tenant_id = orchestrator_outbox_events.tenant_id
              AND admission.project_id = orchestrator_outbox_events.project_id
          )
      `, admissionMigrationNow, admissionMigrationNow);
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (15, ?, ?)",
        Date.now(),
        "Require an immutable TenantDirectory-signed Admission Receipt for every newly created Task; atomically persist Task, Receipt and admission Outbox event",
      );
    });

    // Schema v16: persist the authorization action and resource digest captured
    // by the Admission Grant. Legacy v15 rows remain empty and non-executable.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 16",
      ).toArray()[0];
      if (applied) return;
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
          .toArray().map(row => row.name),
      );
      if (!columns.has("action")) {
        sql.exec("ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN action TEXT NOT NULL DEFAULT '' CHECK(action = '' OR length(action) BETWEEN 1 AND 128)");
      }
      if (!columns.has("resource_digest")) {
        sql.exec("ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN resource_digest TEXT NOT NULL DEFAULT '' CHECK(resource_digest = '' OR (length(resource_digest) = 64 AND resource_digest NOT GLOB '*[^0-9a-f]*'))");
      }
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (16, ?, ?)",
        Date.now(),
        "Bind Admission Receipts to the exact authorized action and resource digest; preserve legacy rows as unscoped",
      );
    });


    // Schema v17: bind each committed Lease generation to one immutable,
    // tenant-scoped Start Reservation and its one-time Ed25519 Permit JTI.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 17",
      ).toArray()[0];
      const leaseColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_execution_leases)").toArray().map(row => row.name),
      );
      if (!leaseColumns.has("start_reservation_id")) {
        sql.exec("ALTER TABLE orchestrator_execution_leases ADD COLUMN start_reservation_id TEXT");
      }
      if (!leaseColumns.has("execution_permit_jti")) {
        sql.exec("ALTER TABLE orchestrator_execution_leases ADD COLUMN execution_permit_jti TEXT");
      }
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_execution_start_receipts (" +
        "start_reservation_id TEXT PRIMARY KEY, permit_jti TEXT NOT NULL UNIQUE, " +
        "task_id TEXT NOT NULL REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT, " +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, executor_id TEXT NOT NULL, " +
        "lease_generation INTEGER NOT NULL CHECK(lease_generation > 0), " +
        "request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
        "permit_digest TEXT NOT NULL CHECK(length(permit_digest) = 64 AND permit_digest NOT GLOB '*[^0-9a-f]*'), " +
        "issued_at INTEGER NOT NULL CHECK(issued_at > 0), " +
        "expires_at INTEGER NOT NULL CHECK(expires_at > issued_at), " +
        "consumed_at INTEGER NOT NULL CHECK(consumed_at > 0), " +
        "UNIQUE(task_id, tenant_id, project_id, lease_generation))"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_receipts_by_scope " +
        "ON orchestrator_execution_start_receipts(tenant_id, project_id, task_id, lease_generation)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_receipts_no_update " +
        "BEFORE UPDATE ON orchestrator_execution_start_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_RECEIPT_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_receipts_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_RECEIPT_IMMUTABLE'); END"
      );
      if (!applied) {
        // A pre-v17 active Lease has no cryptographically bound Directory
        // reservation. Fence it exactly once at the migration boundary so an
        // old Worker cannot renew or release it after Start Permits become
        // mandatory. Do not synthesize receipts or authorization metadata.
        const unsafeLegacyLease = sql.exec(
          "SELECT task_id FROM orchestrator_execution_leases AS lease " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0 OR " +
          "lease.start_reservation_id IS NOT NULL OR lease.execution_permit_jti IS NOT NULL) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ") AND lease.lease_generation >= 9007199254740991 LIMIT 1"
        ).toArray()[0];
        if (unsafeLegacyLease) {
          throw fail(
            "Schema v17 cannot safely fence a legacy Lease generation outside the supported integer range.",
            "LEDGER_SCHEMA_CORRUPT",
          );
        }
        const fenceAt = Date.now();
        sql.exec(
          "UPDATE orchestrator_execution_leases AS lease " +
          "SET worker_id = NULL, lease_generation = lease_generation + 1, " +
          "lease_until = 0, updated_at = ?, start_reservation_id = NULL, execution_permit_jti = NULL " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0 OR " +
          "lease.start_reservation_id IS NOT NULL OR lease.execution_permit_jti IS NOT NULL) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ")",
          fenceAt,
        );
        const remainingUnboundLease = sql.exec(
          "SELECT task_id FROM orchestrator_execution_leases AS lease " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ") LIMIT 1"
        ).toArray()[0];
        if (remainingUnboundLease) {
          throw fail("Schema v17 left an active Lease without a committed Start Permit receipt.", "LEDGER_SCHEMA_CORRUPT");
        }
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (17, ?, ?)",
          fenceAt,
          "Bind new Lease generations to immutable Start Permit receipts; fence pre-v17 active Leases once and preserve legacy rows without fabricated authorization",
        );
      }
    });
    const executionStartSchema = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_receipts'"
    ).toArray();
    const executionStartTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'orchestrator_execution_start_receipts_no_update','orchestrator_execution_start_receipts_no_delete')"
    ).toArray();
    const executionLeaseColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_execution_leases)").toArray().map(row => row.name),
    );
    if (executionStartSchema.length !== 1 || executionStartTriggers.length !== 2 ||
        !executionLeaseColumns.has("start_reservation_id") ||
        !executionLeaseColumns.has("execution_permit_jti")) {
      throw fail("Schema version 17 requires immutable execution-start receipts and Lease permit bindings.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v18 adds a durable idempotency identity for each logical claim.
    // Existing v17 receipts remain NULL; no historical operation ID is guessed.
    applyNullableUniqueColumnMigration(this.ctx, {
      migrationTable: "orchestrator_schema_migrations",
      version: 18,
      table: "orchestrator_execution_start_receipts",
      column: "claim_operation_id",
      index: "orchestrator_execution_start_claim_operation_unique",
      indexColumns: ["tenant_id", "project_id", "claim_operation_id"],
      description: "Bind immutable Start Permit receipts to a caller-signed logical Claim Operation ID; preserve legacy rows as NULL",
    });
    const claimOperationColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_execution_start_receipts)")
        .toArray().map(row => row.name),
    );
    const claimOperationIndex = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='orchestrator_execution_start_claim_operation_unique'",
    ).toArray();
    if (!claimOperationColumns.has("claim_operation_id") || claimOperationIndex.length !== 1) {
      throw fail("Schema version 18 requires the unique claim-operation receipt index.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v19 records every Directory reservation that Ledger cannot
    // finalize because the Task, Admission Receipt, or Lease snapshot changed.
    // These append-only fences burn the reserved generation without deleting
    // or mutating the immutable TenantDirectory reservation.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 19",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_execution_start_fence_events (" +
          "start_reservation_id TEXT PRIMARY KEY, " +
          "request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
          "task_id TEXT NOT NULL, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, claim_operation_id TEXT NOT NULL, " +
          "lease_generation INTEGER NOT NULL CHECK(lease_generation > 0), " +
          "preflight_task_version INTEGER NOT NULL CHECK(preflight_task_version > 0), " +
          "observed_task_version INTEGER, " +
          "preflight_lease_generation INTEGER NOT NULL CHECK(preflight_lease_generation >= 0), " +
          "observed_lease_generation INTEGER, " +
          "reason TEXT NOT NULL CHECK(reason IN ('TASK_SNAPSHOT_CHANGED','ADMISSION_RECEIPT_CHANGED','LEASE_SNAPSHOT_CHANGED','LEASE_GENERATION_CHANGED')), " +
          "created_at INTEGER NOT NULL CHECK(created_at > 0), " +
          "UNIQUE(tenant_id, project_id, task_id, lease_generation))"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_fences_by_task " +
        "ON orchestrator_execution_start_fence_events(tenant_id, project_id, task_id, lease_generation)"
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_execution_start_fences_by_operation " +
        "ON orchestrator_execution_start_fence_events(tenant_id, project_id, claim_operation_id)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_fences_no_update " +
        "BEFORE UPDATE ON orchestrator_execution_start_fence_events " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_FENCE_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_fences_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_fence_events " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_FENCE_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (19, ?, ?)",
          Date.now(),
          "Persist append-only Ledger fences for stale immutable Directory Start Reservations and advance future Lease generations without mutating Directory history",
        );
      }
    });
    const fenceTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_fence_events'",
    ).toArray();
    const fenceTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_execution_start_fences_no_update','orchestrator_execution_start_fences_no_delete')",
    ).toArray();
    if (fenceTable.length !== 1 || fenceTriggers.length !== 2) {
      throw fail("Schema version 19 requires append-only execution-start fence events.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v20 persists the Ledger's claim intent before the Directory RPC.
    // A prepared intent survives DO eviction; stale intents are terminally
    // fenced so a late Phase-C response can never commit an obsolete Lease.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 20",
      ).toArray()[0];
      sql.exec(`CREATE TABLE IF NOT EXISTS orchestrator_execution_start_attempts (
        start_reservation_id TEXT PRIMARY KEY,
        request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
        tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
        claim_operation_id TEXT NOT NULL, executor_id TEXT NOT NULL,
        lease_generation INTEGER NOT NULL CHECK(lease_generation > 0),
        task_digest TEXT NOT NULL CHECK(length(task_digest) = 64 AND task_digest NOT GLOB '*[^0-9a-f]*'),
        admission_receipt_digest TEXT NOT NULL CHECK(length(admission_receipt_digest) = 64 AND admission_receipt_digest NOT GLOB '*[^0-9a-f]*'),
        lease_digest TEXT NOT NULL CHECK(length(lease_digest) = 64 AND lease_digest NOT GLOB '*[^0-9a-f]*'),
        preflight_task_version INTEGER NOT NULL CHECK(preflight_task_version > 0),
        preflight_task_state TEXT NOT NULL CHECK(preflight_task_state IN ('SCHEDULED','RUNNING','VERIFYING')),
        preflight_task_updated_at INTEGER NOT NULL CHECK(preflight_task_updated_at > 0),
        preflight_lease_generation INTEGER NOT NULL CHECK(preflight_lease_generation >= 0),
        status TEXT NOT NULL CHECK(status IN ('PREPARED','COMMITTED','FENCED','REJECTED')),
        fence_reason TEXT CHECK(fence_reason IS NULL OR fence_reason IN ('TASK_SNAPSHOT_CHANGED','ADMISSION_RECEIPT_CHANGED','LEASE_SNAPSHOT_CHANGED','LEASE_GENERATION_CHANGED')),
        created_at INTEGER NOT NULL CHECK(created_at > 0), updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
        UNIQUE(tenant_id, project_id, claim_operation_id)
      )`);
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_execution_start_attempts_one_prepared_generation " +
          "ON orchestrator_execution_start_attempts(tenant_id, project_id, task_id, lease_generation) " +
          "WHERE status = 'PREPARED'"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_attempts_by_task " +
          "ON orchestrator_execution_start_attempts(tenant_id, project_id, task_id, status, lease_generation)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_attempts_transition_guard " +
        "BEFORE UPDATE ON orchestrator_execution_start_attempts " +
        "WHEN OLD.status <> 'PREPARED' OR NEW.status NOT IN ('COMMITTED','FENCED','REJECTED') OR " +
        "NEW.start_reservation_id IS NOT OLD.start_reservation_id OR NEW.request_digest IS NOT OLD.request_digest OR " +
        "NEW.tenant_id IS NOT OLD.tenant_id OR NEW.project_id IS NOT OLD.project_id OR NEW.task_id IS NOT OLD.task_id OR " +
        "NEW.claim_operation_id IS NOT OLD.claim_operation_id OR NEW.executor_id IS NOT OLD.executor_id OR " +
        "NEW.lease_generation IS NOT OLD.lease_generation OR NEW.task_digest IS NOT OLD.task_digest OR " +
        "NEW.admission_receipt_digest IS NOT OLD.admission_receipt_digest OR NEW.lease_digest IS NOT OLD.lease_digest OR " +
        "NEW.preflight_task_version IS NOT OLD.preflight_task_version OR NEW.preflight_task_state IS NOT OLD.preflight_task_state OR " +
        "NEW.preflight_task_updated_at IS NOT OLD.preflight_task_updated_at OR " +
        "NEW.preflight_lease_generation IS NOT OLD.preflight_lease_generation OR NEW.created_at IS NOT OLD.created_at OR " +
        "NEW.updated_at < OLD.updated_at OR " +
        "(NEW.status = 'FENCED' AND NEW.fence_reason IS NULL) OR " +
        "(NEW.status <> 'FENCED' AND NEW.fence_reason IS NOT NULL) " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_ATTEMPT_TRANSITION_INVALID'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_attempts_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_attempts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_ATTEMPT_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (20, ?, ?)",
          Date.now(),
          "Persist pre-Directory execution-start intent with one-way terminal transitions for eviction-safe reservation recovery",
        );
      }
    });
    const attemptTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_attempts'",
    ).toArray();
    const attemptTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_execution_start_attempts_transition_guard','orchestrator_execution_start_attempts_no_delete')",
    ).toArray();
    const attemptIndexes = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN (" +
        "'orchestrator_execution_start_attempts_one_prepared_generation'," +
        "'orchestrator_execution_start_attempts_by_task')",
    ).toArray();
    if (attemptTable.length !== 1 || attemptTriggers.length !== 2 || attemptIndexes.length !== 2) {
      throw fail("Schema version 20 requires durable execution-start attempts and one-way transition guards.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v21 adds a partial, scope-leading index for bounded expired-Lease
    // reconciliation. It is additive and does not rewrite or reclassify Lease rows.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 21",
      ).toArray()[0];
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_leases_by_scope_expiry_task " +
          "ON orchestrator_execution_leases(tenant_id, project_id, lease_until, task_id) " +
          "WHERE worker_id IS NOT NULL"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (21, ?, ?)",
          Date.now(),
          "Add partial tenant/project/expiry index for bounded expired-Lease reconciliation",
        );
      }
    });
    if (!hasExpectedReconciliationIndex(sql)) {
      throw fail("Schema version 21 requires the exact partial scope/expiry Lease index definition.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v22 stores immutable, Task/commit/evidence-bound completion review
    // requests. The request is local to this Ledger transaction; reviewer
    // identity and review-lease acquisition are separate trust-boundary work.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_completion_review_requests (
          review_request_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_version INTEGER NOT NULL CHECK(task_version > 0),
          executor_id TEXT NOT NULL,
          commit_sha TEXT NOT NULL CHECK(length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
          evidence_digest TEXT NOT NULL CHECK(length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
          policy_version TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('PENDING','IN_PROGRESS','ACCEPTED','REJECTED','DISPUTED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(tenant_id, project_id, task_id, task_version)
        )
      `);
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_completion_review_requests_by_scope_status " +
          "ON orchestrator_completion_review_requests(tenant_id, project_id, status, created_at, review_request_id)"
      );
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_completion_review_requests_immutable_fields
        BEFORE UPDATE OF review_request_id, task_id, tenant_id, project_id, task_version,
          executor_id, commit_sha, evidence_digest, policy_version, created_at
        ON orchestrator_completion_review_requests
        BEGIN
          SELECT RAISE(ABORT, 'completion review request claims are immutable');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_completion_review_requests_no_delete
        BEFORE DELETE ON orchestrator_completion_review_requests
        BEGIN
          SELECT RAISE(ABORT, 'completion review requests cannot be deleted');
        END
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 22",
      ).toArray()[0];
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (22, ?, ?)",
          Date.now(),
          "Persist immutable Task/commit/evidence-bound completion review requests",
        );
      }

      // Add an unpredictable, immutable challenge for the isolated Reviewer.
      const reviewRequestColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_completion_review_requests)")
          .toArray().map(column => column.name),
      );
      if (!reviewRequestColumns.has("challenge_nonce")) {
        sql.exec(
          "ALTER TABLE orchestrator_completion_review_requests " +
          "ADD COLUMN challenge_nonce TEXT NOT NULL DEFAULT '' " +
          "CHECK(challenge_nonce = '' OR (length(challenge_nonce) = 43 AND challenge_nonce NOT GLOB '*[^A-Za-z0-9_-]*'))",
        );
      }
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_completion_review_requests_immutable_fields");
      sql.exec(`
        CREATE TRIGGER orchestrator_completion_review_requests_immutable_fields
        BEFORE UPDATE OF review_request_id, task_id, tenant_id, project_id, task_version,
          executor_id, commit_sha, evidence_digest, policy_version, challenge_nonce, created_at
        ON orchestrator_completion_review_requests
        BEGIN
          SELECT RAISE(ABORT, 'completion review request claims are immutable');
        END
      `);

      // Schema v23 adds a distinct receiver-side Reviewer Lease. It is not
      // interchangeable with the Executor's execution Lease.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_completion_review_leases (
          review_request_id TEXT PRIMARY KEY NOT NULL,
          reviewer_id TEXT,
          lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0),
          lease_until INTEGER NOT NULL DEFAULT 0 CHECK(lease_until >= 0),
          updated_at INTEGER NOT NULL,
          CHECK(
            (reviewer_id IS NULL AND lease_until = 0) OR
            (reviewer_id IS NOT NULL AND lease_until > 0)
          )
        )
      `);
      const reviewLeaseMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 23",
      ).toArray()[0];
      if (!reviewLeaseMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (23, ?, ?)",
          Date.now(),
          "Add isolated completion Reviewer Lease state",
        );
      }

      // Schema v24 persists one immutable receipt per review-request/lease generation.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_completion_review_receipts (
          receipt_id TEXT PRIMARY KEY NOT NULL,
          review_request_id TEXT NOT NULL REFERENCES orchestrator_completion_review_requests(review_request_id),
          task_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_version INTEGER NOT NULL CHECK(task_version > 0),
          task_version_after INTEGER NOT NULL CHECK(task_version_after >= task_version),
          reviewer_id TEXT NOT NULL,
          lease_generation INTEGER NOT NULL CHECK(lease_generation > 0),
          review_outcome TEXT NOT NULL CHECK(review_outcome IN (
            'SUPPORTED','PROVISIONALLY_SUPPORTED','UNKNOWN','DISPUTED','REJECTED'
          )),
          review_report_digest TEXT NOT NULL CHECK(length(review_report_digest) = 64 AND review_report_digest NOT GLOB '*[^0-9a-f]*'),
          review_report_json TEXT NOT NULL CHECK(json_valid(review_report_json)),
          commit_sha TEXT NOT NULL CHECK(length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
          evidence_digest TEXT NOT NULL CHECK(length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
          policy_version TEXT NOT NULL,
          reviewer_key_id TEXT NOT NULL,
          reviewer_jti TEXT NOT NULL UNIQUE,
          assertion_digest TEXT NOT NULL CHECK(length(assertion_digest) = 64 AND assertion_digest NOT GLOB '*[^0-9a-f]*'),
          task_state_before TEXT NOT NULL,
          task_state_after TEXT NOT NULL,
          request_status_after TEXT NOT NULL CHECK(request_status_after IN ('IN_PROGRESS','ACCEPTED','REJECTED','DISPUTED')),
          created_at INTEGER NOT NULL,
          UNIQUE(review_request_id, lease_generation)
        )
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_completion_review_receipts_immutable_fields
        BEFORE UPDATE ON orchestrator_completion_review_receipts
        BEGIN
          SELECT RAISE(ABORT, 'completion review receipts are immutable');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_completion_review_receipts_no_delete
        BEFORE DELETE ON orchestrator_completion_review_receipts
        BEGIN
          SELECT RAISE(ABORT, 'completion review receipts cannot be deleted');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_completion_review_receipts_no_replace
        BEFORE INSERT ON orchestrator_completion_review_receipts
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_completion_review_receipts
          WHERE receipt_id = NEW.receipt_id
             OR (review_request_id = NEW.review_request_id AND lease_generation = NEW.lease_generation)
             OR reviewer_jti = NEW.reviewer_jti
        )
        BEGIN
          SELECT RAISE(ABORT, 'completion review receipts cannot be replaced');
        END
      `);
      const reviewReceiptMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 24",
      ).toArray()[0];
      if (!reviewReceiptMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (24, ?, ?)",
          Date.now(),
          "Persist immutable signed completion review receipts",
        );
      }

      // Schema v25 stores the current membership authorization fence and
      // immutable receipts for signed cross-object revocation transitions.
      const revocationMigrationBefore = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version=25",
      ).toArray()[0];
      const fenceTableBefore = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_membership_authorization_fences'",
      ).toArray()[0];
      const revocationReceiptTableBefore = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_membership_revocation_receipts'",
      ).toArray()[0];
      const revocationTriggersBefore = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
          "'orchestrator_membership_authorization_fences_no_delete'," +
          "'orchestrator_membership_authorization_fences_no_replace'," +
          "'orchestrator_membership_authorization_fences_insert_guard'," +
          "'orchestrator_membership_authorization_fences_transition_guard'," +
          "'orchestrator_membership_revocation_receipts_insert_guard'," +
          "'orchestrator_membership_revocation_receipts_immutable_fields'," +
          "'orchestrator_membership_revocation_receipts_no_delete'," +
          "'orchestrator_membership_revocation_receipts_no_replace')",
      ).toArray();
      if (revocationMigrationBefore &&
          (!fenceTableBefore || !revocationReceiptTableBefore || revocationTriggersBefore.length !== 8)) {
        throw fail("Ledger schema version 25 is missing required membership revocation storage guards.", "LEDGER_SCHEMA_CORRUPT");
      }
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_membership_authorization_fences (
          tenant_id TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          authorization_epoch INTEGER NOT NULL CHECK(authorization_epoch > 0),
          transition_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL CHECK(updated_at > 0),
          PRIMARY KEY(tenant_id, membership_id)
        )
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_authorization_fences_no_delete
        BEFORE DELETE ON orchestrator_membership_authorization_fences
        BEGIN
          SELECT RAISE(ABORT, 'membership authorization fences cannot be deleted');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_authorization_fences_no_replace
        BEFORE INSERT ON orchestrator_membership_authorization_fences
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_membership_authorization_fences
          WHERE tenant_id=NEW.tenant_id AND membership_id=NEW.membership_id
        )
        BEGIN
          SELECT RAISE(ABORT, 'membership authorization fences cannot be replaced');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_authorization_fences_insert_guard
        BEFORE INSERT ON orchestrator_membership_authorization_fences
        WHEN NOT EXISTS (
          SELECT 1 FROM orchestrator_membership_revocation_receipts r
          WHERE r.transition_id=NEW.transition_id AND r.tenant_id=NEW.tenant_id
            AND r.membership_id=NEW.membership_id AND r.principal_id=NEW.principal_id
            AND r.membership_version=NEW.membership_version
            AND r.authorization_epoch=NEW.authorization_epoch
            AND r.previous_authorization_epoch=0
        )
        BEGIN
          SELECT RAISE(ABORT, 'membership authorization fence requires a matching transition receipt');
        END
      `);
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_membership_authorization_fences_transition_guard");
      sql.exec(`
        CREATE TRIGGER orchestrator_membership_authorization_fences_transition_guard
        BEFORE UPDATE ON orchestrator_membership_authorization_fences
        WHEN OLD.tenant_id <> NEW.tenant_id OR OLD.membership_id <> NEW.membership_id OR
          OLD.principal_id <> NEW.principal_id OR
          NEW.transition_id = OLD.transition_id OR
          NEW.updated_at <= OLD.updated_at OR
          NEW.membership_version <> OLD.membership_version + 1 OR
          NEW.authorization_epoch <> OLD.authorization_epoch + 1 OR
          NOT EXISTS (
            SELECT 1 FROM orchestrator_membership_revocation_receipts r
            WHERE r.transition_id=NEW.transition_id AND r.tenant_id=NEW.tenant_id
              AND r.membership_id=NEW.membership_id AND r.principal_id=NEW.principal_id
              AND r.previous_membership_version=OLD.membership_version
              AND r.previous_authorization_epoch=OLD.authorization_epoch
              AND r.membership_version=NEW.membership_version
              AND r.authorization_epoch=NEW.authorization_epoch
          )
        BEGIN
          SELECT RAISE(ABORT, 'membership authorization fence transition is invalid');
        END
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_membership_revocation_receipts (
          receipt_id TEXT PRIMARY KEY NOT NULL,
          transition_id TEXT NOT NULL UNIQUE,
          transition_jti TEXT NOT NULL UNIQUE,
          transition_key_id TEXT NOT NULL,
          payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
          tenant_id TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          previous_membership_version INTEGER NOT NULL CHECK(previous_membership_version > 0),
          membership_version INTEGER NOT NULL CHECK(membership_version = previous_membership_version + 1),
          previous_authorization_epoch INTEGER NOT NULL CHECK(previous_authorization_epoch >= 0),
          authorization_epoch INTEGER NOT NULL CHECK(authorization_epoch = previous_authorization_epoch + 1),
          fenced_lease_count INTEGER NOT NULL CHECK(fenced_lease_count >= 0),
          committed_at INTEGER NOT NULL CHECK(committed_at > 0)
        )
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_revocation_receipts_insert_guard
        BEFORE INSERT ON orchestrator_membership_revocation_receipts
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_membership_authorization_fences f
          WHERE f.tenant_id=NEW.tenant_id AND f.membership_id=NEW.membership_id
            AND (f.principal_id<>NEW.principal_id OR
              f.membership_version<>NEW.previous_membership_version OR
              f.authorization_epoch<>NEW.previous_authorization_epoch)
        ) OR (
          NOT EXISTS (
            SELECT 1 FROM orchestrator_membership_authorization_fences f
            WHERE f.tenant_id=NEW.tenant_id AND f.membership_id=NEW.membership_id
          ) AND NEW.previous_authorization_epoch<>0
        )
        BEGIN
          SELECT RAISE(ABORT, 'membership revocation receipt transition is out of order');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_revocation_receipts_immutable_fields
        BEFORE UPDATE ON orchestrator_membership_revocation_receipts
        BEGIN
          SELECT RAISE(ABORT, 'membership revocation receipts are immutable');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_revocation_receipts_no_delete
        BEFORE DELETE ON orchestrator_membership_revocation_receipts
        BEGIN
          SELECT RAISE(ABORT, 'membership revocation receipts cannot be deleted');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_membership_revocation_receipts_no_replace
        BEFORE INSERT ON orchestrator_membership_revocation_receipts
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_membership_revocation_receipts
          WHERE receipt_id=NEW.receipt_id OR transition_id=NEW.transition_id OR transition_jti=NEW.transition_jti
        )
        BEGIN
          SELECT RAISE(ABORT, 'membership revocation receipts cannot be replaced');
        END
      `);
      const revocationFenceMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 25",
      ).toArray()[0];
      if (!revocationFenceMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (25, ?, ?)",
          Date.now(),
          "Add immutable membership revocation fences and receipts",
        );
      }

      // Schema v26 consumes one Directory-signed Lease-renewal Permit in the
      // same transaction as the Lease extension. This migration is deliberately
      // append-only: legacy active Leases are not granted synthetic renewals.
      const leaseRenewalMigrationBefore = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version=26",
      ).toArray()[0];
      const leaseRenewalTableBefore = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_lease_renewal_receipts'",
      ).toArray()[0];
      const leaseRenewalTriggersBefore = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
          "'orchestrator_lease_renewal_receipts_no_update'," +
          "'orchestrator_lease_renewal_receipts_no_delete'," +
          "'orchestrator_lease_renewal_receipts_no_replace'," +
          "'orchestrator_lease_renewal_receipts_insert_guard')",
      ).toArray();
      if (leaseRenewalMigrationBefore &&
          (!leaseRenewalTableBefore || leaseRenewalTriggersBefore.length !== 4)) {
        throw fail("Ledger schema version 26 is missing required Lease-renewal receipt storage guards.", "LEDGER_SCHEMA_CORRUPT");
      }
      sql.exec(`CREATE TABLE IF NOT EXISTS orchestrator_lease_renewal_receipts (
        lease_renewal_reservation_id TEXT PRIMARY KEY NOT NULL,
        permit_jti TEXT NOT NULL UNIQUE,
        request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
        permit_digest TEXT NOT NULL CHECK(length(permit_digest)=64 AND permit_digest NOT GLOB '*[^0-9a-f]*'),
        tenant_id TEXT NOT NULL, project_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
        principal_id TEXT NOT NULL, membership_id TEXT NOT NULL, membership_version INTEGER NOT NULL CHECK(membership_version>0),
        worker_id TEXT NOT NULL, action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 128),
        task_digest TEXT NOT NULL CHECK(length(task_digest)=64 AND task_digest NOT GLOB '*[^0-9a-f]*'),
        task_version INTEGER NOT NULL CHECK(task_version>0), task_state TEXT NOT NULL CHECK(task_state IN ('SCHEDULED','RUNNING','VERIFYING')),
        lease_generation INTEGER NOT NULL CHECK(lease_generation>0), observed_lease_until INTEGER NOT NULL CHECK(observed_lease_until>0),
        lease_ms INTEGER NOT NULL CHECK(lease_ms BETWEEN 1 AND 86400000), renewal_operation_id TEXT NOT NULL,
        renewed_lease_until INTEGER NOT NULL CHECK(renewed_lease_until>observed_lease_until),
        permit_issued_at INTEGER NOT NULL CHECK(permit_issued_at>0), permit_expires_at INTEGER NOT NULL CHECK(permit_expires_at>permit_issued_at),
        consumed_at INTEGER NOT NULL CHECK(consumed_at>0),
        UNIQUE(tenant_id,project_id,renewal_operation_id)
      )`);
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_lease_renewal_receipts_by_scope " +
          "ON orchestrator_lease_renewal_receipts(tenant_id,project_id,task_id,consumed_at)",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_lease_renewal_receipts_no_update " +
          "BEFORE UPDATE ON orchestrator_lease_renewal_receipts " +
          "BEGIN SELECT RAISE(ABORT, 'LEASE_RENEWAL_RECEIPT_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_lease_renewal_receipts_no_delete " +
          "BEFORE DELETE ON orchestrator_lease_renewal_receipts " +
          "BEGIN SELECT RAISE(ABORT, 'LEASE_RENEWAL_RECEIPT_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_lease_renewal_receipts_no_replace " +
          "BEFORE INSERT ON orchestrator_lease_renewal_receipts " +
          "WHEN EXISTS (" +
            "SELECT 1 FROM orchestrator_lease_renewal_receipts " +
            "WHERE lease_renewal_reservation_id=NEW.lease_renewal_reservation_id " +
            "OR permit_jti=NEW.permit_jti " +
            "OR (tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND renewal_operation_id=NEW.renewal_operation_id)) " +
          "BEGIN SELECT RAISE(ABORT, 'LEASE_RENEWAL_RECEIPT_IMMUTABLE'); END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_lease_renewal_receipts_insert_guard " +
        "BEFORE INSERT ON orchestrator_lease_renewal_receipts " +
        "WHEN NOT EXISTS (" +
          "SELECT 1 FROM orchestrator_tasks t " +
          "JOIN orchestrator_task_admission_receipts a ON a.task_id=t.task_id " +
            "AND a.tenant_id=t.tenant_id AND a.project_id=t.project_id " +
          "JOIN orchestrator_execution_leases l ON l.task_id=t.task_id " +
            "AND l.tenant_id=t.tenant_id AND l.project_id=t.project_id " +
          "WHERE t.task_id=NEW.task_id AND t.tenant_id=NEW.tenant_id AND t.project_id=NEW.project_id " +
            "AND t.version=NEW.task_version AND t.state=NEW.task_state " +
            "AND a.principal_id=NEW.principal_id AND a.membership_id=NEW.membership_id " +
            "AND a.membership_version=NEW.membership_version " +
            "AND a.task_digest=NEW.task_digest " +
            "AND COALESCE(json_extract(t.task_json,'$.executorId'),json_extract(t.task_json,'$.assignedAgentId'))=NEW.worker_id " +
            "AND l.worker_id=NEW.worker_id AND l.lease_generation=NEW.lease_generation " +
            "AND l.lease_until=NEW.renewed_lease_until) " +
        "BEGIN SELECT RAISE(ABORT, 'LEASE_RENEWAL_RECEIPT_SCOPE_MISMATCH'); END",
      );
      const leaseRenewalMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version=26",
      ).toArray()[0];
      if (!leaseRenewalMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (26, ?, ?)",
          Date.now(),
          "Consume Directory-signed Lease-renewal Permits atomically with Lease updates",
        );
      }
      const leaseRenewalTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_lease_renewal_receipts'",
      ).toArray();
      const leaseRenewalTriggers = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
          "'orchestrator_lease_renewal_receipts_no_update'," +
          "'orchestrator_lease_renewal_receipts_no_delete'," +
          "'orchestrator_lease_renewal_receipts_no_replace'," +
          "'orchestrator_lease_renewal_receipts_insert_guard')",
      ).toArray();
      if (leaseRenewalTable.length !== 1 || leaseRenewalTriggers.length !== 4) {
        throw fail("Ledger schema version 26 requires immutable Lease-renewal receipt storage and all integrity guards.", "LEDGER_SCHEMA_CORRUPT");
      }

      // Schema v27 records the exact policy authorization that allowed a
      // PROVISIONALLY_SUPPORTED review to move a Task into COMPLETED. Legacy
      // rows receive conservative false/empty defaults and are never inferred
      // to have had provisional-completion authorization.
      const completionReceiptColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_completion_review_receipts)")
          .toArray().map(column => column.name),
      );
      if (!completionReceiptColumns.has("provisional_completion_authorized")) {
        sql.exec(
          "ALTER TABLE orchestrator_completion_review_receipts " +
          "ADD COLUMN provisional_completion_authorized INTEGER NOT NULL DEFAULT 0 " +
          "CHECK(provisional_completion_authorized IN (0,1))",
        );
      }
      if (!completionReceiptColumns.has("provisional_completion_policy_version")) {
        sql.exec(
          "ALTER TABLE orchestrator_completion_review_receipts " +
          "ADD COLUMN provisional_completion_policy_version TEXT NOT NULL DEFAULT ''",
        );
      }
      const provisionalPolicyMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version=27",
      ).toArray()[0];
      if (!provisionalPolicyMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (27, ?, ?)",
          Date.now(),
          "Persist explicit provisional-completion policy authorization in immutable review receipts",
        );
      }
      const verifiedCompletionReceiptColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_completion_review_receipts)")
          .toArray().map(column => column.name),
      );
      if (!verifiedCompletionReceiptColumns.has("provisional_completion_authorized") ||
          !verifiedCompletionReceiptColumns.has("provisional_completion_policy_version")) {
        throw fail("Ledger schema version 27 requires durable provisional-completion authorization fields.", "LEDGER_SCHEMA_CORRUPT");
      }

      // Schema v28 makes Reviewer assertion provenance durable in the immutable
      // completion receipt. Legacy rows remain NULL; no missing claims are synthesized.
      const reviewerProvenanceColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_completion_review_receipts)")
          .toArray().map(column => column.name),
      );
      for (const [column, definition] of [
        ["reviewer_role", "TEXT"],
        ["reviewer_operation", "TEXT"],
        ["reviewer_issued_at", "INTEGER"],
        ["reviewer_expires_at", "INTEGER"],
        ["reviewer_consumed_at", "INTEGER"],
      ]) {
        if (!reviewerProvenanceColumns.has(column)) {
          sql.exec(
            "ALTER TABLE orchestrator_completion_review_receipts ADD COLUMN " +
            column + " " + definition,
          );
        }
      }
      const reviewerProvenanceMigration = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version=28",
      ).toArray()[0];
      if (!reviewerProvenanceMigration) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (28, ?, ?)",
          Date.now(),
          "Persist Reviewer assertion role, operation, issue/expiry, and consumption timestamps in immutable completion receipts",
        );
      }
      const verifiedReviewerProvenanceColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_completion_review_receipts)")
          .toArray().map(column => column.name),
      );
      if (![
        "reviewer_role", "reviewer_operation", "reviewer_issued_at",
        "reviewer_expires_at", "reviewer_consumed_at",
      ].every(column => verifiedReviewerProvenanceColumns.has(column))) {
        throw fail("Ledger schema version 28 requires durable Reviewer assertion provenance fields.", "LEDGER_SCHEMA_CORRUPT");
      }

    });

    // Schema v29: persist the highest trusted Platform Admission keyset
    // version and its canonical fingerprint. A version cannot move backward,
    // and a fingerprint cannot change without a version increase.
    this.ctx.storage.transactionSync(() => {
      const highWaterMigrationApplied = sql.exec(
        "SELECT 1 FROM orchestrator_schema_migrations WHERE version = 29",
      ).toArray().length > 0;
      const highWaterTableExists = sql.exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestrator_admission_keyset_high_water'",
      ).toArray().length > 0;
      if (highWaterMigrationApplied && !highWaterTableExists) {
        throw fail(
          "Ledger schema version 29 is recorded but its durable Admission keyset high-water table is missing.",
          "LEDGER_SCHEMA_CORRUPT",
        );
      }
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_admission_keyset_high_water (
          singleton_id INTEGER PRIMARY KEY CHECK(singleton_id = 1),
          keyset_version INTEGER NOT NULL CHECK(keyset_version > 0),
          keyset_fingerprint TEXT NOT NULL CHECK(length(keyset_fingerprint) = 64 AND keyset_fingerprint NOT GLOB '*[^0-9a-f]*'),
          observed_at INTEGER NOT NULL CHECK(observed_at > 0)
        )
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_high_water_monotonic
        BEFORE UPDATE ON orchestrator_admission_keyset_high_water
        WHEN NEW.singleton_id != OLD.singleton_id OR NEW.keyset_version <= OLD.keyset_version
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water version must increase');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_high_water_no_delete
        BEFORE DELETE ON orchestrator_admission_keyset_high_water
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water is immutable');
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_high_water_no_replace
        BEFORE INSERT ON orchestrator_admission_keyset_high_water
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_admission_keyset_high_water
          WHERE singleton_id = NEW.singleton_id
        )
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water cannot be replaced');
        END
      `);
      sql.exec(
        "INSERT OR IGNORE INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (29, ?, ?)",
        Date.now(),
        "Persist monotonic Platform Admission keyset version and canonical keyset fingerprint",
      );
      const highWaterColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_admission_keyset_high_water)")
          .toArray().map(column => column.name),
      );
      if (!["singleton_id", "keyset_version", "keyset_fingerprint", "observed_at"]
        .every(column => highWaterColumns.has(column)) ||
          !hasExpectedAdmissionKeysetTable(sql) || !hasExpectedAdmissionKeysetTriggers(sql)) {
        throw fail("Ledger schema version 29 requires durable monotonic Admission keyset controls.", "LEDGER_SCHEMA_CORRUPT");
      }
    });

    // Schema v30: persist the Ledger-owned Registry Outbox claim intent before
    // crossing the TenantDirectory boundary, then append the verified linkage.
    // A retry can recover a Directory-committed Claim by its deterministic
    // request ID without minting a second Claim or trusting caller-supplied IDs.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT 1 FROM orchestrator_schema_migrations WHERE version = 30",
      ).toArray().length > 0;
      const intentExists = sql.exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestrator_registry_claim_intents'",
      ).toArray().length > 0;
      const receiptExists = sql.exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestrator_registry_claim_receipts'",
      ).toArray().length > 0;
      if (applied && (!intentExists || !receiptExists)) {
        throw fail("Ledger schema version 30 is recorded but Registry Claim storage is incomplete.", "LEDGER_SCHEMA_CORRUPT");
      }
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_registry_claim_intents (
          admission_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          environment TEXT NOT NULL CHECK(environment IN ('staging','production')),
          operation_id TEXT NOT NULL UNIQUE,
          outbox_id TEXT NOT NULL UNIQUE,
          attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8),
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
          acceptance_receipt_digest TEXT NOT NULL CHECK(length(acceptance_receipt_digest)=64 AND acceptance_receipt_digest NOT GLOB '*[^0-9a-f]*'),
          lease_ms INTEGER NOT NULL CHECK(lease_ms BETWEEN 1000 AND 300000),
          claim_request_id TEXT NOT NULL UNIQUE,
          prepared_at INTEGER NOT NULL CHECK(prepared_at>0)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_registry_claim_receipts (
          admission_id TEXT PRIMARY KEY REFERENCES orchestrator_registry_claim_intents(admission_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          environment TEXT NOT NULL CHECK(environment IN ('staging','production')),
          operation_id TEXT NOT NULL UNIQUE,
          outbox_id TEXT NOT NULL UNIQUE,
          attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8),
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
          acceptance_receipt_digest TEXT NOT NULL CHECK(length(acceptance_receipt_digest)=64 AND acceptance_receipt_digest NOT GLOB '*[^0-9a-f]*'),
          lease_ms INTEGER NOT NULL CHECK(lease_ms BETWEEN 1000 AND 300000),
          claim_request_id TEXT NOT NULL UNIQUE,
          claim_principal TEXT NOT NULL CHECK(claim_principal='orchestrator-ledger'),
          claim_generation INTEGER NOT NULL CHECK(claim_generation>0),
          claim_assertion_jti TEXT NOT NULL UNIQUE,
          claim_lease_until INTEGER NOT NULL CHECK(claim_lease_until>0),
          claim_event_id TEXT NOT NULL UNIQUE,
          audit_event_id TEXT NOT NULL UNIQUE,
          audit_event_hash TEXT NOT NULL CHECK(length(audit_event_hash)=64 AND audit_event_hash NOT GLOB '*[^0-9a-f]*'),
          linkage_json TEXT NOT NULL CHECK(json_valid(linkage_json)),
          linkage_digest TEXT NOT NULL CHECK(length(linkage_digest)=64 AND linkage_digest NOT GLOB '*[^0-9a-f]*'),
          claimed_at INTEGER NOT NULL CHECK(claimed_at>0)
        )
      `);
      for (const definition of Object.values(REGISTRY_CLAIM_TRIGGER_DEFINITIONS)) {
        sql.exec(definition);
      }
      const requiredIntentColumns = [
        "admission_id","tenant_id","environment","operation_id","outbox_id","attempt_number",
        "project_id","task_id","request_digest","acceptance_receipt_digest","lease_ms","claim_request_id","prepared_at",
      ];
      const requiredReceiptColumns = [
        "admission_id","tenant_id","environment","operation_id","outbox_id","attempt_number",
        "project_id","task_id","request_digest","acceptance_receipt_digest","claim_request_id",
        "lease_ms","claim_principal","claim_generation","claim_assertion_jti","claim_lease_until",
        "claim_event_id","audit_event_id","audit_event_hash","linkage_json","linkage_digest","claimed_at",
      ];
      const intentColumns = new Set(sql.exec("PRAGMA table_info(orchestrator_registry_claim_intents)").toArray().map(row => row.name));
      const receiptColumns = new Set(sql.exec("PRAGMA table_info(orchestrator_registry_claim_receipts)").toArray().map(row => row.name));
      if (!requiredIntentColumns.every(name => intentColumns.has(name)) ||
          !requiredReceiptColumns.every(name => receiptColumns.has(name))) {
        throw fail("Ledger schema version 30 Registry Claim tables or immutable triggers are incomplete.", "LEDGER_SCHEMA_CORRUPT");
      }
      sql.exec(
        "INSERT OR IGNORE INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (30, ?, ?)",
        Date.now(),
        "Persist immutable Ledger-owned Registry Claim intents and verified Directory linkage receipts",
      );
    });

    // Schema v31: replace the v30 trigger that accidentally required an
    // already-admitted Task. Registry Claim is Phase A and must happen before
    // the Task Admission grant/Task row is created. The replacement trigger
    // binds the canonical Registry admission ID to its operation ID.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT 1 FROM orchestrator_schema_migrations WHERE version = 31",
      ).toArray().length > 0;
      if (!applied) {
        sql.exec("DROP TRIGGER IF EXISTS orchestrator_registry_claim_intents_insert_guard");
        sql.exec(REGISTRY_CLAIM_TRIGGER_DEFINITIONS.orchestrator_registry_claim_intents_insert_guard);
        if (!hasExpectedRegistryClaimTriggers(sql)) {
          throw fail("Ledger schema version 31 Registry Claim trigger integrity check failed.", "LEDGER_SCHEMA_CORRUPT");
        }
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (31, ?, ?)",
          Date.now(),
          "Allow Ledger-owned Registry Claims before Task Admission; bind admission ID to operation ID",
        );
      } else if (!hasExpectedRegistryClaimTriggers(sql)) {
        throw fail("Ledger schema version 31 Registry Claim trigger integrity check failed.", "LEDGER_SCHEMA_CORRUPT");
      }
    });

    // Schema v32: persist the Registry linkage digest in the immutable Task
    // Admission Receipt. Existing non-Registry receipts remain explicitly
    // unbound (NULL); no synthetic Registry provenance is backfilled.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT 1 FROM orchestrator_schema_migrations WHERE version = 32",
      ).toArray().length > 0;
      let columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
          .toArray().map(column => column.name),
      );
      if (!applied && !columns.has("registry_linkage_digest")) {
        sql.exec(
          "ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN " +
          "registry_linkage_digest TEXT CHECK(" +
          "registry_linkage_digest IS NULL OR (" +
          "length(registry_linkage_digest) = 64 AND " +
          "registry_linkage_digest NOT GLOB '*[^0-9a-f]*'))",
        );
      }
      columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
          .toArray().map(column => column.name),
      );
      if (!columns.has("registry_linkage_digest") ||
          !hasExpectedTaskAdmissionReceiptTriggers(sql)) {
        throw fail(
          "Ledger schema version 32 Task Admission Registry linkage integrity check failed.",
          "LEDGER_SCHEMA_CORRUPT",
        );
      }
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (32, ?, ?)",
          Date.now(),
          "Persist optional verified Registry linkage digest in immutable Task Admission Receipts",
        );
      }
    });

    // Schema v33: persist the exact verified Directory Reservation and Ledger
    // Claim provenance as one append-only receipt. Legacy admissions are not
    // backfilled; only newly admitted Registry-bound Tasks receive this proof.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_registry_reservation_receipts (
          admission_id TEXT PRIMARY KEY REFERENCES orchestrator_task_admission_receipts(admission_id) ON DELETE RESTRICT,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          directory_reservation_json TEXT NOT NULL CHECK(json_valid(directory_reservation_json)),
          directory_reservation_digest TEXT NOT NULL CHECK(length(directory_reservation_digest)=64 AND directory_reservation_digest NOT GLOB '*[^0-9a-f]*'),
          ledger_claim_receipt_json TEXT NOT NULL CHECK(json_valid(ledger_claim_receipt_json)),
          ledger_claim_receipt_digest TEXT NOT NULL CHECK(length(ledger_claim_receipt_digest)=64 AND ledger_claim_receipt_digest NOT GLOB '*[^0-9a-f]*'),
          recorded_at INTEGER NOT NULL CHECK(recorded_at > 0)
        )
      `);
      for (const definition of Object.values(REGISTRY_RESERVATION_RECEIPT_TRIGGER_DEFINITIONS)) {
        sql.exec(definition);
      }
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_registry_reservation_receipts)")
          .toArray().map(column => column.name),
      );
      const expectedColumns = [
        "admission_id", "task_id", "tenant_id", "project_id",
        "directory_reservation_json", "directory_reservation_digest",
        "ledger_claim_receipt_json", "ledger_claim_receipt_digest", "recorded_at",
      ];
      if (expectedColumns.some(column => !columns.has(column)) ||
          !hasExpectedRegistryReservationReceiptTable(sql) ||
          !hasExpectedRegistryReservationReceiptTriggers(sql)) {
        throw fail(
          "Ledger schema version 33 Registry Reservation receipt integrity check failed.",
          "LEDGER_SCHEMA_CORRUPT",
        );
      }
      const applied = sql.exec(
        "SELECT 1 FROM orchestrator_schema_migrations WHERE version = 33",
      ).toArray().length > 0;
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (33, ?, ?)",
          Date.now(),
          "Persist immutable verified Directory Reservation and Ledger Claim provenance for new Registry Task Admissions",
        );
      }
    });
  }

  async resolveTaskRegistryAdmissionContext(input = {}) {
    const isPlainRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const initial = await this.getTaskRegistryAdmissionContext(input);
    if (!isPlainRecord(initial) || initial.valid !== false ||
        initial.reason !== "REGISTRY_CLAIM_PENDING") {
      return initial;
    }

    let claimResult;
    try {
      claimResult = await this.claimPendingRegistryAdmissions({
        limit: 10,
        leaseMs: 120000,
        taskScope: {
          tenantId: input.tenantId,
          projectId: input.projectId,
          taskId: input.taskId,
        },
      });
    } catch {
      return {
        found: true, valid: false, registryBound: false,
        retryable: true, reason: "REGISTRY_CLAIM_BRIDGE_UNAVAILABLE",
      };
    }

    if (!isPlainRecord(claimResult) || claimResult.found !== true) {
      const reason = isPlainRecord(claimResult) && typeof claimResult.reason === "string"
        ? claimResult.reason
        : "REGISTRY_CLAIM_RESULT_INVALID";
      const terminalReasons = new Set([
        "INVALID_REGISTRY_CLAIM_REQUEST",
        "REGISTRY_TASK_SCOPE_AMBIGUOUS",
        "REGISTRY_DISCOVERY_INVALID",
      ]);
      return {
        found: true, valid: false, registryBound: false,
        retryable: !terminalReasons.has(reason), reason,
      };
    }

    if (!Number.isSafeInteger(claimResult.claimed) || claimResult.claimed < 0 ||
        !Number.isSafeInteger(claimResult.rejected) || claimResult.rejected < 0 ||
        !Array.isArray(claimResult.admissions) ||
        !Array.isArray(claimResult.rejectedAdmissions) ||
        claimResult.claimed !== claimResult.admissions.length ||
        claimResult.rejected !== claimResult.rejectedAdmissions.length ||
        claimResult.claimed > 1 || claimResult.nextCursor !== null ||
        !["staging", "production"].includes(claimResult.environment)) {
      return {
        found: true, valid: false, registryBound: false,
        retryable: true, reason: "REGISTRY_CLAIM_RESULT_INVALID",
      };
    }

    if (claimResult.rejected !== 0) {
      const terminalReasons = new Set([
        "REGISTRY_CANDIDATE_INVALID",
        "DIRECTORY_OPERATION_RECEIPT_INVALID",
        "LEDGER_REGISTRY_CLAIM_INTENT_CONFLICT",
        "LEDGER_REGISTRY_CLAIM_RECEIPT_CONFLICT",
        "LEDGER_REGISTRY_CLAIM_AUDIT_CONFLICT",
      ]);
      const reasons = claimResult.rejectedAdmissions.map(item =>
        typeof item?.reason === "string" ? item.reason : "REGISTRY_CLAIM_REJECTED");
      return {
        found: true, valid: false, registryBound: false,
        retryable: !reasons.some(reason => terminalReasons.has(reason)),
        reason: reasons[0] ?? "REGISTRY_CLAIM_REJECTED",
      };
    }

    return await this.getTaskRegistryAdmissionContext(input);
  }

  async getTaskRegistryAdmissionContext(input = {}) {
    const expectedKeys = new Set(["projectId", "taskId", "tenantId"]);
    const actualKeys = Object.keys(input ?? {});
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        actualKeys.length !== expectedKeys.size ||
        actualKeys.some(key => !expectedKeys.has(key))) {
      throw fail("Invalid Ledger Registry context lookup.", "INVALID_LEDGER_REGISTRY_CONTEXT_INPUT");
    }
    const tenantId = identifier(input.tenantId, "tenantId");
    const projectId = identifier(input.projectId, "projectId");
    const taskId = identifier(input.taskId, "taskId");
    if (!this.ping().ok) {
      return {
        found: true, valid: false, registryBound: false,
        retryable: false, reason: "LEDGER_SCHEMA_CORRUPT",
      };
    }

    const sql = this.ctx.storage.sql;
    const intents = sql.exec(
      "SELECT * FROM orchestrator_registry_claim_intents WHERE tenant_id=? AND project_id=? AND task_id=?",
      tenantId, projectId, taskId,
    ).toArray();
    const receipts = sql.exec(
      "SELECT * FROM orchestrator_registry_claim_receipts WHERE tenant_id=? AND project_id=? AND task_id=?",
      tenantId, projectId, taskId,
    ).toArray();
    if (intents.length === 0 && receipts.length === 0) {
      const environment = this.env?.TENANT_REGISTRY_ENVIRONMENT;
      const registryNamespace = this.env?.TENANT_REGISTRY;
      if (environment === undefined && registryNamespace === undefined) {
        return {
          found: true, valid: false, registryBound: false,
          retryable: false, reason: "REGISTRY_NOT_CONFIGURED",
        };
      }
      if (!["staging", "production"].includes(environment) ||
          !registryNamespace || typeof registryNamespace.idFromName !== "function" ||
          typeof registryNamespace.get !== "function") {
        return {
          found: true, valid: false, registryBound: false,
          retryable: true, reason: "REGISTRY_DISCOVERY_UNAVAILABLE",
        };
      }
      let page;
      try {
        const registry = registryNamespace.get(registryNamespace.idFromName(environment));
        page = await registry.listPendingPermitAdmissions({
          limit: 100,
          taskScope: { tenantId, projectId, taskId },
        });
      } catch {
        return {
          found: true, valid: false, registryBound: false,
          retryable: true, reason: "REGISTRY_DISCOVERY_UNAVAILABLE",
        };
      }
      if (!page || page.found !== true || page.environment !== environment ||
          !Array.isArray(page.admissions) || page.admissions.length > 100 ||
          !(page.nextCursor === null || (
            page.nextCursor && Number.isSafeInteger(page.nextCursor.createdAt) &&
            typeof page.nextCursor.operationId === "string" &&
            /^op-[a-f0-9]{64}$/.test(page.nextCursor.operationId)
          ))) {
        return {
          found: true, valid: false, registryBound: false,
          retryable: false, reason: "REGISTRY_DISCOVERY_INVALID",
        };
      }
      if (page.admissions.length > 1 || page.nextCursor !== null) {
        return {
          found: true, valid: false, registryBound: false,
          retryable: false, reason: "REGISTRY_CLAIM_CONTEXT_AMBIGUOUS",
        };
      }
      let taskSeal;
      try {
        const registry = registryNamespace.get(registryNamespace.idFromName(environment));
        if (typeof registry.sealTaskScope !== "function") {
          throw new Error("TenantRegistry Task-scope seal API is unavailable.");
        }
        taskSeal = await registry.sealTaskScope({ tenantId, projectId, taskId });
      } catch {
        return {
          found: true, valid: false, registryBound: false,
          retryable: true, reason: "REGISTRY_TASK_SCOPE_SEAL_UNAVAILABLE",
        };
      }
      if (!taskSeal || taskSeal.found !== true || taskSeal.valid !== true ||
          taskSeal.tenantId !== tenantId || taskSeal.environment !== environment ||
          taskSeal.projectId !== projectId || taskSeal.taskId !== taskId ||
          !["UNBOUND_SEALED", "REGISTRY_BOUND"].includes(taskSeal.state)) {
        return {
          found: true, valid: false, registryBound: false,
          retryable: false, reason: "REGISTRY_TASK_SCOPE_SEAL_INVALID",
        };
      }
      if (page.admissions.length === 0) {
        if (taskSeal.state === "UNBOUND_SEALED" &&
            taskSeal.operationId === null && taskSeal.requestDigest === null) {
          return { found: false, valid: true, registryBound: false, taskScopeSealed: true };
        }
        if (taskSeal.state === "REGISTRY_BOUND" &&
            typeof taskSeal.operationId === "string" &&
            /^op-[a-f0-9]{64}$/.test(taskSeal.operationId) &&
            SHA256.test(taskSeal.requestDigest ?? "")) {
          return {
            found: true, valid: false, registryBound: false,
            retryable: true, reason: "REGISTRY_CLAIM_PENDING",
          };
        }
        return {
          found: true, valid: false, registryBound: false,
          retryable: false, reason: "REGISTRY_TASK_SCOPE_SEAL_INVALID",
        };
      }
      if (page.admissions.length === 1) {
        const candidate = page.admissions[0];
        if (!candidate || candidate.tenantId !== tenantId ||
            candidate.projectId !== projectId || candidate.taskId !== taskId ||
            candidate.environment !== environment ||
            typeof candidate.operationId !== "string" ||
            !/^op-[a-f0-9]{64}$/.test(candidate.operationId) ||
            candidate.admissionId !== "pa-" + candidate.operationId.slice(3) ||
            !Number.isSafeInteger(candidate.attemptNumber) ||
            candidate.attemptNumber < 1 || candidate.attemptNumber > 8 ||
            !SHA256.test(candidate.requestDigest ?? "") ||
            !SHA256.test(candidate.acceptanceReceiptDigest ?? "") ||
            !Number.isSafeInteger(candidate.createdAt) || candidate.createdAt < 1) {
          return {
            found: true, valid: false, registryBound: false,
            retryable: false, reason: "REGISTRY_DISCOVERY_INVALID",
          };
        }
        if (taskSeal.state !== "REGISTRY_BOUND" ||
            taskSeal.operationId !== candidate.operationId ||
            taskSeal.requestDigest !== candidate.requestDigest) {
          return {
            found: true, valid: false, registryBound: false,
            retryable: false, reason: "REGISTRY_TASK_SCOPE_SEAL_MISMATCH",
          };
        }
        return {
          found: true, valid: false, registryBound: false,
          retryable: true, reason: "REGISTRY_CLAIM_PENDING",
        };
      }
    }
    if (intents.length === 1 && receipts.length === 0) {
      return {
        found: true, valid: false, registryBound: false,
        retryable: true, reason: "REGISTRY_CLAIM_PENDING",
      };
    }
    if (intents.length !== 1 || receipts.length !== 1 ||
        intents[0].admission_id !== receipts[0].admission_id) {
      return {
        found: true, valid: false, registryBound: false,
        retryable: false, reason: "REGISTRY_CLAIM_CONTEXT_AMBIGUOUS",
      };
    }
    const receipt = receipts[0];
    const valid = await verifyLedgerRegistryClaimReceipt(
      sql,
      { admissionId: receipt.admission_id, registryLinkageDigest: receipt.linkage_digest },
      { tenantId, projectId, taskId },
    );
    if (!valid) {
      return {
        found: true, valid: false, registryBound: false,
        retryable: false, reason: "REGISTRY_CLAIM_RECEIPT_INVALID",
      };
    }
    let linkage;
    try {
      linkage = JSON.parse(receipt.linkage_json);
    } catch {
      return {
        found: true, valid: false, registryBound: false,
        retryable: false, reason: "REGISTRY_CLAIM_RECEIPT_INVALID",
      };
    }
    return {
      found: true,
      valid: true,
      registryBound: true,
      admissionId: receipt.admission_id,
      registryLinkageDigest: receipt.linkage_digest,
      registryReservation: {
        operationId: linkage.operationId,
        outboxId: linkage.outboxId,
        attemptNumber: linkage.attemptNumber,
        requestDigest: linkage.registryOperationDigest,
        registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
        claimGeneration: linkage.claimGeneration,
      },
    };
  }

  async claimPendingRegistryAdmissions(input = {}) {
    const allowedKeys = new Set(["cursor", "leaseMs", "limit", "taskScope"]);
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !allowedKeys.has(key))) {
      return { found: false, reason: "INVALID_REGISTRY_CLAIM_REQUEST" };
    }
    const limit = input.limit ?? 25;
    const leaseMs = input.leaseMs ?? 120000;
    const cursor = input.cursor ?? null;
    const taskScope = input.taskScope ?? null;
    const taskScopeValid = taskScope === null || isValidRegistryTaskScope(taskScope);
    if (!taskScopeValid ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300000 ||
        (cursor !== null && (
          !cursor || typeof cursor !== "object" || Array.isArray(cursor) ||
          Object.keys(cursor).length !== 2 ||
          !Number.isSafeInteger(cursor.createdAt) || cursor.createdAt < 1 ||
          typeof cursor.operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(cursor.operationId)
        ))) {
      return { found: false, reason: "INVALID_REGISTRY_CLAIM_REQUEST" };
    }

    const environment = this.env?.TENANT_REGISTRY_ENVIRONMENT;
    const registryNamespace = this.env?.TENANT_REGISTRY;
    const directoryNamespace = this.env?.TENANT_DIRECTORY;
    if (!["staging", "production"].includes(environment) ||
        !registryNamespace || typeof registryNamespace.idFromName !== "function" ||
        typeof registryNamespace.get !== "function" ||
        !directoryNamespace || typeof directoryNamespace.idFromName !== "function" ||
        typeof directoryNamespace.get !== "function") {
      return { found: false, reason: "REGISTRY_CLAIM_AUTHORITY_UNAVAILABLE" };
    }

    let page;
    try {
      const registry = registryNamespace.get(registryNamespace.idFromName(environment));
      page = await registry.listPendingPermitAdmissions({
        limit,
        ...(cursor ? { cursor } : {}),
        ...(taskScope ? { taskScope } : {}),
      });
    } catch {
      return { found: false, reason: "REGISTRY_DISCOVERY_UNAVAILABLE" };
    }
    if (!page || page.found !== true || page.environment !== environment ||
        !Array.isArray(page.admissions) || page.admissions.length > limit ||
        !(page.nextCursor === null || (
          page.nextCursor && Number.isSafeInteger(page.nextCursor.createdAt) &&
          typeof page.nextCursor.operationId === "string" &&
          /^op-[a-f0-9]{64}$/.test(page.nextCursor.operationId)
        ))) {
      return { found: false, reason: "REGISTRY_DISCOVERY_INVALID" };
    }
    if (taskScope && page.admissions.length > 1) {
      return { found: false, reason: "REGISTRY_TASK_SCOPE_AMBIGUOUS" };
    }

    const sql = this.ctx.storage.sql;
    const claimedAdmissions = [];
    const rejectedAdmissions = [];
    for (const candidate of page.admissions) {
      try {
        const validIdentifier = value => typeof value === "string" && IDENTIFIER.test(value);
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
            !isValidRegistryTaskScope({
              tenantId: candidate.tenantId,
              projectId: candidate.projectId,
              taskId: candidate.taskId,
            }) ||
            !isValidRegistryIdentifier(candidate.operationType) ||
            !isValidRegistryIdentifier(candidate.schedulerNamespace) ||
            !isValidRegistryIdentifier(candidate.scheduledWindow) ||
            candidate.environment !== environment ||
            (taskScope && (candidate.tenantId !== taskScope.tenantId ||
              candidate.projectId !== taskScope.projectId || candidate.taskId !== taskScope.taskId)) ||
            typeof candidate.operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(candidate.operationId) ||
            candidate.admissionId !== "pa-" + candidate.operationId.slice(3) ||
            !Number.isSafeInteger(candidate.attemptNumber) || candidate.attemptNumber < 1 || candidate.attemptNumber > 8 ||
            !SHA256.test(candidate.requestDigest ?? "") ||
            !SHA256.test(candidate.acceptanceReceiptDigest ?? "")) {
          rejectedAdmissions.push({ admissionId: candidate?.admissionId ?? null, reason: "REGISTRY_CANDIDATE_INVALID" });
          continue;
        }

        // Registry Claim must precede Task Admission. The immutable Registry
        // root and Directory operation receipt, not a pre-existing Task row,
        // authorize this Ledger-owned claim intent.

        const directory = createTenantDirectoryAdapters(directoryNamespace, candidate.tenantId);
        const operationReceipt = await directory.registryOperationReceiptStore.get({
          operationId: candidate.operationId,
          tenantId: candidate.tenantId,
          environment,
          requestDigest: candidate.requestDigest,
        });
        if (!operationReceipt || operationReceipt.found !== true || operationReceipt.valid !== true ||
            operationReceipt.terminal !== false ||
            operationReceipt.tenantId !== candidate.tenantId ||
            operationReceipt.environment !== environment ||
            operationReceipt.operationId !== candidate.operationId ||
            operationReceipt.requestDigest !== candidate.requestDigest ||
            operationReceipt.projectId !== candidate.projectId ||
            operationReceipt.taskId !== candidate.taskId ||
            operationReceipt.operationType !== candidate.operationType ||
            operationReceipt.schedulerNamespace !== candidate.schedulerNamespace ||
            operationReceipt.scheduledWindow !== candidate.scheduledWindow ||
            operationReceipt.attemptNumber !== candidate.attemptNumber ||
            !validIdentifier(operationReceipt.outboxId) ||
            !["READY", "LEASED"].includes(operationReceipt.outboxState)) {
          rejectedAdmissions.push({ admissionId: candidate.admissionId, reason: "DIRECTORY_OPERATION_RECEIPT_INVALID" });
          continue;
        }

        const outboxId = operationReceipt.outboxId;
        const claimRequestId = "tdrc-" + await sha256Canonical({
          version: 1, admissionId: candidate.admissionId, tenantId: candidate.tenantId,
          environment, operationId: candidate.operationId, outboxId,
          attemptNumber: candidate.attemptNumber, projectId: candidate.projectId,
          taskId: candidate.taskId, requestDigest: candidate.requestDigest,
          acceptanceReceiptDigest: candidate.acceptanceReceiptDigest, leaseMs,
        });
        const intent = {
          admissionId: candidate.admissionId, tenantId: candidate.tenantId, environment,
          operationId: candidate.operationId, outboxId, attemptNumber: candidate.attemptNumber,
          projectId: candidate.projectId, taskId: candidate.taskId,
          requestDigest: candidate.requestDigest,
          acceptanceReceiptDigest: candidate.acceptanceReceiptDigest,
          leaseMs,
          claimRequestId,
        };
        const existingIntent = sql.exec(
          "SELECT * FROM orchestrator_registry_claim_intents WHERE admission_id=? OR operation_id=? OR outbox_id=? OR claim_request_id=?",
          intent.admissionId, intent.operationId, intent.outboxId, intent.claimRequestId,
        ).toArray()[0] ?? null;
        if (existingIntent) {
          const matches = existingIntent.admission_id === intent.admissionId &&
            existingIntent.tenant_id === intent.tenantId &&
            existingIntent.environment === intent.environment &&
            existingIntent.operation_id === intent.operationId &&
            existingIntent.outbox_id === intent.outboxId &&
            Number(existingIntent.attempt_number) === intent.attemptNumber &&
            existingIntent.project_id === intent.projectId &&
            existingIntent.task_id === intent.taskId &&
            existingIntent.request_digest === intent.requestDigest &&
            existingIntent.acceptance_receipt_digest === intent.acceptanceReceiptDigest &&
            Number(existingIntent.lease_ms) === intent.leaseMs &&
            existingIntent.claim_request_id === intent.claimRequestId;
          if (!matches) {
            rejectedAdmissions.push({ admissionId: candidate.admissionId, reason: "LEDGER_REGISTRY_CLAIM_INTENT_CONFLICT" });
            continue;
          }
        } else {
          this.ctx.storage.transactionSync(() => {
            sql.exec(
              "INSERT INTO orchestrator_registry_claim_intents (" +
              "admission_id,tenant_id,environment,operation_id,outbox_id,attempt_number,project_id,task_id," +
              "request_digest,acceptance_receipt_digest,lease_ms,claim_request_id,prepared_at" +
              ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
              intent.admissionId, intent.tenantId, intent.environment, intent.operationId,
              intent.outboxId, intent.attemptNumber, intent.projectId, intent.taskId,
              intent.requestDigest, intent.acceptanceReceiptDigest, intent.leaseMs, intent.claimRequestId, Date.now(),
            );
          });
        }

        // A committed Ledger receipt is the durable replay authority. Do not
        // require a still-live Directory lease to report an already committed
        // linkage; verify the complete immutable receipt and its Audit evidence.
        const persistedReceipt = sql.exec(
          "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
          candidate.admissionId,
        ).toArray()[0] ?? null;
        if (persistedReceipt) {
          let persistedLinkage = null;
          let persistedAudit = null;
          let persistedAuditDetails = null;
          try {
            persistedLinkage = JSON.parse(persistedReceipt.linkage_json);
            persistedAudit = sql.exec(
              "SELECT * FROM orchestrator_audit_events WHERE event_id=? AND tenant_id=? AND project_id=?",
              persistedReceipt.audit_event_id, candidate.tenantId, candidate.projectId,
            ).toArray()[0] ?? null;
            persistedAuditDetails = persistedAudit ? JSON.parse(persistedAudit.details_json) : null;
          } catch {
            persistedLinkage = null;
            persistedAudit = null;
            persistedAuditDetails = null;
          }
          const linkageMatches = Boolean(
            persistedLinkage && canonicalJson(persistedLinkage) === persistedReceipt.linkage_json &&
            persistedLinkage.admissionId === candidate.admissionId &&
            persistedLinkage.attemptNumber === candidate.attemptNumber &&
            persistedLinkage.claimRequestId === claimRequestId &&
            persistedLinkage.claimPrincipal === "orchestrator-ledger" &&
            Number.isSafeInteger(persistedLinkage.claimGeneration) && persistedLinkage.claimGeneration > 0 &&
            validIdentifier(persistedLinkage.claimAssertionJti) &&
            Number.isSafeInteger(persistedLinkage.claimLeaseUntil) && persistedLinkage.claimLeaseUntil > 0 &&
            persistedLinkage.environment === environment &&
            persistedLinkage.linkageVersion === 1 &&
            persistedLinkage.operationId === candidate.operationId &&
            persistedLinkage.outboxId === outboxId &&
            persistedLinkage.projectId === candidate.projectId &&
            persistedLinkage.registryAcceptanceReceiptDigest === candidate.acceptanceReceiptDigest &&
            persistedLinkage.registryOperationDigest === candidate.requestDigest &&
            persistedLinkage.taskId === candidate.taskId &&
            persistedLinkage.tenantId === candidate.tenantId
          );
          const receiptMatches = Boolean(
            persistedReceipt.tenant_id === candidate.tenantId &&
            persistedReceipt.environment === environment &&
            persistedReceipt.operation_id === candidate.operationId &&
            persistedReceipt.outbox_id === outboxId &&
            Number(persistedReceipt.attempt_number) === candidate.attemptNumber &&
            persistedReceipt.project_id === candidate.projectId &&
            persistedReceipt.task_id === candidate.taskId &&
            persistedReceipt.request_digest === candidate.requestDigest &&
            persistedReceipt.acceptance_receipt_digest === candidate.acceptanceReceiptDigest &&
            persistedReceipt.claim_request_id === claimRequestId &&
            persistedReceipt.claim_principal === "orchestrator-ledger" &&
            Number(persistedReceipt.lease_ms) === intent.leaseMs &&
            linkageMatches &&
            persistedReceipt.claim_generation === persistedLinkage.claimGeneration &&
            persistedReceipt.claim_assertion_jti === persistedLinkage.claimAssertionJti &&
            persistedReceipt.claim_lease_until === persistedLinkage.claimLeaseUntil &&
            validIdentifier(persistedReceipt.claim_event_id) &&
            persistedReceipt.linkage_digest === await taskRegistryLinkageDigest(persistedLinkage)
          );
          const expectedAuditDetails = linkageMatches && receiptMatches
            ? registryClaimAuditDetails({
              admissionId: candidate.admissionId,
              attemptNumber: candidate.attemptNumber,
              leaseMs: intent.leaseMs,
              claimAssertionJti: persistedLinkage.claimAssertionJti,
              claimEventId: persistedReceipt.claim_event_id,
              claimGeneration: persistedLinkage.claimGeneration,
              claimLeaseUntil: persistedLinkage.claimLeaseUntil,
              claimRequestId,
              environment,
              operationId: candidate.operationId,
              outboxId,
              registryAcceptanceReceiptDigest: candidate.acceptanceReceiptDigest,
              registryLinkageDigest: persistedReceipt.linkage_digest,
              registryOperationDigest: candidate.requestDigest,
              tenantId: candidate.tenantId,
              projectId: candidate.projectId,
              taskId: candidate.taskId,
            })
            : null;
          let auditHashMatches = false;
          if (persistedAudit && persistedAuditDetails && expectedAuditDetails) {
            const expectedDetailsJson = serializeBounded(expectedAuditDetails, "Registry Claim audit details");
            const persistedAuditCreatedAt = Number(persistedAudit.created_at);
            if (Number.isSafeInteger(persistedAuditCreatedAt) && persistedAuditCreatedAt > 0) {
              const computedAuditHash = await sha256Canonical(registryClaimAuditHashPayload({
                eventId: persistedAudit.event_id,
                taskId: persistedAudit.task_id,
                eventType: persistedAudit.event_type,
                details: persistedAuditDetails,
                occurredAt: persistedAuditCreatedAt,
                previousHash: persistedAudit.previous_hash,
              }));
              auditHashMatches =
                persistedAudit.event_id === persistedReceipt.audit_event_id &&
                persistedAudit.task_id === candidate.taskId &&
                persistedAudit.actor_id === "orchestrator-ledger" &&
                persistedAudit.actor_role === "agent" &&
                persistedAudit.event_type === "REGISTRY_OUTBOX_CLAIMED" &&
                persistedAudit.details_json === expectedDetailsJson &&
                persistedAudit.event_hash === persistedReceipt.audit_event_hash &&
                persistedAudit.event_hash === computedAuditHash;
            }
          }
          if (!receiptMatches || !auditHashMatches) {
            rejectedAdmissions.push({
              admissionId: candidate.admissionId,
              reason: "LEDGER_REGISTRY_CLAIM_RECEIPT_CONFLICT",
            });
            continue;
          }
          claimedAdmissions.push({
            ...persistedLinkage,
            registryLinkageDigest: persistedReceipt.linkage_digest,
          });
          continue;
        }

        const contextRequest = {
          tenantId: candidate.tenantId, environment, operationId: candidate.operationId,
          outboxId, attemptNumber: candidate.attemptNumber, requestDigest: candidate.requestDigest,
        };
        const readContext = () => directory.registryClaimContextStore.get(contextRequest);
        let context;
        try { context = await readContext(); } catch { context = null; }
        const contextMatches = value => Boolean(
          value?.found === true && value.valid === true &&
          value.tenantId === candidate.tenantId && value.environment === environment &&
          value.operationId === candidate.operationId && value.outboxId === outboxId &&
          value.attemptNumber === candidate.attemptNumber &&
          value.registryOperationDigest === candidate.requestDigest &&
          value.claimRequestId === claimRequestId &&
          value.claimPrincipal === "orchestrator-ledger" &&
          Number.isSafeInteger(value.claimGeneration) && value.claimGeneration > 0 &&
          validIdentifier(value.claimAssertionJti) &&
          Number.isSafeInteger(value.claimLeaseUntil) && value.claimLeaseUntil > Date.now() &&
          validIdentifier(value.claimEventId) &&
          value.projectId === candidate.projectId && value.taskId === candidate.taskId &&
          value.operationType === candidate.operationType &&
          value.schedulerNamespace === candidate.schedulerNamespace &&
          value.scheduledWindow === candidate.scheduledWindow
        );
        if (!contextMatches(context)) {
          if (operationReceipt.outboxState !== "READY") {
            rejectedAdmissions.push({ admissionId: candidate.admissionId, reason: "DIRECTORY_CLAIM_CONTEXT_UNAVAILABLE" });
            continue;
          }
          let claimResult = null;
          try {
            const assertion = await createAgentWorkerAssertion(
              this.env?.LEDGER_WORKER_ASSERTION_KEYS,
              this.env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
              {
                subject: "orchestrator-ledger",
                operation: "claimRegistryOperationOutbox",
                tenantId: candidate.tenantId,
                projectId: candidate.projectId,
                taskId: candidate.taskId,
                operationId: candidate.operationId,
                outboxId,
                attemptNumber: candidate.attemptNumber,
                environment,
                claimRequestId,
                requestDigest: candidate.requestDigest,
                leaseMs,
                nowMs: Date.now(),
              },
            );
            claimResult = await directory.registryOutboxClaimStore.claim({
              tenantId: candidate.tenantId,
              operationId: candidate.operationId,
              outboxId,
              attemptNumber: candidate.attemptNumber,
              environment,
              claimRequestId,
              requestDigest: candidate.requestDigest,
              leaseMs,
              assertion,
            });
          } catch {
            // The remote call may have committed before transport failure. Read
            // the immutable Directory claim context before deciding it failed.
          }
          try { context = await readContext(); } catch { context = null; }
          if (!contextMatches(context)) {
            rejectedAdmissions.push({
              admissionId: candidate.admissionId,
              reason: claimResult?.reason ?? "DIRECTORY_CLAIM_OUTCOME_UNKNOWN",
            });
            continue;
          }
        }

        const linkage = {
          admissionId: candidate.admissionId,
          attemptNumber: candidate.attemptNumber,
          claimAssertionJti: context.claimAssertionJti,
          claimGeneration: context.claimGeneration,
          claimLeaseUntil: context.claimLeaseUntil,
          claimPrincipal: "orchestrator-ledger",
          claimRequestId,
          environment,
          linkageVersion: 1,
          operationId: candidate.operationId,
          outboxId,
          projectId: candidate.projectId,
          registryAcceptanceReceiptDigest: candidate.acceptanceReceiptDigest,
          registryOperationDigest: candidate.requestDigest,
          taskId: candidate.taskId,
          tenantId: candidate.tenantId,
        };
        const linkageDigest = await taskRegistryLinkageDigest(linkage);
        const linkageJson = canonicalJson(linkage);
        const claimedAt = Date.now();
        if (context.claimLeaseUntil <= claimedAt) {
          throw fail("Directory Registry Claim lease expired before Ledger commit.", "DIRECTORY_CLAIM_LEASE_EXPIRED");
        }
        const auditEventId = "registry-claim-audit-" + await sha256Canonical({
          admissionId: candidate.admissionId,
          claimEventId: context.claimEventId,
          linkageDigest,
          version: 1,
        });
        const auditEventType = "REGISTRY_OUTBOX_CLAIMED";
        const auditDetails = registryClaimAuditDetails({
          admissionId: candidate.admissionId,
          attemptNumber: candidate.attemptNumber,
          leaseMs,
          claimAssertionJti: context.claimAssertionJti,
          claimEventId: context.claimEventId,
          claimGeneration: context.claimGeneration,
          claimLeaseUntil: context.claimLeaseUntil,
          claimRequestId,
          environment,
          operationId: candidate.operationId,
          outboxId,
          registryAcceptanceReceiptDigest: candidate.acceptanceReceiptDigest,
          registryLinkageDigest: linkageDigest,
          registryOperationDigest: candidate.requestDigest,
          tenantId: candidate.tenantId,
          projectId: candidate.projectId,
          taskId: candidate.taskId,
        });
        const auditDetailsJson = serializeBounded(auditDetails, "Registry Claim audit details");
        let persistenceResult = "retry";
        for (let auditAttempt = 0; auditAttempt < 5; auditAttempt += 1) {
          const previousAudit = sql.exec(
            "SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=? ORDER BY sequence DESC LIMIT 1",
            candidate.tenantId, candidate.projectId,
          ).toArray()[0] ?? null;
          const previousHash = previousAudit?.event_hash ?? null;
          const auditEventHash = await sha256Canonical(registryClaimAuditHashPayload({
            eventId: auditEventId,
            taskId: candidate.taskId,
            eventType: auditEventType,
            details: auditDetails,
            occurredAt: claimedAt,
            previousHash,
          }));
          persistenceResult = this.ctx.storage.transactionSync(() => {
            if (context.claimLeaseUntil <= Date.now()) {
              throw fail("Directory Registry Claim lease expired before Ledger commit.", "DIRECTORY_CLAIM_LEASE_EXPIRED");
            }
            const latestAudit = sql.exec(
              "SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=? ORDER BY sequence DESC LIMIT 1",
              candidate.tenantId, candidate.projectId,
            ).toArray()[0] ?? null;
            if ((latestAudit?.event_hash ?? null) !== previousHash) return "retry";

            const persistedIntent = sql.exec(
              "SELECT * FROM orchestrator_registry_claim_intents WHERE admission_id=?",
              candidate.admissionId,
            ).toArray()[0] ?? null;
            if (!persistedIntent || persistedIntent.claim_request_id !== claimRequestId ||
                persistedIntent.operation_id !== candidate.operationId ||
                persistedIntent.outbox_id !== outboxId ||
                persistedIntent.request_digest !== candidate.requestDigest) {
              throw fail("Registry Claim intent changed before receipt commit.", "LEDGER_REGISTRY_CLAIM_INTENT_CONFLICT");
            }
            const existingReceipt = sql.exec(
              "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
              candidate.admissionId,
            ).toArray()[0] ?? null;
            if (existingReceipt) {
              const existingAudit = sql.exec(
                "SELECT * FROM orchestrator_audit_events WHERE event_id=? AND tenant_id=? AND project_id=?",
                existingReceipt.audit_event_id, candidate.tenantId, candidate.projectId,
              ).toArray()[0] ?? null;
              if (existingReceipt.linkage_json !== linkageJson ||
                  existingReceipt.linkage_digest !== linkageDigest ||
                  existingReceipt.claim_request_id !== claimRequestId ||
                  existingReceipt.audit_event_id !== auditEventId ||
                  !existingAudit ||
                  existingAudit.task_id !== candidate.taskId ||
                  existingAudit.actor_id !== "orchestrator-ledger" ||
                  existingAudit.actor_role !== "agent" ||
                  existingAudit.event_type !== auditEventType ||
                  existingAudit.details_json !== auditDetailsJson ||
                  existingAudit.event_hash !== existingReceipt.audit_event_hash) {
                throw fail("Registry Claim receipt or Audit evidence conflicts with the verified Directory context.", "LEDGER_REGISTRY_CLAIM_RECEIPT_CONFLICT");
              }
              return "replay";
            }
            const auditCollision = sql.exec(
              "SELECT event_id FROM orchestrator_audit_events WHERE event_id=?",
              auditEventId,
            ).toArray()[0] ?? null;
            if (auditCollision) return "conflict";
            sql.exec(
              "INSERT INTO orchestrator_audit_events (event_id,task_id,actor_id,actor_role,event_type,details_json,previous_hash,event_hash,created_at,tenant_id,project_id) " +
              "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
              auditEventId, candidate.taskId, "orchestrator-ledger", "agent",
              auditEventType, auditDetailsJson, previousHash, auditEventHash,
              claimedAt, candidate.tenantId, candidate.projectId,
            );
            sql.exec(
              "INSERT INTO orchestrator_registry_claim_receipts (" +
              "admission_id,tenant_id,environment,operation_id,outbox_id,attempt_number,project_id,task_id," +
              "request_digest,acceptance_receipt_digest,lease_ms,claim_request_id,claim_principal,claim_generation," +
              "claim_assertion_jti,claim_lease_until,claim_event_id,audit_event_id,audit_event_hash," +
              "linkage_json,linkage_digest,claimed_at" +
              ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
              candidate.admissionId, candidate.tenantId, environment, candidate.operationId, outboxId,
              candidate.attemptNumber, candidate.projectId, candidate.taskId, candidate.requestDigest,
              candidate.acceptanceReceiptDigest, leaseMs, claimRequestId, "orchestrator-ledger",
              context.claimGeneration, context.claimAssertionJti, context.claimLeaseUntil,
              context.claimEventId, auditEventId, auditEventHash, linkageJson, linkageDigest, claimedAt,
            );
            return "inserted";
          });
          if (persistenceResult !== "retry") break;
        }
        if (persistenceResult === "retry") {
          throw fail("Audit chain changed too frequently; retry the Registry Claim linkage.", "AUDIT_CHAIN_CONTENTION");
        }
        if (persistenceResult === "conflict") {
          throw fail("Registry Claim Audit event ID conflicts with existing evidence.", "LEDGER_REGISTRY_CLAIM_AUDIT_CONFLICT");
        }
        claimedAdmissions.push({ ...linkage, registryLinkageDigest: linkageDigest });
      } catch (error) {
        rejectedAdmissions.push({
          admissionId: candidate?.admissionId ?? null,
          reason: typeof error?.code === "string" ? error.code : "REGISTRY_CLAIM_BRIDGE_FAILED",
        });
      }
    }
    return {
      found: true,
      environment,
      claimed: claimedAdmissions.length,
      rejected: rejectedAdmissions.length,
      admissions: claimedAdmissions,
      rejectedAdmissions,
      nextCursor: page.nextCursor,
    };
  }

  ping() {
    const sql = this.ctx.storage.sql;
    const result = sql.exec("SELECT 1 AS ok").one();
    const tableNames = new Set(
      sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(row => row.name),
    );
    const requiredTablesOk = [
      "orchestrator_tasks",
      "orchestrator_outbox_events",
      "orchestrator_outbox_receipts",
      "orchestrator_task_admission_receipts",
      "orchestrator_audit_events",
      "orchestrator_owner_command_receipts",
      "orchestrator_ledger_clock",
      "orchestrator_execution_start_receipts",
      "orchestrator_execution_start_fence_events",
      "orchestrator_execution_start_attempts",
      "orchestrator_completion_review_requests",
      "orchestrator_completion_review_leases",
      "orchestrator_completion_review_receipts",
      "orchestrator_membership_authorization_fences",
      "orchestrator_membership_revocation_receipts",
      "orchestrator_lease_renewal_receipts",
      "orchestrator_admission_keyset_high_water",
      "orchestrator_registry_claim_intents",
      "orchestrator_registry_claim_receipts",
      "orchestrator_registry_reservation_receipts",
    ].every(name => tableNames.has(name));
    const reconciliationIndexOk = hasExpectedReconciliationIndex(this.ctx.storage.sql);
    const admissionKeysetIntegrity =
      hasExpectedAdmissionKeysetTable(sql) && hasExpectedAdmissionKeysetTriggers(sql);
    const registryClaimIntegrity = hasExpectedRegistryClaimTriggers(sql);
    const registryClaimReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_registry_claim_receipts)")
        .toArray().map(column => column.name),
    );
    const registryClaimAuditIntegrity = [
      "audit_event_id", "audit_event_hash", "linkage_json", "linkage_digest",
    ].every(column => registryClaimReceiptColumns.has(column));
    const taskAdmissionReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
        .toArray().map(column => column.name),
    );
    const taskAdmissionReceiptIntegrity =
      taskAdmissionReceiptColumns.has("registry_linkage_digest") &&
      hasExpectedTaskAdmissionReceiptTriggers(sql);
    const registryReservationReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_registry_reservation_receipts)")
        .toArray().map(column => column.name),
    );
    const registryReservationReceiptIntegrity = [
      "admission_id", "task_id", "tenant_id", "project_id",
      "directory_reservation_json", "directory_reservation_digest",
      "ledger_claim_receipt_json", "ledger_claim_receipt_digest", "recorded_at",
    ].every(column => registryReservationReceiptColumns.has(column)) &&
      hasExpectedRegistryReservationReceiptTable(sql) &&
      hasExpectedRegistryReservationReceiptTriggers(sql);
    const membershipFenceTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_membership_authorization_fences_no_delete'," +
        "'orchestrator_membership_authorization_fences_no_replace'," +
        "'orchestrator_membership_authorization_fences_insert_guard'," +
        "'orchestrator_membership_authorization_fences_transition_guard'," +
        "'orchestrator_membership_revocation_receipts_insert_guard'," +
        "'orchestrator_membership_revocation_receipts_immutable_fields'," +
        "'orchestrator_membership_revocation_receipts_no_delete'," +
        "'orchestrator_membership_revocation_receipts_no_replace')",
    ).toArray();
    const membershipFenceIntegrity = membershipFenceTriggers.length === 8;
    const leaseRenewalReceiptTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_lease_renewal_receipts_no_update'," +
        "'orchestrator_lease_renewal_receipts_no_delete'," +
        "'orchestrator_lease_renewal_receipts_no_replace'," +
        "'orchestrator_lease_renewal_receipts_insert_guard')",
    ).toArray();
    const leaseRenewalReceiptIntegrity = leaseRenewalReceiptTriggers.length === 4;
    const completionReviewLeases = tableNames.has("orchestrator_completion_review_leases");
    const completionReviewReceipts = tableNames.has("orchestrator_completion_review_receipts");
    const reviewRequestColumns = new Set(
      this.ctx.storage.sql.exec("PRAGMA table_info(orchestrator_completion_review_requests)")
        .toArray().map(column => column.name),
    );
    const completionReviewChallengeNonce = reviewRequestColumns.has("challenge_nonce");
    const completionReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_completion_review_receipts)")
        .toArray().map(column => column.name),
    );
    const provisionalCompletionAuthorizationIntegrity =
      completionReceiptColumns.has("provisional_completion_authorized") &&
      completionReceiptColumns.has("provisional_completion_policy_version");
    const reviewerProvenanceIntegrity = [
      "reviewer_role", "reviewer_operation", "reviewer_issued_at",
      "reviewer_expires_at", "reviewer_consumed_at",
    ].every(column => completionReceiptColumns.has(column));
    return {
      ok: Number(result.ok) === 1 && requiredTablesOk && reconciliationIndexOk &&
        admissionKeysetIntegrity && completionReviewChallengeNonce && completionReviewReceipts &&
        membershipFenceIntegrity && leaseRenewalReceiptIntegrity &&
        provisionalCompletionAuthorizationIntegrity && reviewerProvenanceIntegrity &&
        registryClaimIntegrity && registryClaimAuditIntegrity && taskAdmissionReceiptIntegrity &&
        registryReservationReceiptIntegrity,
      schemaVersion: 33,
      storage: {
        requiredTables: requiredTablesOk,
        completionReviewLeases,
        completionReviewReceipts,
        provisionalCompletionAuthorizationIntegrity,
        reviewerProvenanceIntegrity,
        membershipAuthorizationFences: tableNames.has("orchestrator_membership_authorization_fences"),
        membershipRevocationReceipts: tableNames.has("orchestrator_membership_revocation_receipts"),
        membershipFenceIntegrity,
        leaseRenewalReceipts: tableNames.has("orchestrator_lease_renewal_receipts"),
        leaseRenewalReceiptIntegrity,
        completionReviewChallengeNonce,
        reconciliationIndex: reconciliationIndexOk,
        admissionKeysetIntegrity,
        registryClaimIntegrity,
        registryClaimAuditIntegrity,
        taskAdmissionReceiptIntegrity,
        registryReservationReceiptIntegrity,
      },
    };
  }

  async applyMembershipRevocationFence({ transitionAssertion, now } = {}) {
    const registry = this.env?.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS;
    if (typeof registry !== "string" || registry.length < 2 || registry.length > 8192) {
      return { applied: false, replay: false, reason: "TRANSITION_AUTHORITY_NOT_CONFIGURED" };
    }
    try {
      timestamp(now);
    } catch {
      return { applied: false, replay: false, reason: "INVALID_TRANSITION_INPUT" };
    }

    // The host clock, not the caller timestamp, determines assertion validity
    // and the Ledger commit timestamp.
    const trustedNowMs = Date.now();
    let transition;
    try {
      transition = await verifyMembershipRevocationTransition(
        registry, transitionAssertion, trustedNowMs,
      );
    } catch {
      return { applied: false, replay: false, reason: "AUTHENTICATED_TRANSITION_REQUIRED" };
    }
    // Retry assertions may be re-signed after expiry or key rotation. Bind the
    // immutable business transition, not transient signature metadata, so a
    // renewed assertion for the same transition ID is an idempotent replay.
    const semanticTransition = { ...transition };
    delete semanticTransition.jti;
    delete semanticTransition.iat;
    delete semanticTransition.exp;
    delete semanticTransition.kid;
    const payloadDigest = await sha256Canonical(semanticTransition);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const existingReceipt = sql.exec(
        "SELECT * FROM orchestrator_membership_revocation_receipts WHERE transition_id=? OR transition_jti=?",
        transition.transitionId, transition.jti,
      ).toArray()[0];
      if (existingReceipt) {
        if (existingReceipt.payload_digest !== payloadDigest) {
          return { applied: false, replay: false, reason: "TRANSITION_ID_CONFLICT" };
        }
        return {
          applied: true,
          replay: true,
          transitionId: transition.transitionId,
          receipt: {
            receiptId: existingReceipt.receipt_id,
            transitionId: existingReceipt.transition_id,
            transitionKeyId: existingReceipt.transition_key_id,
            tenantId: existingReceipt.tenant_id,
            membershipId: existingReceipt.membership_id,
            principalId: existingReceipt.principal_id,
            previousMembershipVersion: existingReceipt.previous_membership_version,
            membershipVersion: existingReceipt.membership_version,
            previousAuthorizationEpoch: existingReceipt.previous_authorization_epoch,
            authorizationEpoch: existingReceipt.authorization_epoch,
            payloadDigest: existingReceipt.payload_digest,
            fencedLeaseCount: existingReceipt.fenced_lease_count,
            committedAt: existingReceipt.committed_at,
          },
        };
      }

      const currentFence = sql.exec(
        "SELECT * FROM orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        transition.tenantId, transition.membershipId,
      ).toArray()[0];
      if (currentFence) {
        if (currentFence.principal_id !== transition.principalId ||
            currentFence.membership_version !== transition.previousMembershipVersion ||
            currentFence.authorization_epoch !== transition.previousAuthorizationEpoch) {
          return { applied: false, replay: false, reason: "AUTHORIZATION_EPOCH_CONFLICT" };
        }
      } else if (transition.previousAuthorizationEpoch !== 0) {
        // A first revocation establishes the Ledger projection from epoch zero.
        // Subsequent transitions must chain from the exact persisted versions.
        return { applied: false, replay: false, reason: "AUTHORIZATION_EPOCH_CONFLICT" };
      }

      if (currentFence && (!Number.isSafeInteger(currentFence.updated_at) ||
          currentFence.updated_at < 1 || currentFence.updated_at >= Number.MAX_SAFE_INTEGER)) {
        return { applied: false, replay: false, reason: "LEDGER_FENCE_STATE_CORRUPT" };
      }
      const fenceUpdatedAt = currentFence
        ? Math.max(trustedNowMs, currentFence.updated_at + 1)
        : trustedNowMs;

      const leaseGenerationOverflow = sql.exec(
        "SELECT 1 AS overflow FROM orchestrator_completion_review_leases l " +
          "JOIN orchestrator_completion_review_requests r ON r.review_request_id=l.review_request_id " +
          "WHERE r.tenant_id=? AND l.reviewer_id=? AND l.lease_generation>=? LIMIT 1",
        transition.tenantId, transition.principalId, Number.MAX_SAFE_INTEGER,
      ).toArray()[0];
      if (leaseGenerationOverflow) {
        return { applied: false, replay: false, reason: "REVIEW_LEASE_GENERATION_EXHAUSTED" };
      }

      const fencedLeaseCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_leases l " +
          "JOIN orchestrator_completion_review_requests r ON r.review_request_id=l.review_request_id " +
          "WHERE r.tenant_id=? AND l.reviewer_id=?",
        transition.tenantId, transition.principalId,
      ).one().count);
      const receiptId = "membership-revocation-" + crypto.randomUUID();
      sql.exec(
        "INSERT INTO orchestrator_membership_revocation_receipts (" +
          "receipt_id,transition_id,transition_jti,transition_key_id,payload_digest,tenant_id,membership_id,principal_id," +
          "previous_membership_version,membership_version,previous_authorization_epoch," +
          "authorization_epoch,fenced_lease_count,committed_at" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        receiptId,
        transition.transitionId,
        transition.jti,
        transition.kid,
        payloadDigest,
        transition.tenantId,
        transition.membershipId,
        transition.principalId,
        transition.previousMembershipVersion,
        transition.nextMembershipVersion,
        transition.previousAuthorizationEpoch,
        transition.nextAuthorizationEpoch,
        fencedLeaseCount,
        trustedNowMs,
      );

      if (currentFence) {
        sql.exec(
          "UPDATE orchestrator_membership_authorization_fences SET membership_version=?, " +
            "authorization_epoch=?, transition_id=?, updated_at=? " +
            "WHERE tenant_id=? AND membership_id=? AND principal_id=? AND membership_version=? AND authorization_epoch=?",
          transition.nextMembershipVersion,
          transition.nextAuthorizationEpoch,
          transition.transitionId,
          fenceUpdatedAt,
          transition.tenantId,
          transition.membershipId,
          transition.principalId,
          transition.previousMembershipVersion,
          transition.previousAuthorizationEpoch,
        );
      } else {
        sql.exec(
          "INSERT INTO orchestrator_membership_authorization_fences " +
            "(tenant_id,membership_id,principal_id,membership_version,authorization_epoch,transition_id,updated_at) " +
            "VALUES (?,?,?,?,?,?,?)",
          transition.tenantId,
          transition.membershipId,
          transition.principalId,
          transition.nextMembershipVersion,
          transition.nextAuthorizationEpoch,
          transition.transitionId,
          fenceUpdatedAt,
        );
      }

      sql.exec(
        "UPDATE orchestrator_completion_review_leases SET reviewer_id=NULL, " +
          "lease_generation=lease_generation+1, lease_until=0, updated_at=? " +
          "WHERE reviewer_id=? AND review_request_id IN (" +
          "SELECT review_request_id FROM orchestrator_completion_review_requests WHERE tenant_id=?)",
        trustedNowMs, transition.principalId, transition.tenantId,
      );

      const remainingActiveLeases = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_leases l " +
          "JOIN orchestrator_completion_review_requests r ON r.review_request_id=l.review_request_id " +
          "WHERE r.tenant_id=? AND l.reviewer_id=?",
        transition.tenantId, transition.principalId,
      ).one().count);
      if (remainingActiveLeases !== 0) {
        throw fail("Membership revocation did not fence every active Reviewer Lease.", "PERSISTENCE_VERIFICATION_FAILED");
      }

      const persistedFence = sql.exec(
        "SELECT membership_version, authorization_epoch, transition_id FROM " +
          "orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        transition.tenantId, transition.membershipId,
      ).toArray()[0];
      const persistedReceipt = sql.exec(
        "SELECT receipt_id, payload_digest, transition_jti, transition_key_id FROM " +
          "orchestrator_membership_revocation_receipts WHERE transition_id=?",
        transition.transitionId,
      ).toArray()[0];
      if (!persistedFence || persistedFence.membership_version !== transition.nextMembershipVersion ||
          persistedFence.authorization_epoch !== transition.nextAuthorizationEpoch ||
          persistedFence.transition_id !== transition.transitionId ||
          !persistedReceipt || persistedReceipt.receipt_id !== receiptId ||
          persistedReceipt.payload_digest !== payloadDigest ||
          persistedReceipt.transition_jti !== transition.jti ||
          persistedReceipt.transition_key_id !== transition.kid) {
        throw fail("Membership revocation fence read-back verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      return {
        applied: true,
        replay: false,
        transitionId: transition.transitionId,
        fence: {
          tenantId: transition.tenantId,
          membershipId: transition.membershipId,
          principalId: transition.principalId,
          membershipVersion: transition.nextMembershipVersion,
          authorizationEpoch: transition.nextAuthorizationEpoch,
        },
        receipt: {
          receiptId,
          transitionId: transition.transitionId,
          transitionKeyId: transition.kid,
          tenantId: transition.tenantId,
          membershipId: transition.membershipId,
          principalId: transition.principalId,
          previousMembershipVersion: transition.previousMembershipVersion,
          membershipVersion: transition.nextMembershipVersion,
          previousAuthorizationEpoch: transition.previousAuthorizationEpoch,
          authorizationEpoch: transition.nextAuthorizationEpoch,
          payloadDigest,
          fencedLeaseCount,
          committedAt: trustedNowMs,
        },
      };
    });
  }

  getMembershipRevocationReceipt({ transitionId } = {}) {
    if (typeof transitionId !== "string" || !IDENTIFIER.test(transitionId)) {
      return { found: false, reason: "INVALID_TRANSITION_ID" };
    }
    const row = this.ctx.storage.sql.exec(
      "SELECT receipt_id,transition_id,transition_key_id,payload_digest,tenant_id,membership_id,principal_id," +
        "previous_membership_version,membership_version,previous_authorization_epoch,authorization_epoch," +
        "fenced_lease_count,committed_at FROM orchestrator_membership_revocation_receipts WHERE transition_id=?",
      transitionId,
    ).toArray()[0];
    if (!row) return { found: false, reason: "RECEIPT_NOT_FOUND" };
    return {
      found: true,
      receipt: {
        receiptId: row.receipt_id,
        transitionId: row.transition_id,
        transitionKeyId: row.transition_key_id,
        payloadDigest: row.payload_digest,
        tenantId: row.tenant_id,
        membershipId: row.membership_id,
        principalId: row.principal_id,
        previousMembershipVersion: row.previous_membership_version,
        membershipVersion: row.membership_version,
        previousAuthorizationEpoch: row.previous_authorization_epoch,
        authorizationEpoch: row.authorization_epoch,
        fencedLeaseCount: row.fenced_lease_count,
        committedAt: row.committed_at,
      },
    };
  }

  checkIntegrity() {
    const integrityRows = this.ctx.storage.sql.exec("PRAGMA quick_check(1)").toArray();
    const integrityValue = integrityRows.length === 1
      ? Object.values(integrityRows[0])[0]
      : null;
    const integrityOk = integrityValue === "ok";
    return {
      ok: integrityOk,
      integrityCheck: integrityOk ? "ok" : "failed",
      errorCount: integrityOk ? 0 : integrityRows.length,
    };
  }

  claimGitHubDelivery({ deliveryId, bodySha256, eventName, receivedAt, idempotencyKey, inputHash } = {}) {
    const validDeliveryId = typeof deliveryId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(deliveryId);
    const validDigest = typeof bodySha256 === "string" && SHA256.test(bodySha256);
    const validEvent = typeof eventName === "string" && /^[a-z_]{2,32}$/.test(eventName);
    const hasBusinessKey = idempotencyKey !== undefined || inputHash !== undefined;
    const validBusinessKey = !hasBusinessKey ||
      (typeof idempotencyKey === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(idempotencyKey) &&
       typeof inputHash === "string" && SHA256.test(inputHash));
    if (!validDeliveryId || !validDigest || !validEvent || !validBusinessKey ||
        !Number.isSafeInteger(receivedAt) || receivedAt < 1) {
      return { claimed: false, replay: false, reason: "INVALID_DELIVERY" };
    }

    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
    return this.ctx.storage.transactionSync(() => {
      sql.exec(
        "DELETE FROM orchestrator_github_webhook_deliveries WHERE delivery_id IN (SELECT delivery_id FROM orchestrator_github_webhook_deliveries WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        now,
      );
      sql.exec(
        "DELETE FROM orchestrator_github_business_idempotency WHERE idempotency_key IN (SELECT idempotency_key FROM orchestrator_github_business_idempotency WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        now,
      );
      const existingDelivery = sql.exec(
        "SELECT * FROM orchestrator_github_webhook_deliveries WHERE delivery_id = ?",
        deliveryId,
      ).toArray()[0];
      if (existingDelivery) {
        if (existingDelivery.body_sha256 === bodySha256 && existingDelivery.event_name === eventName) {
          return { claimed: false, replay: true, deliveryId, bodySha256, reason: "DELIVERY_REPLAY" };
        }
        return { claimed: false, replay: false, conflict: true, reason: "DELIVERY_ID_CONFLICT" };
      }

      if (hasBusinessKey) {
        const existingBusiness = sql.exec(
          "SELECT * FROM orchestrator_github_business_idempotency WHERE idempotency_key = ?",
          idempotencyKey,
        ).toArray()[0];
        if (existingBusiness) {
          sql.exec(
            "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, ?, ?, ?)",
            deliveryId, bodySha256, eventName, receivedAt, expiresAt,
          );
          if (existingBusiness.input_hash === inputHash) {
            return { claimed: false, replay: true, deliveryId, bodySha256, reason: "BUSINESS_REPLAY" };
          }
          return { claimed: false, replay: false, conflict: true, deliveryId, reason: "BUSINESS_IDEMPOTENCY_CONFLICT" };
        }
      }

      sql.exec(
        "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        deliveryId, bodySha256, eventName, receivedAt, expiresAt,
      );
      if (hasBusinessKey) {
        sql.exec(
          "INSERT INTO orchestrator_github_business_idempotency (idempotency_key, input_hash, first_delivery_id, first_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)",
          idempotencyKey, inputHash, deliveryId, receivedAt, expiresAt,
        );
      }
      return { claimed: true, replay: false, deliveryId, bodySha256 };
    });
  }

  async createTask({
    task, idempotencyKey, inputHash, now, workerId, workerAssertion,
    schedulerAssertion, directoryReceipt, admissionGrant,
  } = {}) {
    if (!task || !hasTenantProjectScope(task.tenantId, task.projectId)) {
      return { created: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(idempotencyKey, "idempotencyKey");
    hash(inputHash, "inputHash");
    timestamp(now);

    // The historical Scheduler HMAC assertion alone is insufficient. Every
    // new Task requires a signed grant bound to the exact canonical request.
    if (typeof admissionGrant !== "string" || admissionGrant.length === 0) {
      return { created: false, reason: "TASK_ADMISSION_REQUIRED" };
    }
    if (workerId !== "orchestrator-scheduler") {
      return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    let normalizedTask;
    let taskJson;
    try {
      normalizedTask = normalizeTaskForAdmission(task);
      taskJson = serializeBounded(normalizedTask, "task");
    } catch (error) {
      return {
        created: false,
        reason: typeof error?.code === "string" ? error.code : "INVALID_TASK",
      };
    }

    let verifiedAdmission;
    let grantDigest;
    let taskDigest;
    let idempotencyKeyDigest;
    let admissionKeyId;
    let preflightNowMs;
    let registryReservationLeaseUntil = null;
    let registryReservationReceipt = null;
    let registryReservationReplayProof = null;
    try {
      const decoded = decodeTaskAdmissionGrantClaims(admissionGrant);
      admissionKeyId = decoded.keyId;
      if (typeof schedulerAssertion !== "string" || typeof directoryReceipt !== "string") {
        throw fail(
          "Scheduler Assertion and TenantDirectory Policy Receipt are required at the Ledger boundary.",
          "TASK_ADMISSION_INVALID",
        );
      }
      const schedulerAssertionDigest = await taskAdmissionProofDigest(schedulerAssertion);
      const directoryReceiptDigest = await taskAdmissionProofDigest(directoryReceipt);
      if (schedulerAssertionDigest !== decoded.claims.schedulerAssertionDigest ||
          directoryReceiptDigest !== decoded.claims.directoryReceiptDigest) {
        throw fail(
          "Presented admission proof bytes do not match the Platform Grant proof digests.",
          "TASK_ADMISSION_INVALID",
        );
      }
      taskDigest = await taskAdmissionDigest(normalizedTask);
      idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
      grantDigest = await taskAdmissionGrantDigest(admissionGrant);
      preflightNowMs = Date.now();
      const requestDigest = await taskAdmissionRequestDigest({
        principalId: decoded.claims.sub,
        tenantId: normalizedTask.tenantId,
        projectId: normalizedTask.projectId,
        taskId: normalizedTask.taskId,
        taskDigest,
        action: decoded.claims.action,
        resourceDigest: decoded.claims.resourceDigest,
        idempotencyKeyDigest,
        inputHash,
        admissionId: decoded.claims.admissionId,
        ...(decoded.claims.registryLinkageDigest !== undefined
          ? { registryLinkageDigest: decoded.claims.registryLinkageDigest }
          : {}),
      });
      if (requestDigest !== decoded.claims.requestDigest) throw fail(
        "Task Admission request digest does not match the canonical Ledger request.",
        "TASK_ADMISSION_INVALID",
      );
      const admissionKeysetPolicyText = this.env?.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY;
      if (typeof admissionKeysetPolicyText !== "string" ||
          admissionKeysetPolicyText.length < 2 ||
          admissionKeysetPolicyText.length > 8192) {
        throw fail(
          "Trusted Platform Admission keyset policy is required at the Ledger boundary.",
          "TASK_ADMISSION_INVALID",
        );
      }
      let admissionKeysetPolicy;
      try {
        admissionKeysetPolicy = JSON.parse(admissionKeysetPolicyText);
      } catch {
        throw fail(
          "Trusted Platform Admission keyset policy is malformed.",
          "TASK_ADMISSION_INVALID",
        );
      }
      if (!admissionKeysetPolicy || typeof admissionKeysetPolicy !== "object" ||
          Array.isArray(admissionKeysetPolicy) ||
          Object.keys(admissionKeysetPolicy).length !== 2 ||
          !Object.prototype.hasOwnProperty.call(admissionKeysetPolicy, "keyStatusSet") ||
          !Object.prototype.hasOwnProperty.call(admissionKeysetPolicy, "keysetVersion") ||
          !Number.isSafeInteger(admissionKeysetPolicy.keysetVersion) ||
          admissionKeysetPolicy.keysetVersion < 1 ||
          !admissionKeysetPolicy.keyStatusSet ||
          typeof admissionKeysetPolicy.keyStatusSet !== "object" ||
          Array.isArray(admissionKeysetPolicy.keyStatusSet)) {
        throw fail(
          "Trusted Platform Admission keyset policy is incomplete.",
          "TASK_ADMISSION_INVALID",
        );
      }
      const admissionPublicKeySet = this.env?.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS;
      const admissionKeysetFingerprint = await taskAdmissionKeysetFingerprint(
        admissionPublicKeySet,
        admissionKeysetPolicy.keyStatusSet,
        preflightNowMs,
      );
      verifiedAdmission = await verifyTaskAdmissionGrant(
        admissionPublicKeySet,
        admissionGrant,
        {
          principalId: decoded.claims.sub,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
          taskId: normalizedTask.taskId,
          taskDigest,
          action: decoded.claims.action,
          resourceDigest: decoded.claims.resourceDigest,
          idempotencyKeyDigest,
          inputHash,
          membershipId: decoded.claims.membershipId,
          membershipVersion: decoded.claims.membershipVersion,
          policyScopeEpoch: decoded.claims.policyScopeEpoch,
          policyRuleVersion: decoded.claims.policyRuleVersion,
          policyRuleResourceDigest: decoded.claims.policyRuleResourceDigest,
          policyDecisionId: decoded.claims.policyDecisionId,
          admissionId: decoded.claims.admissionId,
          requestDigest,
          schedulerAssertionDigest,
          directoryReceiptDigest,
          ...(decoded.claims.registryLinkageDigest !== undefined
            ? { registryLinkageDigest: decoded.claims.registryLinkageDigest }
            : {}),
          signerKeysetVersion: decoded.claims.signerKeysetVersion,
          jti: decoded.claims.jti,
          issuedAt: decoded.claims.iat,
          expiresAt: decoded.claims.exp,
          nowMs: preflightNowMs,
        },
        admissionKeysetPolicy,
      );
      let directoryReservation = null;
      if (verifiedAdmission.registryLinkageDigest !== undefined) {
        const directory = createTenantDirectoryAdapters(
          this.env?.TENANT_DIRECTORY, normalizedTask.tenantId,
        );
        const committedReceipt = this.ctx.storage.sql.exec(
          "SELECT admission_id,jti,task_id,tenant_id,project_id,grant_digest,task_digest," +
            "idempotency_key_digest,input_hash,registry_linkage_digest " +
            "FROM orchestrator_task_admission_receipts WHERE admission_id=?",
          verifiedAdmission.admissionId,
        ).toArray()[0] ?? null;
        const exactCommittedReplayCandidate = Boolean(
          committedReceipt &&
          committedReceipt.admission_id === verifiedAdmission.admissionId &&
          committedReceipt.jti === verifiedAdmission.jti &&
          committedReceipt.task_id === normalizedTask.taskId &&
          committedReceipt.tenant_id === normalizedTask.tenantId &&
          committedReceipt.project_id === normalizedTask.projectId &&
          committedReceipt.grant_digest === grantDigest &&
          committedReceipt.task_digest === taskDigest &&
          committedReceipt.idempotency_key_digest === idempotencyKeyDigest &&
          committedReceipt.input_hash === inputHash &&
          committedReceipt.registry_linkage_digest === verifiedAdmission.registryLinkageDigest
        );
        const reservationReader = exactCommittedReplayCandidate
          ? directory.registryAdmissionStore.getHistoricalReservation
          : directory.registryAdmissionStore.getReservation;
        directoryReservation = await reservationReader({
          admissionId: verifiedAdmission.admissionId,
          tenantId: normalizedTask.tenantId,
        });
      }
      if (!await verifyLedgerRegistryClaimReceipt(
        this.ctx.storage.sql, verifiedAdmission, normalizedTask,
        directoryReservation, preflightNowMs, grantDigest,
      )) {
        throw fail(
          "Task Admission Registry proof does not match the immutable Ledger Claim receipt and TenantDirectory reservation.",
          "TASK_ADMISSION_INVALID",
        );
      }
      if (verifiedAdmission.registryLinkageDigest !== undefined) {
        registryReservationLeaseUntil = directoryReservation.claimLeaseUntil;
        const registrySql = this.ctx.storage.sql;
        const claimRow = registrySql.exec(
          "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
          verifiedAdmission.admissionId,
        ).toArray()[0] ?? null;
        const auditRow = claimRow ? registrySql.exec(
          "SELECT * FROM orchestrator_audit_events WHERE event_id=? AND tenant_id=? AND project_id=?",
          claimRow.audit_event_id, normalizedTask.tenantId, normalizedTask.projectId,
        ).toArray()[0] ?? null : null;
        if (!claimRow || !auditRow) {
          throw fail("Verified Registry Claim provenance disappeared before receipt preparation.", "TASK_ADMISSION_INVALID");
        }
        let linkage;
        try {
          linkage = JSON.parse(claimRow.linkage_json);
        } catch {
          throw fail("Verified Registry Claim linkage is malformed.", "TASK_ADMISSION_INVALID");
        }
        const directoryReservationJson = canonicalJson(directoryReservation);
        const ledgerClaimProof = {
          admissionId: verifiedAdmission.admissionId,
          taskId: normalizedTask.taskId,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
          claimPrincipal: claimRow.claim_principal,
          claimEventId: claimRow.claim_event_id,
          claimRequestId: claimRow.claim_request_id,
          claimGeneration: Number(claimRow.claim_generation),
          claimAssertionJti: claimRow.claim_assertion_jti,
          claimLeaseUntil: Number(claimRow.claim_lease_until),
          linkageDigest: claimRow.linkage_digest,
          linkage,
          auditEventId: claimRow.audit_event_id,
          auditEventHash: claimRow.audit_event_hash,
          claimedAt: Number(claimRow.claimed_at),
        };
        const ledgerClaimReceiptJson = canonicalJson(ledgerClaimProof);
        registryReservationReceipt = {
          directoryReservationJson,
          directoryReservationDigest: await sha256Canonical(directoryReservation),
          ledgerClaimReceiptJson,
          ledgerClaimReceiptDigest: await sha256Canonical(ledgerClaimProof),
        };

        // A replay must return the original immutable proof, not compare it
        // byte-for-byte with a fresh Directory observation whose lease/time
        // fields may legitimately have advanced. Verify the persisted bytes,
        // digest and stable authority bindings before entering the commit
        // transaction; the table's append-only triggers prevent later changes.
        const existingRegistryReceipt = registrySql.exec(
          "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=? AND task_id=?",
          verifiedAdmission.admissionId, normalizedTask.taskId,
        ).toArray()[0] ?? null;
        if (existingRegistryReceipt) {
          let storedDirectoryProof;
          let storedClaimProof;
          try {
            storedDirectoryProof = JSON.parse(existingRegistryReceipt.directory_reservation_json);
            storedClaimProof = JSON.parse(existingRegistryReceipt.ledger_claim_receipt_json);
          } catch {
            throw fail("Persisted Registry Reservation proof JSON is malformed.", "LEDGER_SCHEMA_CORRUPT");
          }
          const storedDirectoryDigest = await sha256Canonical(storedDirectoryProof);
          const storedClaimDigest = await sha256Canonical(storedClaimProof);
          if (storedDirectoryDigest !== existingRegistryReceipt.directory_reservation_digest ||
              storedClaimDigest !== existingRegistryReceipt.ledger_claim_receipt_digest ||
              storedDirectoryProof.admissionId !== verifiedAdmission.admissionId ||
              storedDirectoryProof.taskId !== normalizedTask.taskId ||
              storedDirectoryProof.tenantId !== normalizedTask.tenantId ||
              storedDirectoryProof.projectId !== normalizedTask.projectId ||
              storedDirectoryProof.registryLinkageDigest !== verifiedAdmission.registryLinkageDigest ||
              storedDirectoryProof.reservationAssertionJti !== directoryReservation.reservationAssertionJti ||
              storedDirectoryProof.reservationKeyId !== directoryReservation.reservationKeyId ||
              storedDirectoryProof.reservationDigest !== directoryReservation.reservationDigest ||
              storedDirectoryProof.reservedAt !== directoryReservation.reservedAt ||
              existingRegistryReceipt.ledger_claim_receipt_json !== ledgerClaimReceiptJson ||
              existingRegistryReceipt.ledger_claim_receipt_digest !== registryReservationReceipt.ledgerClaimReceiptDigest ||
              storedClaimProof.admissionId !== verifiedAdmission.admissionId ||
              storedClaimProof.taskId !== normalizedTask.taskId ||
              storedClaimProof.tenantId !== normalizedTask.tenantId ||
              storedClaimProof.projectId !== normalizedTask.projectId ||
              storedClaimProof.linkageDigest !== verifiedAdmission.registryLinkageDigest ||
              existingRegistryReceipt.tenant_id !== normalizedTask.tenantId ||
              existingRegistryReceipt.project_id !== normalizedTask.projectId) {
            throw fail("Persisted Registry Reservation proof failed digest or stable-identity verification.", "LEDGER_SCHEMA_CORRUPT");
          }
          registryReservationReplayProof = {
            directoryReservationJson: existingRegistryReceipt.directory_reservation_json,
            directoryReservationDigest: existingRegistryReceipt.directory_reservation_digest,
            ledgerClaimReceiptJson: existingRegistryReceipt.ledger_claim_receipt_json,
            ledgerClaimReceiptDigest: existingRegistryReceipt.ledger_claim_receipt_digest,
          };
        }
      }
      // Advance durable trust state only after the Grant's signature and all
      // caller-bound claims and Registry Claim provenance have been verified.
      // Invalid bearer material must never mutate the trusted keyset high-water mark.
      const keysetObserved = this.ctx.storage.transactionSync(() =>
        observeAdmissionKeysetHighWater(
          this.ctx.storage.sql,
          admissionKeysetPolicy.keysetVersion,
          admissionKeysetFingerprint,
          preflightNowMs,
        ),
      );
      if (!keysetObserved) {
        throw fail(
          "Trusted Platform Admission keyset version rollback or same-version fingerprint change detected.",
          "TASK_ADMISSION_INVALID",
        );
      }
    } catch {
      return { created: false, reason: "TASK_ADMISSION_INVALID" };
    }

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        workerAssertion,
        {
          subject: "orchestrator-scheduler",
          role: "system",
          operation: "createTask",
          nowMs: preflightNowMs,
        },
      );
    } catch {
      return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const registryIntent = sql.exec(
        "SELECT * FROM orchestrator_registry_claim_intents WHERE admission_id=?",
        verifiedAdmission.admissionId,
      ).toArray()[0] ?? null;
      const registryReceipt = sql.exec(
        "SELECT * FROM orchestrator_registry_claim_receipts WHERE admission_id=?",
        verifiedAdmission.admissionId,
      ).toArray()[0] ?? null;
      if (verifiedAdmission.registryLinkageDigest === undefined) {
        if (registryIntent || registryReceipt) {
          return { created: false, reason: "TASK_ADMISSION_INVALID" };
        }
      } else if (!hasExpectedRegistryClaimTriggers(sql) ||
          !registryIntent || !registryReceipt ||
          registryReceipt.linkage_digest !== verifiedAdmission.registryLinkageDigest ||
          registryIntent.tenant_id !== normalizedTask.tenantId ||
          registryIntent.project_id !== normalizedTask.projectId ||
          registryIntent.task_id !== normalizedTask.taskId ||
          registryReceipt.tenant_id !== normalizedTask.tenantId ||
          registryReceipt.project_id !== normalizedTask.projectId ||
          registryReceipt.task_id !== normalizedTask.taskId) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }

      // Re-sample the Durable Object wall clock inside the commit boundary.
      // The request timestamp and asynchronous crypto time cannot authorize a
      // grant that expires before this transaction commits.
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:orchestrator-scheduler",
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = Math.max(commitTimeCandidateMs, previousClock?.last_seen_ms ?? commitTimeCandidateMs);
      const effectiveNowSeconds = Math.floor(effectiveNowMs / 1000);
      if (verifiedAdmission.exp <= effectiveNowSeconds) {
        return { created: false, reason: "TASK_ADMISSION_EXPIRED" };
      }
      if (verifiedAdmission.iat > effectiveNowSeconds + 30) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }

      const scopedIdempotencyKey = tenantProjectIdempotencyKey(
        normalizedTask.tenantId, normalizedTask.projectId, idempotencyKey,
      );
      const existing = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ?",
        scopedIdempotencyKey, normalizedTask.tenantId, normalizedTask.projectId,
      ).toArray()[0];
      if (existing) {
        if (existing.input_hash !== inputHash || existing.task_id !== normalizedTask.taskId) {
          return { created: false, conflict: true, reason: "IDEMPOTENCY_CONFLICT" };
        }
        const receiptRow = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          normalizedTask.taskId, normalizedTask.tenantId, normalizedTask.projectId,
        ).toArray()[0];
        if (!receiptRow) {
          return { created: false, reason: "TASK_ADMISSION_RECEIPT_MISSING" };
        }
        const registryReservationRow = sql.exec(
          "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=?",
          verifiedAdmission.admissionId,
        ).toArray()[0] ?? null;
        if (verifiedAdmission.registryLinkageDigest !== undefined) {
          if (!registryReservationRow) {
            const registryReceiptMigration = sql.exec(
              "SELECT applied_at FROM orchestrator_schema_migrations WHERE version=33",
            ).toArray()[0] ?? null;
            if (registryReceiptMigration &&
                Number(receiptRow.created_at) < Number(registryReceiptMigration.applied_at)) {
              // No backfill is performed for pre-v33 admissions. Their
              // historical proof was never durably captured in this Ledger.
              return {
                created: false,
                reason: "TASK_ADMISSION_REGISTRY_RESERVATION_RECEIPT_LEGACY_UNSUPPORTED",
              };
            }
            return {
              created: false,
              reason: "TASK_ADMISSION_REGISTRY_RESERVATION_RECEIPT_MISSING",
            };
          }
          if (!registryReservationReplayProof ||
              registryReservationRow.directory_reservation_json !== registryReservationReplayProof.directoryReservationJson ||
              registryReservationRow.directory_reservation_digest !== registryReservationReplayProof.directoryReservationDigest ||
              registryReservationRow.ledger_claim_receipt_json !== registryReservationReplayProof.ledgerClaimReceiptJson ||
              registryReservationRow.ledger_claim_receipt_digest !== registryReservationReplayProof.ledgerClaimReceiptDigest) {
            return { created: false, conflict: true, reason: "TASK_ADMISSION_REGISTRY_RESERVATION_RECEIPT_MISMATCH" };
          }
        } else if (registryReservationRow) {
          return { created: false, conflict: true, reason: "TASK_ADMISSION_REGISTRY_RESERVATION_RECEIPT_UNEXPECTED" };
        }
        if (receiptRow.grant_digest !== grantDigest ||
            receiptRow.task_digest !== taskDigest ||
            receiptRow.action !== verifiedAdmission.action ||
            receiptRow.resource_digest !== verifiedAdmission.resourceDigest ||
            receiptRow.idempotency_key_digest !== idempotencyKeyDigest ||
            receiptRow.input_hash !== inputHash ||
            receiptRow.admission_id !== verifiedAdmission.admissionId ||
            receiptRow.jti !== verifiedAdmission.jti ||
            receiptRow.registry_linkage_digest !== (verifiedAdmission.registryLinkageDigest ?? null)) {
          return { created: false, conflict: true, reason: "TASK_ADMISSION_RECEIPT_MISMATCH" };
        }
        const outboxIdempotencyKey = tenantProjectIdempotencyKey(
          normalizedTask.tenantId, normalizedTask.projectId, "task.admitted:" + grantDigest,
        );
        const outboxRow = sql.exec(
          "SELECT * FROM orchestrator_outbox_events WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
          outboxIdempotencyKey, normalizedTask.tenantId, normalizedTask.projectId, normalizedTask.taskId, "task.admitted",
        ).toArray()[0];
        if (!outboxRow) {
          return { created: false, reason: "TASK_ADMISSION_OUTBOX_MISSING" };
        }
        const consumedReplayNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
        if (consumedReplayNowMs === null) {
          return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        }
        return {
          created: false,
          replay: true,
          task: taskFromRow(existing),
          admissionReceipt: taskAdmissionReceiptFromRow(receiptRow),
          ...(registryReservationReplayProof ? {
            registryReservationReceipt: {
              directoryReservation: JSON.parse(registryReservationReplayProof.directoryReservationJson),
              directoryReservationDigest: registryReservationReplayProof.directoryReservationDigest,
              ledgerClaimReceipt: JSON.parse(registryReservationReplayProof.ledgerClaimReceiptJson),
              ledgerClaimReceiptDigest: registryReservationReplayProof.ledgerClaimReceiptDigest,
            },
          } : {}),
          outbox: { enqueued: false, replay: true, event: outboxFromRow(outboxRow) },
        };
      }

      // New Registry-bound admissions require the original Directory Claim
      // lease to remain live through the synchronous commit boundary. Exact
      // replay of an already committed immutable Task Admission Receipt is
      // handled above and does not depend on a still-live claim lease.
      if (verifiedAdmission.registryLinkageDigest !== undefined &&
          (!Number.isSafeInteger(registryReservationLeaseUntil) ||
           registryReservationLeaseUntil <= effectiveNowMs)) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }

      // Consume the one-time Scheduler assertion only after every pre-commit
      // Registry condition passes, in the same transaction as Task persistence.
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
      if (consumedNowMs === null) {
        return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }

      const taskIdExisting = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ?",
        normalizedTask.taskId,
      ).toArray()[0];
      if (taskIdExisting) {
        return { created: false, conflict: true, reason: "TASK_ID_CONFLICT" };
      }

      const reusedGrant = sql.exec(
        "SELECT admission_id, jti, task_id FROM orchestrator_task_admission_receipts " +
          "WHERE admission_id = ? OR jti = ? OR task_id = ?",
        verifiedAdmission.admissionId, verifiedAdmission.jti, normalizedTask.taskId,
      ).toArray()[0];
      if (reusedGrant) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }

      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        normalizedTask.taskId, scopedIdempotencyKey, inputHash, normalizedTask.state,
        normalizedTask.version, taskJson, normalizedTask.createdAt, normalizedTask.updatedAt,
        normalizedTask.tenantId, normalizedTask.projectId,
      );

      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "admission_id, jti, task_id, tenant_id, project_id, principal_id, action, resource_digest, task_digest, " +
          "idempotency_key_digest, input_hash, membership_id, membership_version, " +
          "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "issued_at, expires_at, key_id, grant_digest, created_at, registry_linkage_digest" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verifiedAdmission.admissionId, verifiedAdmission.jti, normalizedTask.taskId,
        normalizedTask.tenantId, normalizedTask.projectId, verifiedAdmission.sub,
        verifiedAdmission.action, verifiedAdmission.resourceDigest, taskDigest,
        idempotencyKeyDigest, inputHash, verifiedAdmission.membershipId,
        verifiedAdmission.membershipVersion, verifiedAdmission.policyScopeEpoch,
        verifiedAdmission.policyRuleVersion, verifiedAdmission.policyRuleResourceDigest,
        verifiedAdmission.policyDecisionId, verifiedAdmission.iat, verifiedAdmission.exp,
        admissionKeyId, grantDigest, consumedNowMs,
        verifiedAdmission.registryLinkageDigest ?? null,
      );
      if (verifiedAdmission.registryLinkageDigest !== undefined) {
        if (!registryReservationReceipt) {
          throw fail("Registry Reservation receipt was not prepared before commit.", "TASK_ADMISSION_INVALID");
        }
        sql.exec(
          "INSERT INTO orchestrator_registry_reservation_receipts (" +
            "admission_id,task_id,tenant_id,project_id,directory_reservation_json,directory_reservation_digest," +
            "ledger_claim_receipt_json,ledger_claim_receipt_digest,recorded_at" +
          ") VALUES (?,?,?,?,?,?,?,?,?)",
          verifiedAdmission.admissionId,
          normalizedTask.taskId,
          normalizedTask.tenantId,
          normalizedTask.projectId,
          registryReservationReceipt.directoryReservationJson,
          registryReservationReceipt.directoryReservationDigest,
          registryReservationReceipt.ledgerClaimReceiptJson,
          registryReservationReceipt.ledgerClaimReceiptDigest,
          consumedNowMs,
        );
        const persistedRegistryReceipt = sql.exec(
          "SELECT * FROM orchestrator_registry_reservation_receipts WHERE admission_id=? AND task_id=?",
          verifiedAdmission.admissionId, normalizedTask.taskId,
        ).toArray()[0] ?? null;
        if (!persistedRegistryReceipt ||
            persistedRegistryReceipt.directory_reservation_json !== registryReservationReceipt.directoryReservationJson ||
            persistedRegistryReceipt.directory_reservation_digest !== registryReservationReceipt.directoryReservationDigest ||
            persistedRegistryReceipt.ledger_claim_receipt_json !== registryReservationReceipt.ledgerClaimReceiptJson ||
            persistedRegistryReceipt.ledger_claim_receipt_digest !== registryReservationReceipt.ledgerClaimReceiptDigest ||
            persistedRegistryReceipt.recorded_at !== consumedNowMs) {
          throw fail("Registry Reservation receipt read-back verification failed; admission transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
        }
      }
      // The task becomes claimable only after its immutable Admission and
      // Registry Reservation receipts both exist.
      syncClaimCandidateInTransaction(sql, normalizedTask.taskId);

      const outboxInput = validateOutboxInput({
        eventId: "task-admitted-" + grantDigest.slice(0, 40),
        idempotencyKey: "task.admitted:" + grantDigest,
        taskId: normalizedTask.taskId,
        tenantId: normalizedTask.tenantId,
        projectId: normalizedTask.projectId,
        eventType: "task.admitted",
        now: consumedNowMs,
        payload: {
          admissionId: verifiedAdmission.admissionId,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
          taskId: normalizedTask.taskId,
          principalId: verifiedAdmission.sub,
          taskDigest,
          action: verifiedAdmission.action,
          resourceDigest: verifiedAdmission.resourceDigest,
          idempotencyKeyDigest,
          inputHash,
          membershipId: verifiedAdmission.membershipId,
          membershipVersion: verifiedAdmission.membershipVersion,
          policyScopeEpoch: verifiedAdmission.policyScopeEpoch,
          policyRuleVersion: verifiedAdmission.policyRuleVersion,
          policyRuleResourceDigest: verifiedAdmission.policyRuleResourceDigest,
          policyDecisionId: verifiedAdmission.policyDecisionId,
          grantDigest,
          ...(verifiedAdmission.registryLinkageDigest !== undefined
            ? { registryLinkageDigest: verifiedAdmission.registryLinkageDigest }
            : {}),
        },
      });
      const outbox = enqueueOutboxInTransaction(sql, outboxInput);
      if (!outbox.enqueued) {
        throw fail("Task Admission Outbox event could not be committed.", "TASK_ADMISSION_OUTBOX_CONFLICT");
      }

      const receiptRow = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        verifiedAdmission.admissionId,
      ).toArray()[0];
      return {
        created: true,
        task: normalizedTask,
        admissionReceipt: taskAdmissionReceiptFromRow(receiptRow),
        outbox,
      };
    });
  }

  async getTerminalTaskReceipt({ taskId, tenantId, projectId } = {}) {
    try {
      identifier(taskId, "taskId");
      identifier(tenantId, "tenantId");
      identifier(projectId, "projectId");
    } catch {
      return { found: false, valid: false, terminal: false, reason: "INVALID_TASK_SCOPE" };
    }

    const sql = this.ctx.storage.sql;
    const row = sql.exec(
      "SELECT * FROM orchestrator_tasks WHERE task_id = ? " +
      "AND json_extract(task_json, '$.tenantId') = ? " +
      "AND json_extract(task_json, '$.projectId') = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    if (!row) {
      return { found: false, valid: false, terminal: false, reason: "TASK_NOT_FOUND" };
    }
    const admissionRow = sql.exec(
      "SELECT * FROM orchestrator_task_admission_receipts " +
      "WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    if (!admissionRow) {
      return { found: true, valid: false, terminal: false, reason: "TASK_ADMISSION_RECEIPT_MISSING" };
    }

    const task = taskFromRow(row);
    const admissionReceipt = taskAdmissionReceiptFromRow(admissionRow);
    if (!task || !admissionReceipt ||
        task.taskId !== taskId ||
        task.tenantId !== tenantId ||
        task.projectId !== projectId ||
        task.state !== row.state ||
        Number(task.version) !== Number(row.version) ||
        Number(task.updatedAt) !== Number(row.updated_at) ||
        admissionReceipt.taskId !== taskId ||
        admissionReceipt.tenantId !== tenantId ||
        admissionReceipt.projectId !== projectId) {
      return { found: true, valid: false, terminal: false, reason: "TASK_TERMINAL_RECEIPT_INCONSISTENT" };
    }

    let completionReviewProof = null;
    if (row.state === "COMPLETED") {
      const transition = task.lastTransition;
      const evidence = transition?.evidence;
      const reviewRequestId = evidence?.reviewRequestId;
      const completionReceiptId = evidence?.reviewReceiptId;
      if (typeof reviewRequestId !== "string" || !IDENTIFIER.test(reviewRequestId) ||
          typeof completionReceiptId !== "string" || !IDENTIFIER.test(completionReceiptId)) {
        return {
          found: true,
          valid: false,
          terminal: false,
          reason: "TASK_COMPLETION_REVIEW_RECEIPT_MISSING",
        };
      }

      const reviewRequestRow = sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests " +
        "WHERE review_request_id = ? AND task_id = ? AND tenant_id = ? AND project_id = ?",
        reviewRequestId, taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      const completionReceiptRow = sql.exec(
        "SELECT * FROM orchestrator_completion_review_receipts " +
        "WHERE receipt_id = ? AND review_request_id = ? AND task_id = ? AND tenant_id = ? AND project_id = ?",
        completionReceiptId, reviewRequestId, taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      if (!reviewRequestRow || !completionReceiptRow) {
        return {
          found: true,
          valid: false,
          terminal: false,
          reason: "TASK_COMPLETION_REVIEW_RECEIPT_MISSING",
        };
      }

      let reviewReceipt;
      try {
        reviewReceipt = completionReviewReceiptFromRow(completionReceiptRow);
      } catch {
        return {
          found: true,
          valid: false,
          terminal: false,
          reason: "TASK_COMPLETION_REVIEW_RECEIPT_INCONSISTENT",
        };
      }
      const reviewReport = reviewReceipt?.reviewReport;
      const acceptance = reviewReport?.acceptance;
      const durableReviewerProvenance = [
        completionReceiptRow.reviewer_role,
        completionReceiptRow.reviewer_operation,
        completionReceiptRow.reviewer_issued_at,
        completionReceiptRow.reviewer_expires_at,
        completionReceiptRow.reviewer_consumed_at,
      ].every(value => value !== null && value !== undefined);
      const reviewerAssertion = durableReviewerProvenance
        ? {
            subject: completionReceiptRow.reviewer_id,
            role: completionReceiptRow.reviewer_role,
            operation: completionReceiptRow.reviewer_operation,
            key_id: completionReceiptRow.reviewer_key_id,
            issued_at: completionReceiptRow.reviewer_issued_at,
            expires_at: completionReceiptRow.reviewer_expires_at,
            consumed_at: completionReceiptRow.reviewer_consumed_at,
          }
        : sql.exec(
            "SELECT subject, role, operation, key_id, issued_at, expires_at, consumed_at " +
            "FROM orchestrator_consumed_assertions WHERE jti = ?",
            completionReceiptRow.reviewer_jti,
          ).toArray()[0] ?? null;
      const evidenceSections = [
        "counterEvidence",
        "alternatives",
        "falsificationConditions",
        "distinguishingTests",
      ];
      const reportEvidenceComplete = reviewReport && typeof reviewReport === "object" &&
        !Array.isArray(reviewReport) &&
        evidenceSections.every(section =>
          Array.isArray(reviewReport[section]) &&
          reviewReport[section].length > 0 &&
          reviewReport[section].every(item =>
            item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).length > 0));
      const acceptancePassed = acceptance && typeof acceptance === "object" &&
        !Array.isArray(acceptance) &&
        acceptance.passed === true &&
        Array.isArray(acceptance.criteria) &&
        acceptance.criteria.length > 0 &&
        acceptance.criteria.every(item =>
          item && typeof item === "object" && !Array.isArray(item) && item.passed === true);
      const reviewReportDigest = reportEvidenceComplete
        ? await sha256Canonical(reviewReport)
        : null;
      const approval = evidence?.approval;
      const receiptConsistent =
        reviewReceipt.receiptId === completionReceiptId &&
        reviewReceipt.reviewRequestId === reviewRequestId &&
        reviewReceipt.taskId === taskId &&
        reviewReceipt.tenantId === tenantId &&
        reviewReceipt.projectId === projectId &&
        reviewReceipt.taskStateBefore === "REVIEW_PENDING" &&
        reviewReceipt.taskStateAfter === "COMPLETED" &&
        reviewReceipt.requestStatusAfter === "ACCEPTED" &&
        ["SUPPORTED", "PROVISIONALLY_SUPPORTED"].includes(reviewReceipt.outcome) &&
        reviewReceipt.outcome === reviewReport?.outcome &&
        reviewReceipt.provisionalCompletionAuthorized ===
          (reviewReceipt.outcome === "PROVISIONALLY_SUPPORTED") &&
        (reviewReceipt.outcome === "PROVISIONALLY_SUPPORTED"
          ? reviewReceipt.provisionalCompletionPolicyVersion === reviewReceipt.policyVersion
          : reviewReceipt.provisionalCompletionPolicyVersion === "") &&
        reviewReportDigest === reviewReceipt.reviewReportDigest &&
        reportEvidenceComplete &&
        acceptancePassed &&
        reviewRequestRow.status === "ACCEPTED" &&
        reviewRequestRow.task_id === taskId &&
        reviewRequestRow.tenant_id === tenantId &&
        reviewRequestRow.project_id === projectId &&
        Number(reviewRequestRow.task_version) === Number(reviewReceipt.taskVersion) &&
        Number(reviewReceipt.taskVersionAfter) === Number(row.version) &&
        Number(reviewReceipt.taskVersionAfter) === Number(reviewReceipt.taskVersion) + 1 &&
        reviewRequestRow.executor_id === task.executorId &&
        reviewRequestRow.commit_sha === reviewReceipt.commitSha &&
        reviewRequestRow.commit_sha === task.commitSha &&
        reviewRequestRow.evidence_digest === reviewReceipt.evidenceDigest &&
        reviewRequestRow.policy_version === reviewReceipt.policyVersion &&
        Number(reviewReceipt.leaseGeneration) > 0 &&
        typeof reviewReceipt.reviewerId === "string" &&
        reviewReceipt.reviewerId.length > 0 &&
        reviewReceipt.reviewerId !== reviewRequestRow.executor_id &&
        typeof reviewReceipt.reviewerKeyId === "string" &&
        reviewReceipt.reviewerKeyId.length > 0 &&
        typeof reviewReceipt.reviewerJti === "string" &&
        reviewReceipt.reviewerJti === completionReceiptRow.reviewer_jti &&
        typeof completionReceiptRow.assertion_digest === "string" &&
        SHA256.test(completionReceiptRow.assertion_digest) &&
        reviewerAssertion?.subject === reviewReceipt.reviewerId &&
        reviewerAssertion?.role === "reviewer" &&
        reviewerAssertion?.operation === "submitCompletionReview" &&
        reviewerAssertion?.key_id === reviewReceipt.reviewerKeyId &&
        Number.isSafeInteger(Number(reviewerAssertion.issued_at)) &&
        Number.isSafeInteger(Number(reviewerAssertion.expires_at)) &&
        Number(reviewerAssertion.expires_at) > Number(reviewerAssertion.issued_at) &&
        Number.isSafeInteger(Number(reviewerAssertion.consumed_at)) &&
        Number(reviewerAssertion.consumed_at) >= Number(reviewerAssertion.issued_at) - 5 &&
        Number(reviewerAssertion.consumed_at) <= Number(reviewerAssertion.expires_at) + 5 &&
        transition?.from === "REVIEW_PENDING" &&
        transition?.to === "COMPLETED" &&
        transition?.actorId === reviewReceipt.reviewerId &&
        evidence.reviewRequestId === reviewRequestId &&
        evidence.reviewReceiptId === completionReceiptId &&
        evidence.reviewOutcome === reviewReceipt.outcome &&
        evidence.reviewReportDigest === reviewReceipt.reviewReportDigest &&
        evidence.evidenceDigest === reviewReceipt.evidenceDigest &&
        evidence.policyVersion === reviewReceipt.policyVersion &&
        evidence.commitSha === reviewReceipt.commitSha &&
        approval?.reviewerId === reviewReceipt.reviewerId &&
        approval?.executorId === reviewRequestRow.executor_id &&
        approval?.independent === true &&
        approval?.commitSha === reviewReceipt.commitSha;
      if (!receiptConsistent) {
        return {
          found: true,
          valid: false,
          terminal: false,
          reason: "TASK_COMPLETION_REVIEW_RECEIPT_INCONSISTENT",
        };
      }
      completionReviewProof = {
        reviewRequestId,
        completionReviewReceiptId: completionReceiptId,
        reviewOutcome: reviewReceipt.outcome,
        reviewReportDigest: reviewReceipt.reviewReportDigest,
        reviewerId: reviewReceipt.reviewerId,
        reviewerJti: reviewReceipt.reviewerJti,
        reviewerKeyId: reviewReceipt.reviewerKeyId,
        reviewerRole: reviewerAssertion.role,
        reviewerOperation: reviewerAssertion.operation,
        reviewerIssuedAt: Number(reviewerAssertion.issued_at),
        reviewerExpiresAt: Number(reviewerAssertion.expires_at),
        reviewerConsumedAt: Number(reviewerAssertion.consumed_at),
        reviewerAssertionDigest: completionReceiptRow.assertion_digest,
        reviewerLeaseGeneration: reviewReceipt.leaseGeneration,
        commitSha: reviewReceipt.commitSha,
        evidenceDigest: reviewReceipt.evidenceDigest,
        policyVersion: reviewReceipt.policyVersion,
        provisionalCompletionAuthorized: reviewReceipt.provisionalCompletionAuthorized,
        provisionalCompletionPolicyVersion: reviewReceipt.provisionalCompletionPolicyVersion,
        taskVersionBefore: reviewReceipt.taskVersion,
        taskVersionAfter: reviewReceipt.taskVersionAfter,
        reviewReceiptCreatedAt: reviewReceipt.createdAt,
      };
    }

    const payload = {
      receiptVersion: 2,
      taskId,
      tenantId,
      projectId,
      state: row.state,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      admissionId: admissionReceipt.admissionId,
      admissionJti: admissionReceipt.jti,
      taskDigest: admissionReceipt.taskDigest,
      grantDigest: admissionReceipt.grantDigest,
      completionReview: completionReviewProof,
    };
    return {
      found: true,
      valid: true,
      terminal: isTerminalTaskState(row.state),
      ...payload,
      receiptDigest: await sha256Canonical(payload),
    };
  }

  async getRegistryTerminalTaskReceiptV3({ taskId, tenantId, projectId } = {}) {
    // Keep v2 as the authoritative compatibility validator. This endpoint only
    // adds the immutable Registry linkage field under a distinct canonical version.
    const v2 = await this.getTerminalTaskReceipt({ taskId, tenantId, projectId });
    if (!v2 || v2.found !== true || v2.valid !== true) return v2;
    if (v2.terminal !== true) {
      return { found: true, valid: false, terminal: false, reason: "TASK_NOT_TERMINAL" };
    }

    const sql = this.ctx.storage.sql;
    const snapshot = this.ctx.storage.transactionSync(() => {
      const taskRow = sql.exec(
        "SELECT task_id, tenant_id, project_id, state, version, updated_at " +
        "FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      const admissionRow = sql.exec(
        "SELECT admission_id, jti, task_id, tenant_id, project_id, task_digest, grant_digest, registry_linkage_digest " +
        "FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      if (!taskRow || !admissionRow) return null;
      return {
        taskId: taskRow.task_id,
        tenantId: taskRow.tenant_id,
        projectId: taskRow.project_id,
        state: taskRow.state,
        version: Number(taskRow.version),
        updatedAt: Number(taskRow.updated_at),
        admissionId: admissionRow.admission_id,
        admissionJti: admissionRow.jti,
        taskDigest: admissionRow.task_digest,
        grantDigest: admissionRow.grant_digest,
        registryLinkageDigest: admissionRow.registry_linkage_digest,
      };
    });

    if (!snapshot ||
        snapshot.taskId !== taskId ||
        snapshot.tenantId !== tenantId ||
        snapshot.projectId !== projectId ||
        snapshot.state !== v2.state ||
        snapshot.version !== v2.version ||
        snapshot.updatedAt !== v2.updatedAt ||
        snapshot.admissionId !== v2.admissionId ||
        snapshot.admissionJti !== v2.admissionJti ||
        snapshot.taskDigest !== v2.taskDigest ||
        snapshot.grantDigest !== v2.grantDigest) {
      return { found: true, valid: false, terminal: false, reason: "TASK_TERMINAL_RECEIPT_CHANGED" };
    }
    if (!SHA256.test(snapshot.registryLinkageDigest ?? "")) {
      return { found: true, valid: false, terminal: true, reason: "REGISTRY_LINKAGE_REQUIRED" };
    }

    const payload = {
      receiptVersion: 3,
      taskId: snapshot.taskId,
      tenantId: snapshot.tenantId,
      projectId: snapshot.projectId,
      state: snapshot.state,
      version: snapshot.version,
      updatedAt: snapshot.updatedAt,
      admissionId: snapshot.admissionId,
      admissionJti: snapshot.admissionJti,
      taskDigest: snapshot.taskDigest,
      grantDigest: snapshot.grantDigest,
      registryLinkageDigest: snapshot.registryLinkageDigest,
      completionReview: v2.completionReview,
    };
    const receiptDigest = await sha256Canonical(payload);

    // Recheck the exact snapshot after the asynchronous digest calculation so
    // a concurrent Task transition cannot produce a receipt over mixed versions.
    const unchanged = this.ctx.storage.transactionSync(() => {
      const taskRow = sql.exec(
        "SELECT state, version, updated_at FROM orchestrator_tasks " +
        "WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      const admissionRow = sql.exec(
        "SELECT admission_id, jti, task_digest, grant_digest, registry_linkage_digest " +
        "FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      return Boolean(
        taskRow &&
        taskRow.state === snapshot.state &&
        Number(taskRow.version) === snapshot.version &&
        Number(taskRow.updated_at) === snapshot.updatedAt &&
        admissionRow &&
        admissionRow.admission_id === snapshot.admissionId &&
        admissionRow.jti === snapshot.admissionJti &&
        admissionRow.task_digest === snapshot.taskDigest &&
        admissionRow.grant_digest === snapshot.grantDigest &&
        admissionRow.registry_linkage_digest === snapshot.registryLinkageDigest
      );
    });
    if (!unchanged) {
      return { found: true, valid: false, terminal: false, reason: "TASK_TERMINAL_RECEIPT_CHANGED" };
    }

    return {
      found: true,
      valid: true,
      terminal: true,
      ...payload,
      receiptDigest,
    };
  }

  getTask({ taskId, tenantId, projectId } = {}) {
    try {
      identifier(taskId, "taskId");
      identifier(tenantId, "tenantId");
      identifier(projectId, "projectId");
    } catch {
      return null;
    }
    const row = this.ctx.storage.sql.exec(
      "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    return taskFromRow(row);
  }

  async claimCompletionReview({ reviewRequestId, reviewerId, reviewerAssertion, membershipAssertion, now } = {}) {
    const reviewerKeyRegistry = this.env?.COMPLETION_REVIEWER_PUBLIC_KEYS;
    if (typeof reviewerKeyRegistry !== "string" ||
        reviewerKeyRegistry.length < 2 || reviewerKeyRegistry.length > 8192) {
      return { claimed: false, reason: "REVIEWER_AUTHORITY_NOT_CONFIGURED" };
    }
    if (typeof reviewerAssertion !== "string") {
      return { claimed: false, reason: "REVIEWER_ASSERTION_REQUIRED" };
    }
    identifier(reviewRequestId, "reviewRequestId");
    identifier(reviewerId, "reviewerId");
    timestamp(now);
    const trustedNowMs = Date.now();
    let verifiedReviewer;
    try {
      // Never trust a caller-supplied timestamp for Reviewer authentication.
      // Verify the Ed25519 assertion against the Ledger host clock before
      // entering the synchronous transaction.
      verifiedReviewer = await verifyReviewerAssertion(
        reviewerKeyRegistry,
        reviewerAssertion,
        { reviewerId, nowMs: trustedNowMs },
      );
    } catch {
      return { claimed: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
    }
    if (verifiedReviewer.reviewRequestId !== reviewRequestId) {
      return { claimed: false, reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH" };
    }
    const membershipRegistry = this.env?.TENANT_MEMBERSHIP_AUTHORITY_PUBLIC_KEYS;
    if (typeof membershipRegistry !== "string" || membershipRegistry.length < 2) {
      return { claimed: false, reason: "TENANT_MEMBERSHIP_AUTHORITY_NOT_CONFIGURED" };
    }
    try {
      await verifyTenantMembershipAssertion(membershipRegistry, membershipAssertion, {
        tenantId: verifiedReviewer.tenantId,
        principalId: reviewerId,
        membershipId: verifiedReviewer.membershipId,
        membershipVersion: verifiedReviewer.membershipVersion,
        authorizationEpoch: verifiedReviewer.authorizationEpoch,
      }, trustedNowMs);
    } catch {
      return { claimed: false, reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    const reviewLeaseMs = 60_000;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, trustedNowMs, "worker:reviewer:" + reviewerId);
      if (effectiveNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
      }
      const request = sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!request) return { claimed: false, reason: "REVIEW_REQUEST_NOT_FOUND" };

      const claimsMatch =
        request.tenant_id === verifiedReviewer.tenantId &&
        request.project_id === verifiedReviewer.projectId &&
        request.task_id === verifiedReviewer.taskId &&
        request.task_version === verifiedReviewer.taskVersion &&
        request.executor_id === verifiedReviewer.executorId &&
        request.commit_sha === verifiedReviewer.commitSha &&
        request.evidence_digest === verifiedReviewer.evidenceDigest &&
        request.policy_version === verifiedReviewer.policyVersion &&
        request.challenge_nonce === verifiedReviewer.challengeNonce;
      if (!claimsMatch) {
        return { claimed: false, reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH" };
      }
      const membershipFence = sql.exec(
        "SELECT principal_id, membership_version, authorization_epoch FROM " +
          "orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        verifiedReviewer.tenantId, verifiedReviewer.membershipId,
      ).toArray()[0];
      if (membershipFence) {
        return {
          claimed: false,
          reason: membershipFence.principal_id === reviewerId
            ? "REVIEWER_MEMBERSHIP_REVOKED"
            : "REVIEWER_MEMBERSHIP_SCOPE_MISMATCH",
        };
      }
      if (verifiedReviewer.authorizationEpoch !== 0) {
        return { claimed: false, reason: "REVIEWER_AUTHORIZATION_EPOCH_NOT_PROJECTED" };
      }
      if (request.executor_id === reviewerId) {
        return { claimed: false, reason: "REVIEWER_MUST_BE_DISTINCT_FROM_EXECUTOR" };
      }
      if (!["PENDING", "IN_PROGRESS"].includes(request.status)) {
        return { claimed: false, reason: "REVIEW_REQUEST_NOT_CLAIMABLE" };
      }

      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        request.task_id, request.tenant_id, request.project_id,
      ).toArray()[0];
      if (!taskRow || !hasTaskAdmissionReceipt(sql, {
        taskId: request.task_id,
        tenantId: request.tenant_id,
        projectId: request.project_id,
      })) {
        return { claimed: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const task = taskFromRow(taskRow);
      if (task.state !== "REVIEW_PENDING" ||
          task.version !== request.task_version ||
          task.commitSha !== request.commit_sha) {
        return { claimed: false, reason: "REVIEW_REQUEST_STALE" };
      }

      const lease = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!lease) return { claimed: false, reason: "REVIEW_LEASE_NOT_FOUND" };
      if (verifiedReviewer.leaseGeneration !== lease.lease_generation) {
        return { claimed: false, reason: "REVIEW_LEASE_GENERATION_MISMATCH" };
      }

      const activeLease = lease.reviewer_id !== null && lease.lease_until > effectiveNowMs;
      if (activeLease) {
        if (lease.reviewer_id !== reviewerId) {
          return { claimed: false, reason: "REVIEW_LEASE_HELD_BY_ANOTHER_REVIEWER" };
        }
        const consumedRetry = consumeReviewerAssertion(sql, verifiedReviewer, effectiveNowMs);
        if (consumedRetry === null) {
          return { claimed: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
        }
        return {
          claimed: true,
          replay: true,
          reviewRequestId,
          taskId: request.task_id,
          reviewerId,
          leaseGeneration: lease.lease_generation,
          leaseUntil: lease.lease_until,
        };
      }

      if (lease.lease_generation >= Number.MAX_SAFE_INTEGER) {
        return { claimed: false, reason: "REVIEW_LEASE_GENERATION_EXHAUSTED" };
      }
      if (effectiveNowMs > Number.MAX_SAFE_INTEGER - reviewLeaseMs) {
        return { claimed: false, reason: "REVIEW_LEASE_EXPIRY_OVERFLOW" };
      }
      const consumedNowMs = consumeReviewerAssertion(sql, verifiedReviewer, effectiveNowMs);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
      }
      const nextGeneration = lease.lease_generation + 1;
      const leaseUntil = consumedNowMs + reviewLeaseMs;
      sql.exec(
        "UPDATE orchestrator_completion_review_leases " +
          "SET reviewer_id = ?, lease_generation = ?, lease_until = ?, updated_at = ? " +
          "WHERE review_request_id = ? AND lease_generation = ? AND lease_until <= ?",
        reviewerId, nextGeneration, leaseUntil, consumedNowMs,
        reviewRequestId, lease.lease_generation, consumedNowMs,
      );
      const changed = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!changed || changed.reviewer_id !== reviewerId ||
          changed.lease_generation !== nextGeneration ||
          changed.lease_until !== leaseUntil) {
        throw fail("Reviewer Lease read-back verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      sql.exec(
        "UPDATE orchestrator_completion_review_requests SET status = 'IN_PROGRESS', updated_at = ? " +
          "WHERE review_request_id = ? AND status IN ('PENDING','IN_PROGRESS')",
        consumedNowMs, reviewRequestId,
      );
      const persistedRequest = sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (persistedRequest?.status !== "IN_PROGRESS") {
        throw fail("Reviewer request status read-back verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      return {
        claimed: true,
        replay: false,
        reviewRequestId,
        taskId: request.task_id,
        reviewerId,
        leaseGeneration: nextGeneration,
        leaseUntil,
      };
    });
  }

  async submitCompletionReview({
    reviewRequestId, reviewerId, reviewerAssertion, membershipAssertion, reviewReport, now,
  } = {}) {
    const reviewerKeyRegistry = this.env?.COMPLETION_REVIEWER_PUBLIC_KEYS;
    if (typeof reviewerKeyRegistry !== "string" ||
        reviewerKeyRegistry.length < 2 || reviewerKeyRegistry.length > 8192) {
      return { submitted: false, reason: "REVIEWER_AUTHORITY_NOT_CONFIGURED" };
    }
    if (typeof reviewerAssertion !== "string") {
      return { submitted: false, reason: "REVIEWER_ASSERTION_REQUIRED" };
    }
    identifier(reviewRequestId, "reviewRequestId");
    identifier(reviewerId, "reviewerId");
    timestamp(now);

    const reviewOutcomes = new Set([
      "SUPPORTED", "PROVISIONALLY_SUPPORTED", "UNKNOWN", "DISPUTED", "REJECTED",
    ]);
    if (!reviewReport || typeof reviewReport !== "object" || Array.isArray(reviewReport) ||
        !reviewOutcomes.has(reviewReport.outcome)) {
      return { submitted: false, reason: "INVALID_REVIEW_REPORT" };
    }
    const requiredEvidenceSections = [
      "counterEvidence", "alternatives", "falsificationConditions", "distinguishingTests",
    ];
    if (requiredEvidenceSections.some(section =>
      !Array.isArray(reviewReport[section]) ||
      reviewReport[section].length === 0 ||
      reviewReport[section].some(item =>
        !item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length === 0))) {
      return { submitted: false, reason: "REVIEW_EVIDENCE_INCOMPLETE" };
    }
    if (["SUPPORTED", "PROVISIONALLY_SUPPORTED"].includes(reviewReport.outcome) &&
        (!reviewReport.acceptance ||
         typeof reviewReport.acceptance !== "object" ||
         Array.isArray(reviewReport.acceptance) ||
         reviewReport.acceptance.passed !== true ||
         !Array.isArray(reviewReport.acceptance.criteria) ||
         reviewReport.acceptance.criteria.length === 0 ||
         !reviewReport.acceptance.criteria.every(item =>
           item && typeof item === "object" && !Array.isArray(item) && item.passed === true))) {
      return { submitted: false, reason: "ACCEPTANCE_NOT_PASSED" };
    }

    let reviewReportJson;
    try {
      reviewReportJson = serializeBounded(reviewReport, "completion review report");
    } catch (error) {
      return {
        submitted: false,
        reason: typeof error?.code === "string" ? error.code : "INVALID_REVIEW_REPORT",
      };
    }
    const reviewReportDigest = await sha256Canonical(reviewReport);
    const trustedNowMs = Date.now();
    let verifiedReviewer;
    try {
      verifiedReviewer = await verifyReviewerAssertion(
        reviewerKeyRegistry,
        reviewerAssertion,
        { reviewerId, nowMs: trustedNowMs, operation: "submitCompletionReview" },
      );
    } catch {
      return { submitted: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
    }
    if (verifiedReviewer.reviewRequestId !== reviewRequestId ||
        verifiedReviewer.reviewOutcome !== reviewReport.outcome ||
        verifiedReviewer.reviewReportDigest !== reviewReportDigest) {
      return { submitted: false, reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH" };
    }
    const membershipRegistry = this.env?.TENANT_MEMBERSHIP_AUTHORITY_PUBLIC_KEYS;
    if (typeof membershipRegistry !== "string" || membershipRegistry.length < 2) {
      return { submitted: false, reason: "TENANT_MEMBERSHIP_AUTHORITY_NOT_CONFIGURED" };
    }
    try {
      await verifyTenantMembershipAssertion(membershipRegistry, membershipAssertion, {
        tenantId: verifiedReviewer.tenantId,
        principalId: reviewerId,
        membershipId: verifiedReviewer.membershipId,
        membershipVersion: verifiedReviewer.membershipVersion,
        authorizationEpoch: verifiedReviewer.authorizationEpoch,
      }, trustedNowMs);
    } catch {
      return { submitted: false, reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED" };
    }
    const assertionDigest = await sha256Canonical({ assertion: reviewerAssertion });

    const receiptId = "review-receipt-" + await sha256Canonical({
      reviewRequestId,
      leaseGeneration: verifiedReviewer.leaseGeneration,
    });
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(
        sql, trustedNowMs, "worker:reviewer:" + reviewerId,
      );
      if (effectiveNowMs === null) {
        return { submitted: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
      }
      const request = sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!request) return { submitted: false, reason: "REVIEW_REQUEST_NOT_FOUND" };

      const claimsMatch =
        request.tenant_id === verifiedReviewer.tenantId &&
        request.project_id === verifiedReviewer.projectId &&
        request.task_id === verifiedReviewer.taskId &&
        request.task_version === verifiedReviewer.taskVersion &&
        request.executor_id === verifiedReviewer.executorId &&
        request.commit_sha === verifiedReviewer.commitSha &&
        request.evidence_digest === verifiedReviewer.evidenceDigest &&
        request.policy_version === verifiedReviewer.policyVersion &&
        request.challenge_nonce === verifiedReviewer.challengeNonce;
      if (!claimsMatch) {
        return { submitted: false, reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH" };
      }
      if (request.executor_id === reviewerId) {
        return { submitted: false, reason: "REVIEWER_MUST_BE_DISTINCT_FROM_EXECUTOR" };
      }

      const existingReceipt = sql.exec(
        "SELECT * FROM orchestrator_completion_review_receipts " +
          "WHERE review_request_id = ? AND lease_generation = ?",
        reviewRequestId, verifiedReviewer.leaseGeneration,
      ).toArray()[0];
      if (existingReceipt) {
        const exactReplay =
          existingReceipt.receipt_id === receiptId &&
          existingReceipt.review_request_id === reviewRequestId &&
          existingReceipt.task_id === request.task_id &&
          existingReceipt.tenant_id === request.tenant_id &&
          existingReceipt.project_id === request.project_id &&
          existingReceipt.task_version === request.task_version &&
          existingReceipt.reviewer_id === reviewerId &&
          existingReceipt.review_outcome === reviewReport.outcome &&
          existingReceipt.review_report_digest === reviewReportDigest &&
          existingReceipt.commit_sha === request.commit_sha &&
          existingReceipt.evidence_digest === request.evidence_digest &&
          existingReceipt.policy_version === request.policy_version;
        if (!exactReplay) {
          return { submitted: false, reason: "REVIEW_RECEIPT_CONFLICT" };
        }
        if (existingReceipt.assertion_digest !== assertionDigest) {
          const consumedReplayNowMs = consumeReviewerAssertion(
            sql, verifiedReviewer, effectiveNowMs,
          );
          if (consumedReplayNowMs === null) {
            return { submitted: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
          }
        } else {
          const consumedOriginal = sql.exec(
            "SELECT jti FROM orchestrator_consumed_assertions WHERE jti = ? " +
              "AND subject = ? AND operation = 'submitCompletionReview'",
            verifiedReviewer.jti, reviewerId,
          ).toArray()[0];
          if (!consumedOriginal) {
            throw fail("Review receipt has no matching consumed Reviewer JTI.", "LEDGER_SCHEMA_CORRUPT");
          }
        }
        const currentTaskRow = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          request.task_id, request.tenant_id, request.project_id,
        ).toArray()[0];
        const existingOutbox = sql.exec(
          "SELECT * FROM orchestrator_outbox_events WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
          receiptId, request.tenant_id, request.project_id,
        ).toArray()[0];
        const replayTask = currentTaskRow ? taskFromRow(currentTaskRow) : null;
        const replayOutboxPayload = {
          receiptId,
          reviewRequestId,
          taskId: existingReceipt.task_id,
          tenantId: existingReceipt.tenant_id,
          projectId: existingReceipt.project_id,
          taskVersion: existingReceipt.task_version,
          taskVersionAfter: existingReceipt.task_version_after,
          reviewerId: existingReceipt.reviewer_id,
          leaseGeneration: existingReceipt.lease_generation,
          outcome: existingReceipt.review_outcome,
          reviewReportDigest: existingReceipt.review_report_digest,
          taskStateAfter: existingReceipt.task_state_after,
          requestStatusAfter: existingReceipt.request_status_after,
          policyVersion: existingReceipt.policy_version,
        };
        if (!replayTask || replayTask.state !== existingReceipt.task_state_after ||
            replayTask.version !== existingReceipt.task_version_after ||
            !existingOutbox || existingOutbox.event_type !== "TASK_REVIEW_SUBMITTED" ||
            existingOutbox.payload_json !== canonicalJson(replayOutboxPayload)) {
          throw fail("Review receipt replay is missing or mismatching its Task or Outbox record.", "LEDGER_SCHEMA_CORRUPT");
        }
        return {
          submitted: true,
          replay: true,
          outcome: existingReceipt.review_outcome,
          task: replayTask,
          reviewReceipt: completionReviewReceiptFromRow(existingReceipt),
          outbox: { enqueued: false, replay: true, event: outboxFromRow(existingOutbox) },
        };
      }

      const membershipFence = sql.exec(
        "SELECT principal_id, membership_version, authorization_epoch FROM " +
          "orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        verifiedReviewer.tenantId, verifiedReviewer.membershipId,
      ).toArray()[0];
      if (membershipFence) {
        return {
          submitted: false,
          reason: membershipFence.principal_id === reviewerId
            ? "REVIEWER_MEMBERSHIP_REVOKED"
            : "REVIEWER_MEMBERSHIP_SCOPE_MISMATCH",
        };
      }
      if (verifiedReviewer.authorizationEpoch !== 0) {
        return { submitted: false, reason: "REVIEWER_AUTHORIZATION_EPOCH_NOT_PROJECTED" };
      }
      if (this.env?.COMPLETION_REVIEW_POLICY_VERSION !== request.policy_version) {
        return { submitted: false, reason: "REVIEW_POLICY_VERSION_MISMATCH" };
      }
      if (request.status !== "IN_PROGRESS") {
        return { submitted: false, reason: "REVIEW_REQUEST_NOT_SUBMITTABLE" };
      }
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        request.task_id, request.tenant_id, request.project_id,
      ).toArray()[0];
      if (!taskRow || !hasTaskAdmissionReceipt(sql, {
        taskId: request.task_id,
        tenantId: request.tenant_id,
        projectId: request.project_id,
      })) {
        return { submitted: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const currentTask = taskFromRow(taskRow);
      if (currentTask.state !== "REVIEW_PENDING" ||
          currentTask.version !== request.task_version ||
          currentTask.commitSha !== request.commit_sha) {
        return { submitted: false, reason: "REVIEW_REQUEST_STALE" };
      }

      const lease = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases " +
          "WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!lease) return { submitted: false, reason: "REVIEW_LEASE_NOT_FOUND" };
      if (verifiedReviewer.leaseGeneration !== lease.lease_generation) {
        return { submitted: false, reason: "REVIEW_LEASE_GENERATION_MISMATCH" };
      }
      const transitionNowMs = Math.max(effectiveNowMs, currentTask.updatedAt);
      if (lease.reviewer_id !== reviewerId || lease.lease_until <= transitionNowMs) {
        return { submitted: false, reason: "REVIEW_LEASE_NOT_ACTIVE" };
      }
      if (lease.lease_generation >= Number.MAX_SAFE_INTEGER) {
        return { submitted: false, reason: "REVIEW_LEASE_GENERATION_EXHAUSTED" };
      }

      const provisionalCompletionAuthorized =
        this.env?.COMPLETION_REVIEW_ALLOW_PROVISIONAL_COMPLETION === "true" &&
        this.env?.COMPLETION_REVIEW_PROVISIONAL_POLICY_VERSION === request.policy_version;
      const provisionalCompletionReceiptAuthorized =
        reviewReport.outcome === "PROVISIONALLY_SUPPORTED" && provisionalCompletionAuthorized;
      const provisionalCompletionPolicyVersion = provisionalCompletionReceiptAuthorized
        ? request.policy_version
        : "";
      let nextState = currentTask.state;
      let nextRequestStatus = "IN_PROGRESS";
      if (reviewReport.outcome === "SUPPORTED" ||
          (reviewReport.outcome === "PROVISIONALLY_SUPPORTED" && provisionalCompletionAuthorized)) {
        nextState = "COMPLETED";
        nextRequestStatus = "ACCEPTED";
      } else if (reviewReport.outcome === "DISPUTED") {
        nextState = "DISPUTED";
        nextRequestStatus = "DISPUTED";
      } else if (reviewReport.outcome === "REJECTED") {
        nextState = "BLOCKED";
        nextRequestStatus = "REJECTED";
      }

      const actor = {
        id: reviewerId,
        role: "reviewer",
        authenticated: true,
        identityVerified: true,
      };
      const transitionEvidence = {
        reviewRequestId,
        reviewOutcome: reviewReport.outcome,
        reviewReceiptId: receiptId,
        reviewReportDigest,
        evidenceDigest: request.evidence_digest,
        policyVersion: request.policy_version,
        commitSha: request.commit_sha,
      };
      if (nextState === "COMPLETED") {
        transitionEvidence.acceptance = reviewReport.acceptance;
        transitionEvidence.approval = {
          reviewerId,
          executorId: request.executor_id,
          independent: true,
          commitSha: request.commit_sha,
        };
      }
      let nextTask = currentTask;
      let nextTaskJson = taskRow.task_json;
      const taskChanged = nextState !== currentTask.state;
      if (taskChanged && currentTask.version >= Number.MAX_SAFE_INTEGER) {
        return { submitted: false, reason: "TASK_VERSION_EXHAUSTED" };
      }
      if (taskChanged) {
        try {
          nextTask = transitionTaskCore({
            task: currentTask,
            expectedVersion: currentTask.version,
            nextState,
            actor,
            evidence: transitionEvidence,
            now: transitionNowMs,
          });
          nextTaskJson = serializeBounded(nextTask, "task");
        } catch (error) {
          if (typeof error?.code === "string") {
            return { submitted: false, reason: error.code };
          }
          throw error;
        }
      }

      const outboxPayload = {
        receiptId,
        reviewRequestId,
        taskId: request.task_id,
        tenantId: request.tenant_id,
        projectId: request.project_id,
        taskVersion: request.task_version,
        taskVersionAfter: nextTask.version,
        reviewerId,
        leaseGeneration: lease.lease_generation,
        outcome: reviewReport.outcome,
        reviewReportDigest,
        taskStateAfter: nextTask.state,
        requestStatusAfter: nextRequestStatus,
        policyVersion: request.policy_version,
      };
      let normalizedOutboxInput;
      try {
        normalizedOutboxInput = validateOutboxInput({
          eventId: receiptId,
          tenantId: request.tenant_id,
          projectId: request.project_id,
          idempotencyKey: receiptId,
          taskId: request.task_id,
          eventType: "TASK_REVIEW_SUBMITTED",
          payload: outboxPayload,
          now: transitionNowMs,
        });
      } catch (error) {
        return {
          submitted: false,
          reason: typeof error?.code === "string" ? error.code : "INVALID_REVIEW_OUTBOX",
        };
      }

      const consumedNowMs = consumeReviewerAssertion(sql, verifiedReviewer, transitionNowMs);
      if (consumedNowMs === null) {
        return { submitted: false, reason: "AUTHENTICATED_REVIEWER_REQUIRED" };
      }
      normalizedOutboxInput.now = consumedNowMs;

      sql.exec(
        "INSERT INTO orchestrator_completion_review_receipts (" +
          "receipt_id, review_request_id, task_id, tenant_id, project_id, task_version, " +
          "task_version_after, reviewer_id, lease_generation, review_outcome, " +
          "review_report_digest, review_report_json, commit_sha, evidence_digest, policy_version, " +
          "provisional_completion_authorized, provisional_completion_policy_version, " +
          "reviewer_key_id, reviewer_jti, assertion_digest, reviewer_role, reviewer_operation, " +
          "reviewer_issued_at, reviewer_expires_at, reviewer_consumed_at, " +
          "task_state_before, task_state_after, request_status_after, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        receiptId,
        reviewRequestId,
        request.task_id,
        request.tenant_id,
        request.project_id,
        request.task_version,
        nextTask.version,
        reviewerId,
        lease.lease_generation,
        reviewReport.outcome,
        reviewReportDigest,
        reviewReportJson,
        request.commit_sha,
        request.evidence_digest,
        request.policy_version,
        provisionalCompletionReceiptAuthorized ? 1 : 0,
        provisionalCompletionPolicyVersion,
        verifiedReviewer.kid,
        verifiedReviewer.jti,
        assertionDigest,
        "reviewer",
        "submitCompletionReview",
        verifiedReviewer.iat,
        verifiedReviewer.exp,
        Math.floor(consumedNowMs / 1000),
        currentTask.state,
        nextTask.state,
        nextRequestStatus,
        consumedNowMs,
      );

      if (taskChanged) {
        sql.exec(
          "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? " +
            "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = ?",
          nextTask.state, nextTask.version, nextTaskJson, nextTask.updatedAt,
          request.task_id, request.tenant_id, request.project_id,
          currentTask.version, currentTask.state,
        );
      }
      sql.exec(
        "UPDATE orchestrator_completion_review_requests SET status = ?, updated_at = ? " +
          "WHERE review_request_id = ? AND status = 'IN_PROGRESS'",
        nextRequestStatus, consumedNowMs, reviewRequestId,
      );
      sql.exec(
        "UPDATE orchestrator_completion_review_leases SET reviewer_id = NULL, " +
          "lease_generation = lease_generation + 1, lease_until = 0, updated_at = ? " +
          "WHERE review_request_id = ? AND reviewer_id = ? AND lease_generation = ? AND lease_until > ?",
        consumedNowMs, reviewRequestId, reviewerId, lease.lease_generation, consumedNowMs,
      );

      const outboxResult = enqueueOutboxInTransaction(sql, normalizedOutboxInput);
      if (!outboxResult.enqueued || outboxResult.conflict) {
        throw fail("Review submission Outbox event was not uniquely enqueued; transaction rolled back.", "OUTBOX_CONFLICT");
      }

      const persistedTask = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        request.task_id, request.tenant_id, request.project_id,
      ).toArray()[0];
      const persistedRequest = sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      const persistedLease = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases " +
          "WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      const persistedReceipt = sql.exec(
        "SELECT * FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        receiptId,
      ).toArray()[0];
      const persistedOutbox = sql.exec(
        "SELECT event_type, status, payload_json FROM orchestrator_outbox_events " +
          "WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        receiptId, request.tenant_id, request.project_id,
      ).toArray()[0];
      const consumedJti = sql.exec(
        "SELECT subject, operation FROM orchestrator_consumed_assertions WHERE jti = ?",
        verifiedReviewer.jti,
      ).toArray()[0];
      if (!persistedTask || persistedTask.state !== nextTask.state ||
          persistedTask.version !== nextTask.version ||
          persistedTask.task_json !== nextTaskJson ||
          persistedRequest?.status !== nextRequestStatus ||
          !persistedLease || persistedLease.reviewer_id !== null ||
          persistedLease.lease_generation !== lease.lease_generation + 1 ||
          persistedLease.lease_until !== 0 ||
          !persistedReceipt || persistedReceipt.receipt_id !== receiptId ||
          persistedReceipt.review_request_id !== reviewRequestId ||
          persistedReceipt.task_id !== request.task_id ||
          persistedReceipt.tenant_id !== request.tenant_id ||
          persistedReceipt.project_id !== request.project_id ||
          persistedReceipt.task_version !== request.task_version ||
          persistedReceipt.task_version_after !== nextTask.version ||
          persistedReceipt.review_outcome !== reviewReport.outcome ||
          persistedReceipt.review_report_digest !== reviewReportDigest ||
          persistedReceipt.review_report_json !== reviewReportJson ||
          persistedReceipt.commit_sha !== request.commit_sha ||
          persistedReceipt.evidence_digest !== request.evidence_digest ||
          persistedReceipt.policy_version !== request.policy_version ||
          Number(persistedReceipt.provisional_completion_authorized) !==
            (provisionalCompletionReceiptAuthorized ? 1 : 0) ||
          persistedReceipt.provisional_completion_policy_version !== provisionalCompletionPolicyVersion ||
          persistedReceipt.reviewer_id !== reviewerId ||
          persistedReceipt.reviewer_key_id !== verifiedReviewer.kid ||
          persistedReceipt.lease_generation !== lease.lease_generation ||
          persistedReceipt.reviewer_jti !== verifiedReviewer.jti ||
          persistedReceipt.assertion_digest !== assertionDigest ||
          persistedReceipt.task_state_before !== currentTask.state ||
          persistedReceipt.task_state_after !== nextTask.state ||
          persistedReceipt.request_status_after !== nextRequestStatus ||
          persistedReceipt.created_at !== consumedNowMs ||
          !persistedOutbox || persistedOutbox.event_type !== "TASK_REVIEW_SUBMITTED" ||
          persistedOutbox.status !== "PENDING" ||
          persistedOutbox.payload_json !== canonicalJson(outboxPayload) ||
          consumedJti?.subject !== reviewerId ||
          consumedJti?.operation !== "submitCompletionReview") {
        throw fail("Completion review receipt, Task, Outbox, or Lease read-back verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }

      if (taskChanged) syncClaimCandidateInTransaction(sql, request.task_id);
      return {
        submitted: true,
        replay: false,
        outcome: reviewReport.outcome,
        task: taskFromRow(persistedTask),
        reviewReceipt: completionReviewReceiptFromRow(persistedReceipt),
        outbox: outboxResult,
      };
    });
  }

  async beginCompletionReview({
    taskId, tenantId, projectId, expectedVersion, workerId, workerAssertion,
    leaseGeneration, reviewRequestId, evidenceDigest, policyVersion, now,
  } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { started: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    identifier(reviewRequestId, "reviewRequestId");
    hash(evidenceDigest, "evidenceDigest");
    const configuredPolicyVersion = this.env?.COMPLETION_REVIEW_POLICY_VERSION;
    if (typeof configuredPolicyVersion !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(configuredPolicyVersion)) {
      return { started: false, reason: "REVIEW_POLICY_NOT_CONFIGURED" };
    }
    if (policyVersion !== configuredPolicyVersion) {
      return { started: false, reason: "REVIEW_POLICY_VERSION_MISMATCH" };
    }
    identifier(policyVersion, "policyVersion");
    timestamp(now);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
        expectedVersion >= Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1 ||
        leaseGeneration >= Number.MAX_SAFE_INTEGER) {
      throw fail("expectedVersion and leaseGeneration must be positive safe integers below the maximum.");
    }

    const nonceBytes = new Uint8Array(32);
    crypto.getRandomValues(nonceBytes);
    let nonceBinary = "";
    for (const byte of nonceBytes) nonceBinary += String.fromCharCode(byte);
    const candidateChallengeNonce = btoa(nonceBinary)
      .replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "beginCompletionReview",
        tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { started: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) {
        return { started: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { started: false, reason: "NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { started: false, reason: "TASK_ADMISSION_REQUIRED" };
      }

      const current = taskFromRow(row);
      const assignedExecutorId = current.executorId ?? current.assignedAgentId;
      if (assignedExecutorId !== workerId) {
        return { started: false, reason: "ASSIGNEE_MISMATCH", task: current };
      }
      if (typeof current.commitSha !== "string" || !/^[a-f0-9]{40}$/.test(current.commitSha)) {
        return { started: false, reason: "TASK_COMMIT_SHA_REQUIRED", task: current };
      }

      const nextTaskVersion = expectedVersion + 1;
      const existingRequest = sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      const existingReviewLease = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      const challengeNonce = existingRequest?.challenge_nonce || candidateChallengeNonce;
      const reviewPayload = {
        reviewRequestId,
        tenantId,
        projectId,
        taskId,
        taskVersion: nextTaskVersion,
        executorId: workerId,
        commitSha: current.commitSha,
        evidenceDigest,
        policyVersion,
        challengeNonce,
      };

      if (existingRequest) {
        const existingOutbox = sql.exec(
          "SELECT * FROM orchestrator_outbox_events WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
          reviewRequestId, tenantId, projectId,
        ).toArray()[0];
        const exactReplay =
          existingRequest.tenant_id === tenantId &&
          existingRequest.project_id === projectId &&
          existingRequest.task_id === taskId &&
          existingRequest.task_version === nextTaskVersion &&
          existingRequest.executor_id === workerId &&
          existingRequest.commit_sha === current.commitSha &&
          existingRequest.evidence_digest === evidenceDigest &&
          existingRequest.policy_version === policyVersion &&
          existingRequest.challenge_nonce === challengeNonce &&
          existingReviewLease?.reviewer_id === null &&
          existingReviewLease.lease_generation === 0 &&
          existingReviewLease.lease_until === 0 &&
          current.version >= nextTaskVersion &&
          existingOutbox?.event_type === "TASK_REVIEW_REQUESTED" &&
          existingOutbox.payload_json === canonicalJson(reviewPayload);
        if (!exactReplay) {
          return { started: false, reason: "REVIEW_REQUEST_CONFLICT", task: current };
        }
        const consumedReplayNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
        if (consumedReplayNowMs === null) {
          return { started: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        }
        return {
          started: true,
          replay: true,
          task: current,
          reviewRequest: {
            reviewRequestId,
            taskId,
            tenantId,
            projectId,
            taskVersion: existingRequest.task_version,
            executorId: workerId,
            commitSha: current.commitSha,
            evidenceDigest,
            policyVersion,
            challengeNonce,
            status: existingRequest.status,
            createdAt: existingRequest.created_at,
          },
          outbox: { enqueued: false, replay: true, event: outboxFromRow(existingOutbox) },
        };
      }

      const existingTaskVersionRequest = sql.exec(
        "SELECT review_request_id FROM orchestrator_completion_review_requests " +
          "WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND task_version = ?",
        tenantId, projectId, taskId, nextTaskVersion,
      ).toArray()[0];
      if (existingTaskVersionRequest) {
        return { started: false, reason: "REVIEW_REQUEST_CONFLICT", task: current };
      }
      if (row.version !== expectedVersion || row.state !== "VERIFYING") {
        return { started: false, reason: "VERSION_OR_STATE_CONFLICT", task: current };
      }

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId ||
          lease.lease_generation !== leaseGeneration || lease.lease_until <= effectiveNowMs) {
        return { started: false, reason: "LEASE_FENCE_MISMATCH" };
      }

      let normalizedOutboxInput;
      try {
        normalizedOutboxInput = validateOutboxInput({
          eventId: reviewRequestId,
          tenantId,
          projectId,
          idempotencyKey: reviewRequestId,
          taskId,
          eventType: "TASK_REVIEW_REQUESTED",
          payload: reviewPayload,
          now: effectiveNowMs,
        });
      } catch (error) {
        return { started: false, reason: typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_EVENT" };
      }

      const actor = {
        id: workerId,
        role: "agent",
        authenticated: true,
        identityVerified: true,
      };
      let next;
      let nextTaskJson;
      try {
        // Preflight deterministic Task transition and serialization rules
        // before consuming the one-time assertion. A rejected preflight must
        // not burn a valid assertion while leaving Task/Lease untouched.
        next = transitionTaskCore({
          task: current,
          expectedVersion,
          nextState: "REVIEW_PENDING",
          actor,
          evidence: { reviewRequestId, evidenceDigest, policyVersion, commitSha: current.commitSha },
          now: effectiveNowMs,
        });
        nextTaskJson = serializeBounded(next, "task");
      } catch (error) {
        if (typeof error?.code !== "string") throw error;
        return { started: false, reason: error.code };
      }

      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
      if (consumedNowMs === null) {
        return { started: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      normalizedOutboxInput.now = consumedNowMs;

      sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? " +
          "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = 'VERIFYING'",
        next.state, next.version, nextTaskJson, next.updatedAt,
        taskId, tenantId, projectId, expectedVersion,
      );
      const persistedTask = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persistedTask || persistedTask.version !== next.version ||
          persistedTask.state !== "REVIEW_PENDING" ||
          persistedTask.task_json !== canonicalJson(next)) {
        throw fail("Review handoff Task persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }

      sql.exec(
        "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_generation = lease_generation + 1, " +
          "lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? " +
          "AND worker_id = ? AND lease_generation = ? AND lease_until > ?",
        consumedNowMs, taskId, tenantId, projectId, workerId, leaseGeneration, consumedNowMs,
      );
      const fencedLease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases " +
          "WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!fencedLease || fencedLease.worker_id !== null ||
          fencedLease.lease_generation !== leaseGeneration + 1 || fencedLease.lease_until !== 0) {
        throw fail("Review handoff failed to fence the execution Lease; transaction rolled back.", "LEASE_HANDOFF_FAILED");
      }

      sql.exec(
        "INSERT INTO orchestrator_completion_review_requests " +
          "(review_request_id, task_id, tenant_id, project_id, task_version, executor_id, commit_sha, evidence_digest, policy_version, status, created_at, updated_at, challenge_nonce) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)",
        reviewRequestId, taskId, tenantId, projectId, next.version, workerId,
        current.commitSha, evidenceDigest, policyVersion, consumedNowMs, consumedNowMs, challengeNonce,
      );
      sql.exec(
        "INSERT INTO orchestrator_completion_review_leases " +
          "(review_request_id, reviewer_id, lease_generation, lease_until, updated_at) " +
          "VALUES (?, NULL, 0, 0, ?)",
        reviewRequestId, consumedNowMs,
      );
      const outboxResult = enqueueOutboxInTransaction(sql, normalizedOutboxInput);
      if (!outboxResult.enqueued || outboxResult.conflict) {
        throw fail("Review request Outbox event was not uniquely enqueued; transaction rolled back.", "OUTBOX_CONFLICT");
      }

      const persistedRequest = sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests " +
          "WHERE review_request_id = ? AND tenant_id = ? AND project_id = ?",
        reviewRequestId, tenantId, projectId,
      ).toArray()[0];
      const persistedOutbox = sql.exec(
        "SELECT event_type, status, payload_json FROM orchestrator_outbox_events " +
          "WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        reviewRequestId, tenantId, projectId,
      ).toArray()[0];
      const persistedReviewLease = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).toArray()[0];
      if (!persistedRequest || persistedRequest.task_id !== taskId ||
          persistedRequest.task_version !== next.version ||
          persistedRequest.executor_id !== workerId ||
          persistedRequest.commit_sha !== current.commitSha ||
          persistedRequest.evidence_digest !== evidenceDigest ||
          persistedRequest.policy_version !== policyVersion ||
          persistedRequest.challenge_nonce !== challengeNonce ||
          persistedRequest.status !== "PENDING" ||
          !persistedReviewLease || persistedReviewLease.reviewer_id !== null ||
          persistedReviewLease.lease_generation !== 0 || persistedReviewLease.lease_until !== 0 ||
          !persistedOutbox || persistedOutbox.event_type !== "TASK_REVIEW_REQUESTED" ||
          persistedOutbox.status !== "PENDING" ||
          persistedOutbox.payload_json !== canonicalJson(reviewPayload)) {
        throw fail("Review request or Outbox read-back verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }

      syncClaimCandidateInTransaction(sql, taskId);
      return {
        started: true,
        replay: false,
        task: next,
        reviewRequest: {
          reviewRequestId,
          taskId,
          tenantId,
          projectId,
          taskVersion: next.version,
          executorId: workerId,
          commitSha: current.commitSha,
          evidenceDigest,
          policyVersion,
          challengeNonce,
          status: "PENDING",
          createdAt: consumedNowMs,
        },
        outbox: outboxResult,
      };
    });
  }

  async transitionTask(input) {
    if (!input || typeof input !== "object") throw fail("transition input must be an object.");
    let {
      taskId, tenantId, projectId, expectedVersion, expectedState, nextState, actor, evidence, now,
      workerId, workerAssertion, leaseGeneration, outboxEvent,
    } = input;
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { updated: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "transitionTask", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    let normalizedOutboxInput = null;
    let outboxRejectionReason = null;
    if (outboxEvent !== undefined) {
      try {
        normalizedOutboxInput = validateOutboxInput({ ...outboxEvent, taskId, tenantId, projectId, now });
      } catch (error) {
        outboxRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_EVENT";
      }
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      if (normalizedOutboxInput) normalizedOutboxInput.now = now;
      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { updated: false, reason: "NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { updated: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      if (row.version !== expectedVersion || row.state !== expectedState) {
        return { updated: false, reason: "VERSION_OR_STATE_CONFLICT", task: taskFromRow(row) };
      }
      // Every transition is lease-fenced. Never let a caller bypass fencing by
      // changing the self-declared actor role from "agent" to "owner"/"system".
      if (actor?.role !== "agent" || typeof workerId !== "string" ||
          workerId !== actor?.id ||
          !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
        return { updated: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId || lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { updated: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const current = taskFromRow(row);
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { updated: false, reason: "ASSIGNEE_MISMATCH", task: current };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      // REVIEW_PENDING is a privileged execution-to-review handoff, not an
      // ordinary executor transition. Until the dedicated Ledger-owned
      // beginCompletionReview transaction exists, fail closed after consuming
      // this one-time worker assertion so it cannot be replayed for another
      // transition. The Task and execution Lease remain unchanged.
      if (nextState === "REVIEW_PENDING") {
        return { updated: false, reason: "REVIEW_HANDOFF_REQUIRED" };
      }
      if (outboxRejectionReason) {
        return { updated: false, reason: outboxRejectionReason };
      }
      let next;
      let nextTaskJson;
      try {
        next = transitionTaskCore({
          task: current, expectedVersion, nextState, actor, evidence, now,
        });
        nextTaskJson = serializeBounded(next, "task");
      } catch (error) {
        // The verified assertion has already been consumed in this transaction.
        // Convert known domain/payload validation failures into a return value so
        // the JTI consumption commits while task and outbox state remain unchanged.
        if (typeof error?.code !== "string") throw error;
        return { updated: false, reason: error.code };
      }
      sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = ?",
        next.state, next.version, nextTaskJson, next.updatedAt, taskId, tenantId, projectId, expectedVersion, expectedState,
      );
      const persisted = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persisted || persisted.version !== next.version || persisted.state !== next.state ||
          persisted.task_json !== canonicalJson(next)) {
        throw fail("Task transition persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      let outboxResult = null;
      if (normalizedOutboxInput !== null) {
        outboxResult = enqueueOutboxInTransaction(sql, normalizedOutboxInput);
        if (outboxResult.conflict) throw fail("Outbox idempotency conflict; task transition rolled back.", "OUTBOX_CONFLICT");
      }
      if (isTerminalTaskState(next.state)) {
        sql.exec(
          "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND worker_id = ? AND lease_generation = ?",
          now, taskId, tenantId, projectId, workerId, leaseGeneration,
        );
        const releasedLease = sql.exec(
          "SELECT worker_id, lease_until, lease_generation FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, tenantId, projectId,
        ).toArray()[0];
        if (!releasedLease || releasedLease.worker_id !== null || releasedLease.lease_until !== 0 ||
            releasedLease.lease_generation !== leaseGeneration) {
          throw fail("Terminal Task transition failed to invalidate its execution Lease; transaction rolled back.", "LEASE_TERMINALIZATION_FAILED");
        }
        syncClaimCandidateInTransaction(sql, taskId);
      }
      return { updated: true, task: next, outbox: outboxResult };
    });
  }

  async recordMessage({ messageId, taskId, tenantId, projectId, inputHash, envelope, workerId, workerAssertion, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { accepted: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(messageId, "messageId");
    identifier(taskId, "taskId");
    hash(inputHash, "inputHash");
    timestamp(now);
    if (typeof workerId !== "string" || workerId.length === 0) {
      return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
    }
    identifier(workerId, "workerId");
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "recordMessage", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
    }
    // Authenticate the sender before inspecting the untrusted message envelope.
    // Time-dependent envelope validation uses the issuer's effective high-water time.
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const task = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!task) return { accepted: false, reason: "TASK_NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { accepted: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
      }
      now = consumedNowMs;
      let payloadRejectionReason = null;
      let envelopeJson;
      try {
        serializeBounded(envelope, "message envelope");
      } catch (error) {
        payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
      }
      if (!payloadRejectionReason) {
        const authenticatedSender = { id: verifiedAssertion.subject, authenticated: true, identityVerified: true };
        if (!envelope || typeof envelope !== "object" || envelope.senderId !== authenticatedSender.id) {
          payloadRejectionReason = "SENDER_IDENTITY_MISMATCH";
        } else if (envelope.messageId !== messageId || envelope.taskId !== taskId) {
          payloadRejectionReason = "MESSAGE_ENVELOPE_MISMATCH";
        } else {
          let validatedEnvelope;
          try {
            validatedEnvelope = validateMessageEnvelope(envelope, { now, authenticatedSender });
          } catch (error) {
            payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
          }
          if (!payloadRejectionReason && validatedEnvelope.inputHash !== inputHash) {
            payloadRejectionReason = "MESSAGE_ENVELOPE_MISMATCH";
          }
          if (!payloadRejectionReason) {
            try {
              envelopeJson = serializeBounded(validatedEnvelope, "validated message envelope");
            } catch (error) {
              payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
            }
          }
        }
      }
      if (payloadRejectionReason) {
        return { accepted: false, reason: payloadRejectionReason };
      }
      const existing = sql.exec(
        "SELECT * FROM orchestrator_processed_messages WHERE message_id = ? AND tenant_id = ? AND project_id = ?",
        messageId, tenantId, projectId,
      ).toArray()[0];
      if (existing) {
        if (existing.task_id === taskId && existing.input_hash === inputHash &&
            existing.envelope_json === envelopeJson) {
          return { accepted: false, replay: true, messageId };
        }
        return { accepted: false, conflict: true, reason: "MESSAGE_ID_CONFLICT" };
      }
      // message_id remains globally unique for backward compatibility. Detect
      // a foreign-scope collision before INSERT so callers receive an opaque
      // conflict instead of a SQLite constraint exception or row disclosure.
      const globalMessageId = sql.exec(
        "SELECT message_id FROM orchestrator_processed_messages WHERE message_id = ?",
        messageId,
      ).toArray()[0];
      if (globalMessageId) {
        return { accepted: false, conflict: true, reason: "MESSAGE_ID_CONFLICT" };
      }
      sql.exec(
        "INSERT INTO orchestrator_processed_messages (message_id, task_id, input_hash, envelope_json, received_at, status, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'ACCEPTED', ?, ?)",
        messageId, taskId, inputHash, envelopeJson, now, tenantId, projectId,
      );
      return { accepted: true, messageId, taskId };
    });
  }

  async claimTask({ workerId, workerAssertion, leaseMs, now, taskId, tenantId, projectId, reconciliationEvidence, claimOperationId } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { claimed: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(workerId, "workerId");
    identifier(claimOperationId, "claimOperationId");
    validLeaseMs(leaseMs);
    timestamp(now);
    const trustedNowMs = Date.now();
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "claimTask", tenantId, projectId, taskId: taskId ?? null, claimOperationId, nowMs: trustedNowMs,
      });
    } catch {
      return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    if (taskId !== undefined) identifier(taskId, "taskId");

    const verifiedReconciliationEvidence = reconciliationEvidence
      ? await verifyReconciliationEvidence(
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_KEYS,
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_ISSUERS,
        reconciliationEvidence,
        { taskId: taskId ?? reconciliationEvidence?.taskId, tenantId, projectId, nowMs: trustedNowMs },
      )
      : null;
    const hasReconciliationEvidence = Boolean(verifiedReconciliationEvidence);
    const reconciliationEvidenceHash = hasReconciliationEvidence
      ? await sha256Canonical(reconciliationEvidence)
      : null;
    const sql = this.ctx.storage.sql;

    // Phase A: read a stable Task/Receipt/Lease snapshot. This transaction ends
    // before TenantDirectory is called; Durable Objects never share a transaction.
    const preflight = this.ctx.storage.transactionSync(() => {
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + workerId,
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const confirmedNowMs = advanceLedgerClock(
        sql, commitTimeCandidateMs, "worker:" + workerId,
      );
      if (confirmedNowMs === null) {
        return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (hasReconciliationEvidence &&
          !isReconciliationEvidenceTimeValidAt(verifiedReconciliationEvidence, confirmedNowMs)) {
        return { ok: false, reason: "RECONCILIATION_REQUIRED" };
      }
      pruneConsumedReconciliationEvidenceInTransaction(sql, tenantId, projectId, confirmedNowMs);

      // A committed claim is replayable only by the same caller-generated,
      // assertion-bound logical operation ID. A new operation targeting the
      // same Task must not inherit another operation's successful response.
      const operationReceipt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_receipts " +
        "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
        tenantId, projectId, claimOperationId,
      ).toArray()[0];
      if (operationReceipt) {
        if ((taskId && operationReceipt.task_id !== taskId) ||
            operationReceipt.executor_id !== workerId ||
            operationReceipt.claim_operation_id !== claimOperationId) {
          return { ok: false, reason: "CLAIM_OPERATION_CONFLICT" };
        }
        const operationTaskRow = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          operationReceipt.task_id, tenantId, projectId,
        ).toArray()[0];
        const operationLease = sql.exec(
          "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          operationReceipt.task_id, tenantId, projectId,
        ).toArray()[0];
        const operationTask = operationTaskRow ? taskFromRow(operationTaskRow) : null;
        const operationExecutor = operationTask?.executorId ?? operationTask?.assignedAgentId;
        if (!operationTaskRow || !operationLease ||
            operationExecutor !== workerId ||
            operationReceipt.lease_generation !== operationLease.lease_generation ||
            operationReceipt.start_reservation_id !== operationLease.start_reservation_id ||
            operationReceipt.permit_jti !== operationLease.execution_permit_jti ||
            operationLease.worker_id !== workerId ||
            operationLease.lease_until <= confirmedNowMs) {
          return { ok: false, reason: "CLAIM_OPERATION_NOT_ACTIVE" };
        }
        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
        if (consumedNowMs === null) return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        return {
          ok: true,
          replay: true,
          result: {
            claimed: true,
            replay: true,
            task: operationTask,
            workerId,
            leaseGeneration: operationLease.lease_generation,
            leaseUntil: operationLease.lease_until,
            reconciliationRequired: false,
            startReservationId: operationReceipt.start_reservation_id,
            executionPermitJti: operationReceipt.permit_jti,
            claimOperationId,
          },
        };
      }

      const fencedOperation = sql.exec(
        "SELECT start_reservation_id FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
        tenantId, projectId, claimOperationId,
      ).toArray()[0];
      if (fencedOperation) return { ok: false, reason: "EXECUTION_START_STALE" };

      let row;
      if (taskId) {
        row = sql.exec(
          "SELECT task.* FROM orchestrator_tasks AS task " +
            "INNER JOIN orchestrator_task_admission_receipts AS admission " +
            "ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
            "WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
            "ORDER BY task.created_at, task.task_id LIMIT 1",
          taskId, tenantId, projectId,
        ).toArray()[0];
      } else {
        // Candidate discovery may update the bounded index, but it never crosses
        // the Durable Object boundary or consumes an assertion.
        reconcileClaimCandidatesInBoundedBatch(sql, workerId, tenantId, projectId, confirmedNowMs);
        const candidateRow = sql.exec(
          "SELECT task.* FROM orchestrator_claim_candidates AS candidate " +
            "INNER JOIN orchestrator_tasks AS task ON task.task_id = candidate.task_id " +
            "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
            "WHERE candidate.executor_id = ? AND candidate.tenant_id = ? AND candidate.project_id = ? " +
            "AND task.tenant_id = ? AND task.project_id = ? ORDER BY candidate.created_at, candidate.task_id LIMIT 1",
          workerId, tenantId, projectId, tenantId, projectId,
        ).toArray()[0];
        let evidenceRow;
        if (hasReconciliationEvidence) {
          evidenceRow = sql.exec(
            "SELECT task.* FROM orchestrator_tasks AS task " +
              "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
              "INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id " +
              "WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? " +
              "AND lease.tenant_id = ? AND lease.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
              "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
              "AND lease.worker_id = ? AND lease.lease_until <= ? AND lease.lease_generation = ? LIMIT 1",
            verifiedReconciliationEvidence.taskId, tenantId, projectId, tenantId, projectId, workerId,
            verifiedReconciliationEvidence.previousOwnerId, confirmedNowMs, verifiedReconciliationEvidence.priorGeneration,
          ).toArray()[0];
        }
        row = candidateRow;
        if (evidenceRow && (!row ||
            evidenceRow.created_at < row.created_at ||
            (evidenceRow.created_at === row.created_at && evidenceRow.task_id < row.task_id))) {
          row = evidenceRow;
        }
      }

      if (!row) {
        const unadmitted = taskId
          ? sql.exec(
            "SELECT 1 FROM orchestrator_tasks AS task WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? " +
              "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') AND NOT EXISTS (" +
              "SELECT 1 FROM orchestrator_task_admission_receipts AS admission WHERE admission.task_id = task.task_id " +
              "AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id) LIMIT 1",
            taskId, tenantId, projectId,
          ).toArray()[0]
          : sql.exec(
            "SELECT 1 FROM orchestrator_tasks AS task WHERE task.tenant_id = ? AND task.project_id = ? " +
              "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
              "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
              "AND NOT EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts AS admission " +
              "WHERE admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id " +
              "AND admission.project_id = task.project_id) LIMIT 1",
            tenantId, projectId, workerId,
          ).toArray()[0];
        if (unadmitted) return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };

        let assigneeMismatch = false;
        let blockedByReconciliation = false;
        if (!taskId) {
          const hasAssignedTask = Boolean(sql.exec(
            "SELECT 1 FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND state IN ('SCHEDULED','RUNNING','VERIFYING') AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? LIMIT 1",
            tenantId, projectId, workerId,
          ).toArray()[0]);
          if (!hasAssignedTask) {
            assigneeMismatch = Boolean(sql.exec(
              "SELECT 1 FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND state IN ('SCHEDULED','RUNNING','VERIFYING') LIMIT 1",
              tenantId, projectId,
            ).toArray()[0]);
          }
          blockedByReconciliation = isReconciliationBlocked(sql, {
            tenantId,
            projectId,
            workerId,
            now: confirmedNowMs,
            evidence: hasReconciliationEvidence ? {
              taskId: verifiedReconciliationEvidence.taskId,
              priorGeneration: verifiedReconciliationEvidence.priorGeneration,
              previousOwnerId: verifiedReconciliationEvidence.previousOwnerId,
            } : null,
          });
        }
        return {
          ok: false,
          reason: blockedByReconciliation ? "RECONCILIATION_REQUIRED"
            : assigneeMismatch ? "ASSIGNEE_MISMATCH"
            : "NO_TASK_AVAILABLE",
        };
      }

      const taskProjection = taskFromRow(row);
      const assignedAgentId = taskProjection.executorId ?? taskProjection.assignedAgentId;
      if (typeof assignedAgentId !== "string" || assignedAgentId !== workerId) {
        return { ok: false, reason: "ASSIGNEE_MISMATCH" };
      }

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        row.task_id, tenantId, projectId,
      ).toArray()[0] ?? null;

      // A retry after a lost Ledger acknowledgement returns the already-committed
      // receipt only when the exact Lease generation still belongs to this Worker.
      if (taskId && lease && lease.worker_id === workerId && lease.lease_until > confirmedNowMs &&
          lease.start_reservation_id && lease.execution_permit_jti) {
        const existingReceipt = sql.exec(
          "SELECT * FROM orchestrator_execution_start_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          row.task_id, tenantId, projectId, lease.lease_generation,
        ).toArray()[0];
        if (existingReceipt &&
            existingReceipt.start_reservation_id === lease.start_reservation_id &&
            existingReceipt.permit_jti === lease.execution_permit_jti &&
            existingReceipt.claim_operation_id === claimOperationId) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
          if (consumedNowMs === null) return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
          return {
            ok: true,
            replay: true,
            result: {
              claimed: true,
              replay: true,
              task: taskProjection,
              workerId,
              leaseGeneration: lease.lease_generation,
              leaseUntil: lease.lease_until,
              reconciliationRequired: false,
              startReservationId: existingReceipt.start_reservation_id,
              executionPermitJti: existingReceipt.permit_jti,
              claimOperationId,
            },
          };
        }
      }

      const highestFencedGeneration = Number(sql.exec(
        "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
          "FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, row.task_id,
      ).one().lease_generation ?? 0);
      let generation = Math.max(lease?.lease_generation ?? 0, highestFencedGeneration) + 1;
      let reconciliationRequired = false;
      if (lease) {
        if (lease.worker_id !== null && lease.lease_until > confirmedNowMs) {
          return { ok: false, reason: "NO_TASK_AVAILABLE" };
        }
        if (lease.worker_id !== null && lease.lease_until <= confirmedNowMs) {
          if (!hasReconciliationEvidence ||
              verifiedReconciliationEvidence.taskId !== row.task_id ||
              verifiedReconciliationEvidence.previousOwnerId !== lease.worker_id ||
              verifiedReconciliationEvidence.priorGeneration !== lease.lease_generation) {
            return { ok: false, reason: "RECONCILIATION_REQUIRED" };
          }
          reconciliationRequired = true;
        }
      }
      if (!Number.isSafeInteger(generation) || generation < 1) {
        return { ok: false, reason: "LEASE_GENERATION_INVALID" };
      }
      if (reconciliationRequired && sql.exec(
        "SELECT 1 FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        verifiedReconciliationEvidence.evidenceId,
      ).toArray()[0]) {
        return { ok: false, reason: "RECONCILIATION_REQUIRED" };
      }

      const receiptRow = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        row.task_id, tenantId, projectId,
      ).toArray()[0];
      if (!receiptRow) return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };
      const admissionReceipt = taskAdmissionReceiptFromRow(receiptRow);
      if (admissionReceipt.action.length < 1 ||
          !SHA256.test(admissionReceipt.resourceDigest) ||
          !SHA256.test(admissionReceipt.taskDigest) ||
          !IDENTIFIER.test(admissionReceipt.principalId) ||
          !IDENTIFIER.test(admissionReceipt.admissionId) ||
          !IDENTIFIER.test(admissionReceipt.jti) ||
          !IDENTIFIER.test(admissionReceipt.membershipId) ||
          !Number.isSafeInteger(admissionReceipt.membershipVersion) || admissionReceipt.membershipVersion < 1 ||
          !Number.isSafeInteger(admissionReceipt.policyScopeEpoch) || admissionReceipt.policyScopeEpoch < 0 ||
          !Number.isSafeInteger(admissionReceipt.policyRuleVersion) || admissionReceipt.policyRuleVersion < 1 ||
          !IDENTIFIER.test(admissionReceipt.policyDecisionId) ||
          !(admissionReceipt.policyRuleResourceDigest === "*" || SHA256.test(admissionReceipt.policyRuleResourceDigest))) {
        return { ok: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
      }

      return {
        ok: true,
        replay: false,
        taskId: row.task_id,
        taskJson: row.task_json,
        taskVersion: row.version,
        taskState: taskProjection.state,
        taskStateColumn: row.state,
        taskUpdatedAt: row.updated_at,
        taskProjection,
        admissionReceipt,
        admissionReceiptJson: canonicalJson(admissionReceipt),
        lease: lease ? {
          workerId: lease.worker_id,
          leaseGeneration: lease.lease_generation,
          leaseUntil: lease.lease_until,
          updatedAt: lease.updated_at,
          startReservationId: lease.start_reservation_id ?? null,
          executionPermitJti: lease.execution_permit_jti ?? null,
        } : null,
        leaseGeneration: generation,
        reconciliationRequired,
        preflightNowMs: confirmedNowMs,
      };
    });
    if (!preflight.ok) return { claimed: false, reason: preflight.reason };
    if (preflight.replay) return preflight.result;

    // Snapshot fingerprints are persisted with a Ledger-side intent before
    // the external Directory call. They allow a post-eviction retry to fence
    // an abandoned generation without trusting volatile instance memory.
    const taskDigest = await sha256Canonical(preflight.taskJson);
    const admissionReceiptDigest = await sha256Canonical(preflight.admissionReceipt);
    const leaseDigest = await sha256Canonical(preflight.lease ?? null);
    let reservationIdentity;
    let startReservationId;
    let request;
    let requestDigest;
    let attemptPrepared = false;

    for (let preparation = 0; preparation < 4; preparation += 1) {
      // Stable across retries, but scoped to every immutable claim input.
      reservationIdentity = {
        tenantId,
        projectId,
        principalId: preflight.admissionReceipt.principalId,
        taskId: preflight.taskId,
        taskDigest: preflight.admissionReceipt.taskDigest,
        admissionId: preflight.admissionReceipt.admissionId,
        admissionReceiptJti: preflight.admissionReceipt.jti,
        membershipId: preflight.admissionReceipt.membershipId,
        membershipVersion: preflight.admissionReceipt.membershipVersion,
        policyScopeEpoch: preflight.admissionReceipt.policyScopeEpoch,
        policyRuleVersion: preflight.admissionReceipt.policyRuleVersion,
        policyDecisionId: preflight.admissionReceipt.policyDecisionId,
        policyRuleResourceDigest: preflight.admissionReceipt.policyRuleResourceDigest,
        action: preflight.admissionReceipt.action,
        resourceDigest: preflight.admissionReceipt.resourceDigest,
        taskVersion: preflight.taskVersion,
        taskState: preflight.taskState,
        executorId: workerId,
        leaseGeneration: preflight.leaseGeneration,
        claimOperationId,
      };
      startReservationId = "start-" + await sha256Canonical(reservationIdentity);
      request = { ...reservationIdentity, startReservationId };
      requestDigest = await sha256Canonical(request);

      const preparationResult = this.ctx.storage.transactionSync(() => {
        const currentTaskRow = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0];
        const currentReceiptRow = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0];
        const currentLease = sql.exec(
          "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0] ?? null;
        const sameTaskSnapshot = currentTaskRow &&
          currentTaskRow.version === preflight.taskVersion &&
          currentTaskRow.state === preflight.taskStateColumn &&
          currentTaskRow.updated_at === preflight.taskUpdatedAt &&
          currentTaskRow.task_json === preflight.taskJson;
        const sameReceiptSnapshot = currentReceiptRow &&
          canonicalJson(taskAdmissionReceiptFromRow(currentReceiptRow)) === preflight.admissionReceiptJson;
        const sameLeaseSnapshot = (!currentLease && !preflight.lease) ||
          (currentLease && preflight.lease &&
            currentLease.worker_id === preflight.lease.workerId &&
            currentLease.lease_generation === preflight.lease.leaseGeneration &&
            currentLease.lease_until === preflight.lease.leaseUntil &&
            currentLease.updated_at === preflight.lease.updatedAt &&
            (currentLease.start_reservation_id ?? null) === preflight.lease.startReservationId &&
            (currentLease.execution_permit_jti ?? null) === preflight.lease.executionPermitJti);
        if (!sameTaskSnapshot || !sameReceiptSnapshot || !sameLeaseSnapshot) {
          return { ok: false, reason: "EXECUTION_START_STALE" };
        }

        const operationAttempt = sql.exec(
          "SELECT * FROM orchestrator_execution_start_attempts " +
            "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
          tenantId, projectId, claimOperationId,
        ).toArray()[0];
        if (operationAttempt) {
          if (operationAttempt.status === "FENCED") {
            return { ok: false, reason: "EXECUTION_START_STALE" };
          }
          if (operationAttempt.status === "REJECTED") {
            return { ok: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
          }
          if (operationAttempt.status === "COMMITTED") {
            throw fail("A committed execution-start attempt has no matching receipt.", "LEDGER_SCHEMA_CORRUPT");
          }
          if (operationAttempt.request_digest !== requestDigest ||
              operationAttempt.start_reservation_id !== startReservationId) {
            return { ok: false, reason: "CLAIM_OPERATION_CONFLICT" };
          }
          if (operationAttempt.task_digest !== taskDigest ||
              operationAttempt.admission_receipt_digest !== admissionReceiptDigest ||
              operationAttempt.lease_digest !== leaseDigest ||
              operationAttempt.lease_generation !== preflight.leaseGeneration) {
            const reason = operationAttempt.task_digest !== taskDigest ||
                operationAttempt.preflight_task_version !== preflight.taskVersion ||
                operationAttempt.preflight_task_state !== preflight.taskStateColumn ||
                operationAttempt.preflight_task_updated_at !== preflight.taskUpdatedAt
              ? "TASK_SNAPSHOT_CHANGED"
              : operationAttempt.admission_receipt_digest !== admissionReceiptDigest
                ? "ADMISSION_RECEIPT_CHANGED"
                : operationAttempt.lease_digest !== leaseDigest
                  ? "LEASE_SNAPSHOT_CHANGED"
                  : "LEASE_GENERATION_CHANGED";
            fencePreparedExecutionStartAttemptInTransaction(sql, operationAttempt, {
              observedTaskRow: currentTaskRow,
              observedLease: currentLease,
              reason,
              nowMs: Date.now(),
            });
            return { ok: false, reason: "EXECUTION_START_STALE" };
          }
          return { ok: true, reused: true };
        }

        const pendingAttempts = sql.exec(
          "SELECT * FROM orchestrator_execution_start_attempts " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND status = 'PREPARED' " +
            "ORDER BY lease_generation",
          tenantId, projectId, preflight.taskId,
        ).toArray();
        for (const pendingAttempt of pendingAttempts) {
          const samePendingSnapshot =
            pendingAttempt.task_digest === taskDigest &&
            pendingAttempt.admission_receipt_digest === admissionReceiptDigest &&
            pendingAttempt.lease_digest === leaseDigest &&
            pendingAttempt.lease_generation === preflight.leaseGeneration;
          if (samePendingSnapshot) {
            return { ok: false, reason: "EXECUTION_START_ATTEMPT_PENDING" };
          }
          const reason = pendingAttempt.task_digest !== taskDigest ||
              pendingAttempt.preflight_task_version !== preflight.taskVersion ||
              pendingAttempt.preflight_task_state !== preflight.taskStateColumn ||
              pendingAttempt.preflight_task_updated_at !== preflight.taskUpdatedAt
            ? "TASK_SNAPSHOT_CHANGED"
            : pendingAttempt.admission_receipt_digest !== admissionReceiptDigest
              ? "ADMISSION_RECEIPT_CHANGED"
              : pendingAttempt.lease_digest !== leaseDigest
                ? "LEASE_SNAPSHOT_CHANGED"
                : "LEASE_GENERATION_CHANGED";
          fencePreparedExecutionStartAttemptInTransaction(sql, pendingAttempt, {
            observedTaskRow: currentTaskRow,
            observedLease: currentLease,
            reason,
            nowMs: Date.now(),
          });
        }

        const highestFencedGeneration = Number(sql.exec(
          "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
            "FROM orchestrator_execution_start_fence_events " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          tenantId, projectId, preflight.taskId,
        ).one().lease_generation ?? 0);
        const expectedGeneration = Math.max(currentLease?.lease_generation ?? 0, highestFencedGeneration) + 1;
        if (expectedGeneration !== preflight.leaseGeneration) {
          return { ok: false, retryGeneration: expectedGeneration };
        }

        sql.exec(
          "INSERT INTO orchestrator_execution_start_attempts (" +
            "start_reservation_id, request_digest, tenant_id, project_id, task_id, claim_operation_id, " +
            "executor_id, lease_generation, task_digest, admission_receipt_digest, lease_digest, " +
            "preflight_task_version, preflight_task_state, preflight_task_updated_at, " +
            "preflight_lease_generation, status, fence_reason, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?)",
          startReservationId, requestDigest, tenantId, projectId, preflight.taskId, claimOperationId,
          workerId, preflight.leaseGeneration, taskDigest, admissionReceiptDigest, leaseDigest,
          preflight.taskVersion, preflight.taskStateColumn, preflight.taskUpdatedAt,
          preflight.lease?.leaseGeneration ?? 0, Date.now(), Date.now(),
        );
        return { ok: true, reused: false };
      });

      if (preparationResult.ok) {
        attemptPrepared = true;
        break;
      }
      if (Number.isSafeInteger(preparationResult.retryGeneration) &&
          preparationResult.retryGeneration > preflight.leaseGeneration) {
        preflight.leaseGeneration = preparationResult.retryGeneration;
        continue;
      }
      return {
        claimed: false,
        reason: preparationResult.reason === "EXECUTION_START_ATTEMPT_PENDING"
          ? "NO_TASK_AVAILABLE"
          : preparationResult.reason ?? "EXECUTION_START_STALE",
      };
    }
    if (!attemptPrepared) return { claimed: false, reason: "EXECUTION_START_STALE" };

    let directoryResult;
    try {
      const directoryAssertion = await createAgentWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        this.env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
        {
          subject: "orchestrator-ledger",
          operation: "reserveExecutionStart",
          tenantId,
          projectId,
          taskId: preflight.taskId,
          requestDigest,
          nowMs: Date.now(),
        },
      );
      const directoryAdapters = createTenantDirectoryAdapters(this.env?.TENANT_DIRECTORY, tenantId);
      directoryResult = await directoryAdapters.executionStartStore.reserveExecutionStart({
        ...request,
        assertion: directoryAssertion,
      });
    } catch {
      return { claimed: false, reason: "EXECUTION_START_AUTHORITY_UNAVAILABLE" };
    }
    if (!directoryResult?.reserved) {
      if (directoryResult?.reason === "EXECUTION_START_AUTHORIZATION_STALE") {
        this.ctx.storage.transactionSync(() => (
          transitionExecutionStartAttemptInTransaction(sql, startReservationId, "REJECTED", Date.now())
        ));
      } else if (directoryResult?.reason === "START_RESERVATION_CONFLICT") {
        this.ctx.storage.transactionSync(() => {
          const attempt = sql.exec(
            "SELECT * FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
            startReservationId,
          ).toArray()[0];
          const currentTaskRow = sql.exec(
            "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            preflight.taskId, tenantId, projectId,
          ).toArray()[0];
          const currentLease = sql.exec(
            "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            preflight.taskId, tenantId, projectId,
          ).toArray()[0] ?? null;
          if (!attempt || attempt.status !== "PREPARED") {
            throw fail("Directory reservation conflict has no prepared Ledger intent.", "LEDGER_SCHEMA_CORRUPT");
          }
          fencePreparedExecutionStartAttemptInTransaction(sql, attempt, {
            observedTaskRow: currentTaskRow,
            observedLease: currentLease,
            reason: "LEASE_GENERATION_CHANGED",
            nowMs: Date.now(),
          });
        });
      }
      return {
        claimed: false,
        reason: directoryResult?.reason === "START_RESERVATION_CONFLICT"
          ? "NO_TASK_AVAILABLE"
          : directoryResult?.reason ?? "EXECUTION_START_AUTHORIZATION_STALE",
      };
    }
    const missingPermitFields = [];
    if (!directoryResult.permitIssued) missingPermitFields.push("permitIssued");
    if (typeof directoryResult.startPermit !== "string") missingPermitFields.push("startPermit");
    if (!directoryResult.startPermitKey || directoryResult.startPermitKey.status !== "active") missingPermitFields.push("activeKey");
    if (directoryResult.startPermitKey?.algorithm !== "Ed25519") missingPermitFields.push("algorithm");
    if (typeof directoryResult.startPermitKey?.keyId !== "string") missingPermitFields.push("keyId");
    if (typeof directoryResult.startPermitKey?.publicKey !== "string") missingPermitFields.push("publicKey");
    if (directoryResult.startReservationId !== startReservationId) missingPermitFields.push("reservationId");
    if (directoryResult.requestDigest !== requestDigest) missingPermitFields.push("requestDigest");
    if (missingPermitFields.length > 0) {
      console.log("EXECUTION_START_DIAG_RESPONSE", JSON.stringify({
        fields: missingPermitFields,
        permitErrorCode: directoryResult?.permitErrorCode ?? null,
      }));
      return {
        claimed: false,
        reason: directoryResult?.permitErrorCode ?? "EXECUTION_START_SIGNER_UNAVAILABLE",
      };
    }
    const responseFields = [
      "tenantId", "projectId", "principalId", "taskId", "admissionId", "admissionReceiptJti",
      "taskDigest", "executorId", "taskVersion", "taskState", "leaseGeneration",
      "membershipId", "membershipVersion", "policyScopeEpoch", "policyRuleVersion",
      "policyDecisionId", "policyRuleResourceDigest", "action", "resourceDigest", "claimOperationId",
    ];
    const mismatchedResponseFields = responseFields.filter(field => directoryResult[field] !== request[field]);
    if (mismatchedResponseFields.length > 0) {
      console.log("EXECUTION_START_DIAG_DIRECTORY_SCOPE", JSON.stringify({ fields: mismatchedResponseFields }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }

    const publicKeySet = canonicalJson({
      tenantId,
      keys: {
        [directoryResult.startPermitKey.keyId]: {
          algorithm: directoryResult.startPermitKey.algorithm,
          status: directoryResult.startPermitKey.status,
          publicKey: directoryResult.startPermitKey.publicKey,
        },
      },
    });
    let verifiedPermit;
    try {
      verifiedPermit = await verifyExecutionStartPermit(
        publicKeySet,
        directoryResult.startPermit,
        { ...request, requestDigest, nowMs: Date.now() },
      );
    } catch {
      console.log("EXECUTION_START_DIAG_VERIFY", JSON.stringify({
        ledgerNowMs: Date.now(),
        issuedAt: directoryResult.startPermitIssuedAt ?? null,
        expiresAt: directoryResult.startPermitExpiresAt ?? null,
        permitLength: directoryResult.startPermit.length,
        keyId: directoryResult.startPermitKey.keyId,
      }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }
    if (verifiedPermit.jti !== directoryResult.startPermitJti ||
        verifiedPermit.keyId !== directoryResult.startPermitKey.keyId ||
        verifiedPermit.expiresAt !== directoryResult.startPermitExpiresAt) {
      console.log("EXECUTION_START_DIAG_METADATA", JSON.stringify({
        jtiMatches: verifiedPermit.jti === directoryResult.startPermitJti,
        keyMatches: verifiedPermit.keyId === directoryResult.startPermitKey.keyId,
        expiryMatches: verifiedPermit.expiresAt === directoryResult.startPermitExpiresAt,
        verifiedExpiry: verifiedPermit.expiresAt,
        directoryExpiry: directoryResult.startPermitExpiresAt,
      }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }
    const permitDigestBytes = new Uint8Array(await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(directoryResult.startPermit),
    ));
    const permitDigest = Array.from(permitDigestBytes, byte => byte.toString(16).padStart(2, "0")).join("");
    permitDigestBytes.fill(0);

    // Phase C: verify the permit above, then atomically consume it with the
    // Worker assertion, reconciliation evidence, and Lease generation.
    return this.ctx.storage.transactionSync(() => {
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + workerId,
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const confirmedNowMs = advanceLedgerClock(sql, commitTimeCandidateMs, "worker:" + workerId);
      if (confirmedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (verifiedPermit.expiresAt <= Math.floor(confirmedNowMs / 1000)) {
        return { claimed: false, reason: "EXECUTION_START_PERMIT_EXPIRED" };
      }
      if (hasReconciliationEvidence &&
          !isReconciliationEvidenceTimeValidAt(verifiedReconciliationEvidence, confirmedNowMs)) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }

      const currentTaskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0];
      const currentReceiptRow = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0];
      const currentLease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      const preparedAttempt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];

      // A late duplicate response may arrive after an identical request already
      // committed the Lease. Replay that exact receipt before requiring PREPARED.
      const existingFence = sql.exec(
        "SELECT start_reservation_id FROM orchestrator_execution_start_fence_events WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];
      if (existingFence) return { claimed: false, reason: "EXECUTION_START_STALE" };

      const committedReceipt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_receipts WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];
      if (committedReceipt) {
        if (currentLease && currentLease.worker_id === workerId &&
            currentLease.lease_generation === committedReceipt.lease_generation &&
            currentLease.start_reservation_id === committedReceipt.start_reservation_id &&
            currentLease.execution_permit_jti === committedReceipt.permit_jti &&
            committedReceipt.claim_operation_id === claimOperationId) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
          if (consumedNowMs === null) return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
          return {
            claimed: true,
            replay: true,
            task: currentTaskRow ? taskFromRow(currentTaskRow) : preflight.taskProjection,
            workerId,
            leaseGeneration: currentLease.lease_generation,
            leaseUntil: currentLease.lease_until,
            reconciliationRequired: false,
            startReservationId: committedReceipt.start_reservation_id,
            executionPermitJti: committedReceipt.permit_jti,
            claimOperationId,
          };
        }
        return { claimed: false, reason: "EXECUTION_START_RESERVATION_CONFLICT" };
      }
      if (!preparedAttempt || preparedAttempt.status !== "PREPARED" ||
          preparedAttempt.request_digest !== requestDigest ||
          preparedAttempt.claim_operation_id !== claimOperationId) {
        return { claimed: false, reason: "EXECUTION_START_STALE" };
      }

      const preflightLeaseGeneration = preflight.lease?.leaseGeneration ?? 0;
      const observedLeaseGeneration = currentLease?.lease_generation ?? 0;
      const fenceStaleReservation = reason => {
        fencePreparedExecutionStartAttemptInTransaction(sql, preparedAttempt, {
          observedTaskRow: currentTaskRow,
          observedLease: currentLease,
          reason,
          nowMs: confirmedNowMs,
        });
        return { claimed: false, reason: "EXECUTION_START_STALE" };
      };

      if (!currentTaskRow || currentTaskRow.version !== preflight.taskVersion ||
          currentTaskRow.state !== preflight.taskStateColumn ||
          currentTaskRow.updated_at !== preflight.taskUpdatedAt ||
          currentTaskRow.task_json !== preflight.taskJson) {
        return fenceStaleReservation("TASK_SNAPSHOT_CHANGED");
      }
      if (!currentReceiptRow ||
          canonicalJson(taskAdmissionReceiptFromRow(currentReceiptRow)) !== preflight.admissionReceiptJson) {
        return fenceStaleReservation("ADMISSION_RECEIPT_CHANGED");
      }
      const sameLease = (!currentLease && !preflight.lease) ||
        (currentLease && preflight.lease &&
          currentLease.worker_id === preflight.lease.workerId &&
          currentLease.lease_generation === preflight.lease.leaseGeneration &&
          currentLease.lease_until === preflight.lease.leaseUntil &&
          currentLease.updated_at === preflight.lease.updatedAt &&
          (currentLease.start_reservation_id ?? null) === preflight.lease.startReservationId &&
          (currentLease.execution_permit_jti ?? null) === preflight.lease.executionPermitJti);
      if (!sameLease) return fenceStaleReservation("LEASE_SNAPSHOT_CHANGED");

      const currentFencedGeneration = Number(sql.exec(
        "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
          "FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, preflight.taskId,
      ).one().lease_generation ?? 0);
      const actualGeneration = Math.max(currentLease?.lease_generation ?? 0, currentFencedGeneration) + 1;
      if (actualGeneration !== preflight.leaseGeneration) {
        return fenceStaleReservation("LEASE_GENERATION_CHANGED");
      }
      if (currentLease && currentLease.worker_id !== null && currentLease.lease_until > confirmedNowMs) {
        return { claimed: false, reason: "NO_TASK_AVAILABLE" };
      }
      if (currentLease && currentLease.worker_id !== null && currentLease.lease_until <= confirmedNowMs &&
          !preflight.reconciliationRequired) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }
      if (preflight.reconciliationRequired) {
        if (!hasReconciliationEvidence ||
            verifiedReconciliationEvidence.taskId !== preflight.taskId ||
            verifiedReconciliationEvidence.previousOwnerId !== currentLease?.worker_id ||
            verifiedReconciliationEvidence.priorGeneration !== currentLease?.lease_generation ||
            sql.exec(
              "SELECT 1 FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
              verifiedReconciliationEvidence.evidenceId,
            ).toArray()[0]) {
          return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
        }
      }

      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (preflight.reconciliationRequired) {
        sql.exec(
          "INSERT INTO orchestrator_consumed_reconciliation_evidence (evidence_id, evidence_hash, task_id, prior_generation, issuer, issued_at, expires_at, consumed_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verifiedReconciliationEvidence.evidenceId,
          reconciliationEvidenceHash,
          verifiedReconciliationEvidence.taskId,
          verifiedReconciliationEvidence.priorGeneration,
          verifiedReconciliationEvidence.issuer,
          verifiedReconciliationEvidence.issuedAt,
          verifiedReconciliationEvidence.expiresAt,
          consumedNowMs,
          tenantId,
          projectId,
        );
      }

      sql.exec(
        "INSERT INTO orchestrator_execution_start_receipts (" +
          "start_reservation_id, permit_jti, task_id, tenant_id, project_id, principal_id, executor_id, " +
          "lease_generation, request_digest, permit_digest, issued_at, expires_at, consumed_at, claim_operation_id" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        startReservationId, verifiedPermit.jti, preflight.taskId, tenantId, projectId,
        preflight.admissionReceipt.principalId, workerId, preflight.leaseGeneration,
        requestDigest, permitDigest, verifiedPermit.issuedAt, verifiedPermit.expiresAt,
        consumedNowMs, claimOperationId,
      );
      if (currentLease) {
        sql.exec(
          "UPDATE orchestrator_execution_leases SET worker_id = ?, lease_generation = ?, lease_until = ?, updated_at = ?, start_reservation_id = ?, execution_permit_jti = ? " +
            "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          workerId, preflight.leaseGeneration, confirmedNowMs + leaseMs, confirmedNowMs,
          startReservationId, verifiedPermit.jti, preflight.taskId, tenantId, projectId, currentLease.lease_generation,
        );
      } else {
        sql.exec(
          "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id, start_reservation_id, execution_permit_jti) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          preflight.taskId, workerId, preflight.leaseGeneration, confirmedNowMs + leaseMs, confirmedNowMs,
          tenantId, projectId, startReservationId, verifiedPermit.jti,
        );
      }
      syncClaimCandidateInTransaction(sql, preflight.taskId);
      transitionExecutionStartAttemptInTransaction(sql, startReservationId, "COMMITTED", confirmedNowMs);
      return {
        claimed: true,
        task: preflight.taskProjection,
        workerId,
        leaseGeneration: preflight.leaseGeneration,
        leaseUntil: confirmedNowMs + leaseMs,
        reconciliationRequired: preflight.reconciliationRequired,
        startReservationId,
        executionPermitJti: verifiedPermit.jti,
        claimOperationId,
      };
    });
  }
  async advanceAgentRound({ taskId, tenantId, projectId, expectedVersion, expectedRound, nextRound, workerId, workerAssertion, leaseGeneration, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { advanced: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "advanceAgentRound", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
        !Number.isSafeInteger(expectedRound) || expectedRound < 0 ||
        !Number.isSafeInteger(nextRound) || nextRound < 1 ||
        !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      return { advanced: false, reason: "INVALID_AGENT_ROUND" };
    }
    if (nextRound > 4) return { advanced: false, reason: "AGENT_ROUND_LIMIT" };
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { advanced: false, reason: "NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { advanced: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const current = taskFromRow(row);
      if (row.version !== expectedVersion || (current.agentRound ?? 0) !== expectedRound) {
        return { advanced: false, reason: "VERSION_OR_ROUND_CONFLICT", task: current };
      }
      if (now < current.updatedAt) return { advanced: false, reason: "INVALID_TIMESTAMP", task: current };
      if (!["SCHEDULED", "RUNNING"].includes(current.state)) {
        return { advanced: false, reason: "TASK_NOT_ROUND_ELIGIBLE", task: current };
      }
      try {
        assertAgentRoundLimit({ currentRound: expectedRound, nextRound });
      } catch (error) {
        return { advanced: false, reason: error?.code ?? "INVALID_AGENT_ROUND" };
      }
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (assignedAgentId !== workerId || !lease || lease.worker_id !== workerId ||
          lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { advanced: false, reason: "LEASE_FENCE_MISMATCH", task: current };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      const next = {
        ...current,
        agentRound: nextRound,
        version: current.version + 1,
        updatedAt: now,
        lastAgentRound: { from: expectedRound, to: nextRound, workerId, leaseGeneration, occurredAt: now },
      };
      sql.exec(
        "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
        next.version, serializeBounded(next, "task"), now, taskId, tenantId, projectId, expectedVersion,
      );
      const persisted = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persisted || persisted.version !== next.version || persisted.task_json !== canonicalJson(next)) {
        throw fail("Agent round persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      return { advanced: true, task: next };
    });
  }

  async renewLease({
    taskId, tenantId, projectId, workerId, workerAssertion, leaseGeneration,
    leaseMs, renewalOperationId, now,
  } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { renewed: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    validLeaseMs(leaseMs);
    timestamp(now);

    const trustedNowMs = Date.now();
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        workerAssertion,
        {
          subject: workerId,
          role: "agent",
          operation: "renewLease",
          tenantId,
          projectId,
          taskId,
          nowMs: trustedNowMs,
        },
      );
    } catch {
      return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    // A caller-supplied logical operation ID makes retries stable across
    // independently issued Worker assertions. The assertion digest is a
    // bounded compatibility fallback and never becomes a Tenant identity.
    const operationId = renewalOperationId === undefined
      ? "renewal-" + await sha256Canonical({ workerAssertion })
      : identifier(renewalOperationId, "renewalOperationId");

    const resultFromReceipt = (row, replay) => ({
      renewed: true,
      replay,
      taskId: row.task_id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      workerId: row.worker_id,
      leaseGeneration: row.lease_generation,
      leaseUntil: row.renewed_lease_until,
      renewalOperationId: row.renewal_operation_id,
      leaseRenewalReservationId: row.lease_renewal_reservation_id,
      permitJti: row.permit_jti,
      requestDigest: row.request_digest,
      permitExpiresAt: row.permit_expires_at,
    });

    const sql = this.ctx.storage.sql;

    // Exact operation replay is authenticated but resolved before requiring
    // the current Task/Lease snapshot. A lost response must return its original
    // committed result, even if the Task later transitions or the Lease expires.
    const priorReceipt = this.ctx.storage.transactionSync(() => sql.exec(
      "SELECT * FROM orchestrator_lease_renewal_receipts " +
        "WHERE tenant_id=? AND project_id=? AND renewal_operation_id=?",
      tenantId, projectId, operationId,
    ).toArray()[0] ?? null);
    if (priorReceipt) {
      if (priorReceipt.task_id !== taskId ||
          priorReceipt.worker_id !== workerId ||
          priorReceipt.lease_generation !== leaseGeneration ||
          priorReceipt.lease_ms !== leaseMs) {
        return { renewed: false, reason: "LEASE_RENEWAL_OPERATION_CONFLICT" };
      }
      return resultFromReceipt(priorReceipt, true);
    }

    // Phase A: read a stable Ledger Task/Admission Receipt/Lease snapshot.
    // Do not veto against a projected Ledger revocation fence here: an exact
    // retry may be replaying a Directory reservation committed before revoke.
    // TenantDirectory serializes new reservations against revocation and resolves
    // exact reservation replay before its current-membership check. Its signed
    // reservation is the sole authorization linearization point for renewal.
    const preflight = this.ctx.storage.transactionSync(() => {
      const confirmedNowMs = advanceLedgerClock(sql, Date.now(), "worker:" + workerId);
      if (confirmedNowMs === null) {
        return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!taskRow) return { ok: false, reason: "TASK_NOT_FOUND" };

      const admissionReceipt = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!admissionReceipt) return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };

      const task = taskFromRow(taskRow);
      if (!task || !["SCHEDULED", "RUNNING", "VERIFYING"].includes(task.state)) {
        return { ok: false, reason: "TASK_NOT_LEASE_ELIGIBLE" };
      }
      const assignedAgentId = task.executorId ?? task.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { ok: false, reason: "ASSIGNEE_MISMATCH" };
      }

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId ||
          lease.lease_generation !== leaseGeneration ||
          lease.lease_until <= confirmedNowMs) {
        return { ok: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (!IDENTIFIER.test(admissionReceipt.principal_id ?? "") ||
          !IDENTIFIER.test(admissionReceipt.membership_id ?? "") ||
          !Number.isSafeInteger(admissionReceipt.membership_version) ||
          admissionReceipt.membership_version < 1 ||
          typeof admissionReceipt.action !== "string" ||
          admissionReceipt.action.length < 1 ||
          admissionReceipt.action.length > 128 ||
          !SHA256.test(admissionReceipt.task_digest ?? "")) {
        return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };
      }

      return {
        ok: true,
        confirmedNowMs,
        principalId: admissionReceipt.principal_id,
        membershipId: admissionReceipt.membership_id,
        membershipVersion: admissionReceipt.membership_version,
        action: admissionReceipt.action,
        taskDigest: admissionReceipt.task_digest,
        taskVersion: task.version,
        taskState: task.state,
        leaseWorkerId: lease.worker_id,
        observedLeaseUntil: lease.lease_until,
      };
    });
    if (!preflight.ok) {
      return { renewed: false, reason: preflight.reason };
    }

    const requestIdentity = {
      tenantId,
      projectId,
      taskId,
      principalId: preflight.principalId,
      membershipId: preflight.membershipId,
      membershipVersion: preflight.membershipVersion,
      workerId,
      action: preflight.action,
      taskDigest: preflight.taskDigest,
      taskVersion: preflight.taskVersion,
      taskState: preflight.taskState,
      leaseWorkerId: preflight.leaseWorkerId,
      leaseGeneration,
      leaseUntil: preflight.observedLeaseUntil,
      leaseMs,
      renewalOperationId: operationId,
    };
    const leaseRenewalReservationId = "lr-" + await sha256Canonical(requestIdentity);
    const request = { ...requestIdentity, leaseRenewalReservationId };
    const requestDigest = await sha256Canonical(request);

    // Phase B: the Ledger signs a one-use, request-bound assertion for the
    // Directory. The selected tenant is bound by the Durable Object namespace;
    // a caller-supplied tenant ID alone never establishes identity.
    let directoryResult;
    try {
      const directoryAssertion = await createAgentWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        this.env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
        {
          subject: "orchestrator-ledger",
          operation: "reserveLeaseRenewal",
          tenantId,
          projectId,
          taskId,
          requestDigest,
          leaseRenewalReservationId,
          nowMs: Date.now(),
        },
      );
      const directoryAdapters = createTenantDirectoryAdapters(this.env?.TENANT_DIRECTORY, tenantId);
      directoryResult = await directoryAdapters.leaseRenewalStore.reserveLeaseRenewal({
        ...request,
        assertion: directoryAssertion,
        requestDigest,
      });
    } catch {
      return { renewed: false, reason: "LEASE_RENEWAL_AUTHORITY_UNAVAILABLE" };
    }
    if (!directoryResult?.reserved) {
      const reason = directoryResult?.reason === "LEASE_RENEWAL_AUTHORIZATION_STALE"
        ? "MEMBERSHIP_REVOKED"
        : (directoryResult?.reason ?? "LEASE_RENEWAL_AUTHORIZATION_STALE");
      return { renewed: false, reason };
    }

    const responseFields = [
      "tenantId", "projectId", "taskId", "principalId", "membershipId",
      "membershipVersion", "workerId", "action", "taskDigest", "taskVersion",
      "taskState", "leaseWorkerId", "leaseGeneration", "leaseUntil", "leaseMs",
      "renewalOperationId", "leaseRenewalReservationId", "requestDigest",
    ];
    const expectedResponse = { ...request, requestDigest };
    const mismatchedResponseFields = responseFields.filter(
      field => directoryResult[field] !== expectedResponse[field],
    );
    const key = directoryResult.leaseRenewalPermitKey;
    if (mismatchedResponseFields.length > 0 ||
        directoryResult.permitIssued !== true ||
        typeof directoryResult.leaseRenewalPermit !== "string" ||
        !key || key.algorithm !== "Ed25519" || key.status !== "active" ||
        typeof key.keyId !== "string" || typeof key.publicKey !== "string" ||
        typeof directoryResult.leaseRenewalPermitJti !== "string" ||
        !Number.isSafeInteger(directoryResult.leaseRenewalPermitIssuedAt) ||
        !Number.isSafeInteger(directoryResult.leaseRenewalPermitExpiresAt)) {
      return {
        renewed: false,
        reason: directoryResult.permitIssued === false
          ? "LEASE_RENEWAL_SIGNER_UNAVAILABLE"
          : "LEASE_RENEWAL_PERMIT_INVALID",
      };
    }

    // The key metadata is obtained through the internal TenantDirectory DO
    // call above, not from caller input. Construct a tenant-bound, one-key
    // verifier set and require an exact Ed25519 signature/claim match.
    const publicKeySet = canonicalJson({
      tenantId,
      keys: {
        [key.keyId]: {
          algorithm: key.algorithm,
          status: key.status,
          publicKey: key.publicKey,
        },
      },
    });
    let verifiedPermit;
    try {
      verifiedPermit = await verifyLeaseRenewalPermit(
        publicKeySet,
        directoryResult.leaseRenewalPermit,
        { ...request, requestDigest, nowMs: Date.now() },
      );
    } catch {
      return { renewed: false, reason: "LEASE_RENEWAL_PERMIT_INVALID" };
    }
    if (verifiedPermit.jti !== directoryResult.leaseRenewalPermitJti ||
        verifiedPermit.keyId !== key.keyId ||
        verifiedPermit.expiresAt !== directoryResult.leaseRenewalPermitExpiresAt) {
      return { renewed: false, reason: "LEASE_RENEWAL_PERMIT_INVALID" };
    }
    const permitDigest = await sha256Canonical({
      permit: directoryResult.leaseRenewalPermit,
    });

    // Phase C: consume the Directory Permit, Worker assertion and Lease
    // extension in one Ledger SQLite transaction. The Directory signature is
    // the authorization linearization proof: a reservation committed before
    // revocation remains valid, while a revoke-first reservation is denied.
    return this.ctx.storage.transactionSync(() => {
      const consumedClockMs = advanceLedgerClock(sql, Date.now(), "worker:" + workerId);
      if (consumedClockMs === null) {
        return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (verifiedPermit.expiresAt <= Math.floor(consumedClockMs / 1000)) {
        return { renewed: false, reason: "LEASE_RENEWAL_PERMIT_EXPIRED" };
      }

      const existing = sql.exec(
        "SELECT * FROM orchestrator_lease_renewal_receipts WHERE lease_renewal_reservation_id=?",
        leaseRenewalReservationId,
      ).toArray()[0];
      if (existing) {
        if (existing.request_digest !== requestDigest ||
            existing.permit_jti !== verifiedPermit.jti ||
            existing.renewal_operation_id !== operationId) {
          return { renewed: false, reason: "LEASE_RENEWAL_RESERVATION_CONFLICT" };
        }
        return resultFromReceipt(existing, true);
      }
      const operationReceipt = sql.exec(
        "SELECT lease_renewal_reservation_id, request_digest FROM orchestrator_lease_renewal_receipts " +
          "WHERE tenant_id=? AND project_id=? AND renewal_operation_id=?",
        tenantId, projectId, operationId,
      ).toArray()[0];
      if (operationReceipt) {
        return { renewed: false, reason: "LEASE_RENEWAL_OPERATION_CONFLICT" };
      }
      const usedPermit = sql.exec(
        "SELECT lease_renewal_reservation_id FROM orchestrator_lease_renewal_receipts WHERE permit_jti=?",
        verifiedPermit.jti,
      ).toArray()[0];
      if (usedPermit) {
        return { renewed: false, reason: "LEASE_RENEWAL_PERMIT_REPLAY" };
      }

      const currentTaskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!currentTaskRow) return { renewed: false, reason: "TASK_NOT_FOUND" };
      const currentAdmissionReceipt = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!currentAdmissionReceipt) return { renewed: false, reason: "TASK_ADMISSION_REQUIRED" };
      const currentTask = taskFromRow(currentTaskRow);
      if (!currentTask || currentTask.version !== request.taskVersion ||
          currentTask.state !== request.taskState ||
          !["SCHEDULED", "RUNNING", "VERIFYING"].includes(currentTask.state)) {
        return { renewed: false, reason: "LEASE_RENEWAL_TASK_SNAPSHOT_STALE" };
      }
      const assignedAgentId = currentTask.executorId ?? currentTask.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { renewed: false, reason: "ASSIGNEE_MISMATCH" };
      }
      if (currentAdmissionReceipt.principal_id !== request.principalId ||
          currentAdmissionReceipt.membership_id !== request.membershipId ||
          currentAdmissionReceipt.membership_version !== request.membershipVersion ||
          currentAdmissionReceipt.action !== request.action ||
          currentAdmissionReceipt.task_digest !== request.taskDigest) {
        return { renewed: false, reason: "LEASE_RENEWAL_ADMISSION_SNAPSHOT_STALE" };
      }
      const currentLease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!currentLease || currentLease.worker_id !== workerId ||
          currentLease.lease_generation !== leaseGeneration ||
          currentLease.lease_until !== request.leaseUntil ||
          currentLease.lease_until <= consumedClockMs) {
        return { renewed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (consumedClockMs > Number.MAX_SAFE_INTEGER - leaseMs) {
        return { renewed: false, reason: "LEASE_RENEWAL_EXPIRY_OVERFLOW" };
      }

      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, consumedClockMs);
      if (consumedNowMs === null) {
        return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (verifiedPermit.expiresAt <= Math.floor(consumedNowMs / 1000) ||
          currentLease.lease_until <= consumedNowMs) {
        return { renewed: false, reason: "LEASE_RENEWAL_PERMIT_EXPIRED" };
      }
      const renewedLeaseUntil = consumedNowMs + leaseMs;
      sql.exec(
        "UPDATE orchestrator_execution_leases SET lease_until=?, updated_at=? " +
          "WHERE task_id=? AND tenant_id=? AND project_id=? AND worker_id=? " +
          "AND lease_generation=? AND lease_until=?",
        renewedLeaseUntil, consumedNowMs, taskId, tenantId, projectId,
        workerId, leaseGeneration, request.leaseUntil,
      );
      const persistedLease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at " +
          "FROM orchestrator_execution_leases WHERE task_id=? AND tenant_id=? AND project_id=?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persistedLease || persistedLease.worker_id !== workerId ||
          persistedLease.lease_generation !== leaseGeneration ||
          persistedLease.lease_until !== renewedLeaseUntil ||
          persistedLease.updated_at !== consumedNowMs) {
        throw fail("Lease-renewal persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }

      sql.exec(
        "INSERT INTO orchestrator_lease_renewal_receipts (" +
          "lease_renewal_reservation_id,permit_jti,request_digest,permit_digest,tenant_id,project_id,task_id," +
          "principal_id,membership_id,membership_version,worker_id,action,task_digest,task_version,task_state," +
          "lease_generation,observed_lease_until,lease_ms,renewal_operation_id,renewed_lease_until," +
          "permit_issued_at,permit_expires_at,consumed_at" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        leaseRenewalReservationId, verifiedPermit.jti, requestDigest, permitDigest,
        tenantId, projectId, taskId, request.principalId, request.membershipId,
        request.membershipVersion, workerId, request.action, request.taskDigest,
        request.taskVersion, request.taskState, leaseGeneration, request.leaseUntil,
        leaseMs, operationId, renewedLeaseUntil, verifiedPermit.issuedAt,
        verifiedPermit.expiresAt, consumedNowMs,
      );
      const persistedReceipt = sql.exec(
        "SELECT * FROM orchestrator_lease_renewal_receipts WHERE lease_renewal_reservation_id=?",
        leaseRenewalReservationId,
      ).toArray()[0];
      if (!persistedReceipt ||
          persistedReceipt.permit_jti !== verifiedPermit.jti ||
          persistedReceipt.request_digest !== requestDigest ||
          persistedReceipt.permit_digest !== permitDigest ||
          persistedReceipt.renewed_lease_until !== renewedLeaseUntil ||
          persistedReceipt.consumed_at !== consumedNowMs) {
        throw fail("Lease-renewal Receipt persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      return resultFromReceipt(persistedReceipt, false);
    });
  }

  async releaseLease({ taskId, tenantId, projectId, workerId, workerAssertion, leaseGeneration, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { released: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) throw fail("leaseGeneration must be positive.");
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "releaseLease", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!taskRow) return { released: false, reason: "LEASE_FENCE_MISMATCH" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { released: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const current = taskFromRow(taskRow);
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { released: false, reason: "ASSIGNEE_MISMATCH" };
      }
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId || lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { released: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      sql.exec(
        "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND worker_id = ? AND lease_generation = ?",
        now, taskId, tenantId, projectId, workerId, leaseGeneration,
      );
      syncClaimCandidateInTransaction(sql, taskId);
      return { released: true, leaseGeneration };
    });
  }

  async enqueueOutbox(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw fail("outbox input must be an object.");
    }
    if (!hasTenantProjectScope(input.tenantId, input.projectId)) {
      return { enqueued: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    let now = timestamp(input.now);
    if (typeof input.workerId !== "string" || input.workerId.length === 0) {
      return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    identifier(input.workerId, "workerId");
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, input.workerAssertion, {
        subject: input.workerId, role: "agent", operation: "enqueueOutbox", tenantId: input.tenantId, projectId: input.projectId, taskId: input.taskId, nowMs: now,
      });
    } catch {
      return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    // Validate and serialize the untrusted payload only after worker authentication.
    let normalized;
    let payloadRejectionReason = null;
    try {
      normalized = validateOutboxInput(input);
    } catch (error) {
      payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_EVENT";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const taskRow = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        input.taskId, input.tenantId, input.projectId,
      ).toArray()[0];
      if (!taskRow) return { enqueued: false, reason: "TASK_NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
      })) {
        return { enqueued: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (payloadRejectionReason) {
        return { enqueued: false, reason: payloadRejectionReason };
      }
      normalized.now = now;
      return enqueueOutboxInTransaction(sql, normalized);
    });
  }

  async claimOutbox({ workerId, workerAssertion, leaseMs, now } = {}) {
    identifier(workerId, "workerId");
    validLeaseMs(leaseMs);
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "claimOutbox", nowMs: now,
      });
    } catch {
      return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec(
        "SELECT event.* FROM orchestrator_outbox_events AS event " +
          "INNER JOIN orchestrator_tasks AS task ON task.task_id = event.task_id " +
          "AND task.tenant_id = event.tenant_id AND task.project_id = event.project_id " +
          "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id " +
          "AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
          "WHERE ((event.status = 'PENDING' AND event.retry_state != 'DEAD_LETTER' AND event.next_attempt_at <= ?) " +
          "OR (event.status = 'IN_PROGRESS' AND event.retry_state != 'DEAD_LETTER' AND event.lease_until <= ?)) " +
          "ORDER BY event.created_at LIMIT 1",
        now, now,
      ).toArray()[0];
      if (!row) return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (row.attempts >= MAX_OUTBOX_ATTEMPTS) {
        sql.exec(
          "UPDATE orchestrator_outbox_events SET status = 'PENDING', retry_state = 'DEAD_LETTER', dead_lettered_at = ?, lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND lease_generation = ?",
          now, now, row.event_id, row.lease_generation,
        );
        const deadLetter = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", row.event_id).toArray()[0];
        return { claimed: false, deadLettered: true, reason: "OUTBOX_MAX_ATTEMPTS", event: outboxFromRow(deadLetter) };
      }
      const reclaimed = row.status === "IN_PROGRESS";
      const generation = row.lease_generation + 1;
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'IN_PROGRESS', retry_state = 'READY', next_attempt_at = 0, attempts = attempts + 1, lease_worker_id = ?, lease_generation = ?, lease_until = ?, updated_at = ? WHERE event_id = ? AND lease_generation = ?",
        workerId, generation, now + leaseMs, now, row.event_id, row.lease_generation,
      );
      const updated = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", row.event_id).toArray()[0];
      return {
        claimed: true,
        event: outboxFromRow(updated),
        workerId,
        leaseGeneration: generation,
        leaseUntil: now + leaseMs,
        reconciliationRequired: reclaimed,
      };
    });
  }

  async failOutbox({ eventId, workerId, workerAssertion, leaseGeneration, retryable = true, errorCode, now }) {
    identifier(eventId, "eventId");
    identifier(workerId, "workerId");
    timestamp(now);
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    if (typeof retryable !== "boolean" || typeof errorCode !== "string" ||
        !/^[A-Z0-9_]{1,64}$/.test(errorCode)) {
      throw fail("retryable and errorCode are invalid.");
    }
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "failOutbox", nowMs: now,
      });
    } catch {
      return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row || row.status !== "IN_PROGRESS" || row.lease_worker_id !== workerId ||
          row.lease_generation !== leaseGeneration || row.lease_until <= now) {
        return { failed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: row.task_id, tenantId: row.tenant_id, projectId: row.project_id,
      })) {
        return { failed: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      const deadLettered = !retryable || row.attempts >= MAX_OUTBOX_ATTEMPTS;
      const retryScheduled = !deadLettered;
      const delay = retryScheduled
        ? Math.min(OUTBOX_RETRY_MAX_MS, OUTBOX_RETRY_BASE_MS * (2 ** Math.max(0, row.attempts - 1)))
        : 0;
      const nextAttemptAt = retryScheduled ? now + delay : 0;
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'PENDING', retry_state = ?, next_attempt_at = ?, last_error_code = ?, dead_lettered_at = ?, lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status = 'IN_PROGRESS' AND lease_worker_id = ? AND lease_generation = ?",
        deadLettered ? "DEAD_LETTER" : "RETRY_WAIT",
        nextAttemptAt,
        errorCode,
        deadLettered ? now : null,
        now,
        eventId,
        workerId,
        leaseGeneration,
      );
      const updated = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      return {
        failed: true,
        retryScheduled,
        deadLettered,
        nextAttemptAt: retryScheduled ? nextAttemptAt : null,
        event: outboxFromRow(updated),
      };
    });
  }

  async completeOutbox({ eventId, workerId, workerAssertion, leaseGeneration, now }) {
    identifier(eventId, "eventId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "completeOutbox", nowMs: now,
      });
    } catch {
      return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row) return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: row.task_id, tenantId: row.tenant_id, projectId: row.project_id,
      })) {
        return { completed: false, reason: "TASK_ADMISSION_REQUIRED" };
      }

      if (row.status === "COMPLETED") {
        if (row.lease_generation !== leaseGeneration) {
          return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
        }
        const receipt = sql.exec(
          "SELECT event_type, schema_version, consumer_id, lease_generation FROM orchestrator_outbox_receipts WHERE event_id = ?",
          eventId,
        ).toArray()[0] ?? null;
        if (!receipt || receipt.lease_generation === 0) {
          return { completed: false, reason: "OUTBOX_RECEIPT_REQUIRED" };
        }
        if (receipt.lease_generation !== leaseGeneration ||
            row.lease_worker_id !== null || row.lease_until !== 0) {
          return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
        }
        if (receipt.event_type !== row.event_type || receipt.schema_version !== 1 ||
            receipt.consumer_id !== "orchestrator-outbox-consumer") {
          return { completed: false, reason: "OUTBOX_RECEIPT_UNTRUSTED" };
        }
        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
        if (consumedNowMs === null) {
          return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        }
        return { completed: true, replay: true, eventId, leaseGeneration };
      }

      if (row.status !== "IN_PROGRESS" || row.lease_worker_id !== workerId ||
          row.lease_generation !== leaseGeneration || row.lease_until <= now) {
        return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      }

      const receipt = sql.exec(
        "SELECT event_type, schema_version, consumer_id, lease_generation FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).toArray()[0] ?? null;
      if (!receipt || receipt.lease_generation === 0) {
        return { completed: false, reason: "OUTBOX_RECEIPT_REQUIRED" };
      }
      if (receipt.lease_generation !== leaseGeneration) {
        return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (receipt.event_type !== row.event_type || receipt.schema_version !== 1 ||
          receipt.consumer_id !== "orchestrator-outbox-consumer") {
        return { completed: false, reason: "OUTBOX_RECEIPT_UNTRUSTED" };
      }
      // Receipt insertion and Outbox settlement are one transaction. An
      // IN_PROGRESS row with a pre-existing Receipt is an inconsistent state;
      // do not repair it by completing outside the original atomic operation.
      return { completed: false, reason: "OUTBOX_RECEIPT_STATE_INCONSISTENT" };
    });
  }

  async recordOutboxReceipt({
    eventId, eventType, idempotencyKey, taskId, tenantId, projectId, payload, createdAt,
    schemaVersion, envelopeSha256, consumerId, workerAssertion, leaseGeneration, now,
  } = {}) {
    identifier(eventId, "eventId");
    identifier(eventType, "eventType");
    identifier(tenantId, "tenantId");
    identifier(projectId, "projectId");
    identifier(idempotencyKey, "idempotencyKey");
    identifier(taskId, "taskId");
    timestamp(createdAt, "createdAt");
    hash(envelopeSha256, "envelopeSha256");
    timestamp(now);
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    if (schemaVersion !== 1 || consumerId !== "orchestrator-outbox-consumer") {
      return { recorded: false, reason: "INVALID_OUTBOX_RECEIPT" };
    }
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: consumerId, role: "consumer", operation: "recordOutboxReceipt",
        eventId, eventType, idempotencyKey, taskId, tenantId, projectId,
        leaseGeneration, createdAt, schemaVersion, envelopeSha256, nowMs: now,
      });
    } catch {
      return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    // Authenticate the consumer before inspecting the untrusted receipt payload.
    // The JTI is consumed within the same transaction as Receipt + Event settlement;
    // any SQLite failure rolls back all three changes.
    let payloadJson;
    let payloadRejectionReason = null;
    try {
      payloadJson = serializeBounded(payload, "outbox receipt payload");
    } catch (error) {
      payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_RECEIPT";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      if (payloadRejectionReason) {
        return { recorded: false, reason: payloadRejectionReason };
      }
      const source = sql.exec(
        "SELECT event_type, idempotency_key, task_id, payload_json, created_at, tenant_id, project_id, status, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (!source || source.event_type !== eventType ||
          source.idempotency_key !== idempotencyKey || source.task_id !== taskId ||
          source.tenant_id !== tenantId || source.project_id !== projectId ||
          source.payload_json !== payloadJson || source.created_at !== createdAt) {
        return { recorded: false, reason: "OUTBOX_SOURCE_NOT_FOUND" };
      }
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { recorded: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;

      const existing = sql.exec(
        "SELECT * FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (existing) {
        const sameReceipt = existing.event_type === eventType &&
          existing.schema_version === schemaVersion &&
          existing.envelope_sha256 === envelopeSha256 &&
          existing.consumer_id === consumerId;
        if (!sameReceipt) {
          return { recorded: false, conflict: true, reason: "OUTBOX_EVENT_ID_CONFLICT" };
        }
        if (existing.lease_generation === 0) {
          return { recorded: false, blocked: true, reason: "LEGACY_OUTBOX_RECEIPT_UNVERIFIED" };
        }
        if (source.status === "COMPLETED" &&
            source.lease_generation === existing.lease_generation &&
            existing.lease_generation === leaseGeneration &&
            source.lease_worker_id === null && source.lease_until === 0) {
          return { recorded: false, replay: true, eventId, leaseGeneration };
        }
        return {
          recorded: false,
          blocked: true,
          reason: existing.lease_generation !== leaseGeneration ||
            source.lease_generation !== existing.lease_generation
            ? "OUTBOX_RECEIPT_GENERATION_MISMATCH"
            : "OUTBOX_RECEIPT_STATE_INCONSISTENT",
        };
      }

      if (source.status !== "IN_PROGRESS" || source.lease_worker_id === null ||
          source.lease_generation !== leaseGeneration || source.lease_until <= now) {
        return { recorded: false, blocked: true, reason: "OUTBOX_LEASE_FENCE_MISMATCH" };
      }

      if (eventType === "task.created" || eventType === "task.transitioned") {
        const receiptPayload = parseJson(source.payload_json, "outbox receipt payload");
        if (!Number.isSafeInteger(receiptPayload?.version) || receiptPayload.version < 1) {
          return { recorded: false, blocked: true, reason: "OUTBOX_TASK_VERSION_REQUIRED" };
        }
        const currentTask = sql.exec(
          "SELECT state, version FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, source.tenant_id, source.project_id,
        ).toArray()[0];
        if (!currentTask || currentTask.version !== receiptPayload.version ||
            currentTask.state === "CANCELLED" || currentTask.state === "QUARANTINED") {
          return { recorded: false, blocked: true, reason: "TASK_VERSION_FENCED" };
        }
      }

      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        eventId, eventType, schemaVersion, envelopeSha256, consumerId, now, leaseGeneration,
        source.tenant_id, source.project_id,
      );
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'COMPLETED', lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status = 'IN_PROGRESS' AND lease_generation = ? AND lease_until > ?",
        now, eventId, leaseGeneration, now,
      );
      const completed = sql.exec(
        "SELECT status, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (!completed || completed.status !== "COMPLETED" || completed.lease_worker_id !== null ||
          completed.lease_generation !== leaseGeneration || completed.lease_until !== 0) {
        throw fail("Outbox receipt settlement verification failed; transaction rolled back.", "OUTBOX_RECEIPT_SETTLEMENT_FAILED");
      }
      return { recorded: true, completed: true, eventId, leaseGeneration };
    });
  }

  async recordOutboxDeadLetter({
    queueName, messageId, messageAttempts, messageTimestamp, body,
    bodySha256, archiverId, workerAssertion, now,
  } = {}) {
    identifier(queueName, "queueName");
    identifier(messageId, "messageId");
    if (!Number.isSafeInteger(messageAttempts) || messageAttempts < 1 || messageAttempts > 100) {
      throw fail("messageAttempts must be an integer between 1 and 100.");
    }
    timestamp(messageTimestamp, "messageTimestamp");
    timestamp(now);
    if (archiverId !== "orchestrator-outbox-dlq-archiver") {
      return { recorded: false, reason: "INVALID_DEAD_LETTER_ARCHIVER" };
    }
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: archiverId, role: "consumer", operation: "recordOutboxDeadLetter", nowMs: now,
      });
    } catch {
      return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    // Authenticate the archiver before inspecting untrusted payload content.
    // Consume its one-time assertion even when the authenticated body is rejected.
    let bodyJson;
    let bodyRejectionReason = null;
    let bodyHashMatches = false;
    try {
      bodyJson = serializeBounded(body, "dead-letter body");
      hash(bodySha256, "bodySha256");
      const expectedSha256 = await sha256Canonical({
        queueName, messageId, messageAttempts, messageTimestamp, body: JSON.parse(bodyJson),
      });
      bodyHashMatches = expectedSha256 === bodySha256;
      if (!bodyHashMatches) {
        bodyRejectionReason = "DEAD_LETTER_HASH_MISMATCH";
      }
    } catch (error) {
      bodyRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_DEAD_LETTER";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (bodyRejectionReason) {
        return { recorded: false, reason: bodyRejectionReason };
      }
      const existing = sql.exec(
        "SELECT * FROM orchestrator_outbox_dead_letters WHERE source_queue = ? AND message_id = ?",
        queueName, messageId,
      ).toArray()[0];
      if (existing) {
        if (existing.message_attempts === messageAttempts &&
            existing.message_timestamp === messageTimestamp &&
            existing.body_sha256 === bodySha256 && existing.body_json === bodyJson) {
          return { recorded: false, replay: true, messageId };
        }
        return { recorded: false, conflict: true, reason: "DEAD_LETTER_MESSAGE_ID_CONFLICT" };
      }
      sql.exec(
        "INSERT INTO orchestrator_outbox_dead_letters (source_queue, message_id, message_attempts, message_timestamp, body_sha256, body_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        queueName, messageId, messageAttempts, messageTimestamp, bodySha256, bodyJson, now,
      );
      return { recorded: true, messageId };
    });
  }


  lookupOwnerCommandReceipt(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { found: false, reason: "INVALID_OWNER_RECEIPT_LOOKUP" };
    }
    try {
      const deliveryId = identifier(input.deliveryId, "deliveryId");
      const commentId = identifier(input.commentId, "commentId");
      const bodySha256 = hash(input.bodySha256, "bodySha256");
      const commandHash = hash(input.commandHash, "commandHash");
      const rows = this.ctx.storage.sql.exec(
        "SELECT delivery_id, comment_id, body_sha256, command_hash, result_json FROM orchestrator_owner_command_receipts WHERE delivery_id = ? OR comment_id = ?",
        deliveryId, commentId,
      ).toArray();
      if (rows.length === 0) return { found: false };
      if (rows.length !== 1) return { found: true, conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
      const row = rows[0];
      if ((row.delivery_id === deliveryId || row.comment_id === commentId) &&
          row.body_sha256 === bodySha256 && row.command_hash === commandHash) {
        return {
          found: true,
          replay: true,
          result: parseJson(row.result_json, "Owner command receipt"),
        };
      }
      return { found: true, conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
    } catch {
      return { found: false, reason: "LEDGER_TRANSACTION_FAILED" };
    }
  }

  async executeOwnerCommand(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { applied: false, reason: "INVALID_OWNER_COMMAND" };
    }
    let { assertion, assertionContext, command, bodySha256, provenance, now } = input;
    try {
      timestamp(now);
      if (!command || typeof command !== "object" || Array.isArray(command) ||
          Object.keys(command).sort().join(",") !== "eventId,operation,reason,taskId" ||
          !["cancel", "quarantine", "release"].includes(command.operation)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      identifier(command.taskId, "taskId");
      identifier(command.eventId, "eventId");
      if (command.eventId.length > 140 || typeof command.reason !== "string" ||
          command.reason.length < 1 || command.reason.length > 240 ||
          command.reason.trim() !== command.reason ||
          /[\u0000-\u001f\u007f]/.test(command.reason) ||
          /\b(?:secret|token|password|credential|api[_-]?key|private[_-]?key)\b\s*[:=]/i.test(command.reason)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      hash(bodySha256, "bodySha256");
      if (!provenance || typeof provenance !== "object" || Array.isArray(provenance) ||
          provenance.eventName !== "issue_comment.created" ||
          provenance.repository !== this.env?.GITHUB_WEBHOOK_REPOSITORY ||
          typeof provenance.repository !== "string" ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(provenance.repository) ||
          !Number.isSafeInteger(provenance.issueNumber) || provenance.issueNumber < 1) {
        return { applied: false, reason: "INVALID_OWNER_PROVENANCE" };
      }
      timestamp(provenance.commentCreatedAt, "commentCreatedAt");
      if (!assertionContext || typeof assertionContext !== "object" || Array.isArray(assertionContext)) {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      const context = {
        actorId: assertionContext.actorId,
        repositoryId: assertionContext.repositoryId,
        taskId: command.taskId,
        operation: command.operation,
        deliveryId: assertionContext.deliveryId,
        commentId: assertionContext.commentId,
        commandHash: await sha256Canonical({ eventId: command.eventId, operation: command.operation, reason: command.reason, taskId: command.taskId }),
      };
      if (assertionContext.commandHash !== context.commandHash ||
          context.repositoryId !== Number(this.env?.GITHUB_WEBHOOK_REPOSITORY_ID) ||
          context.actorId !== String(this.env?.GITHUB_WEBHOOK_OWNER_ID ?? "") ||
          typeof context.deliveryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(context.deliveryId) ||
          typeof context.commentId !== "string" || !/^[0-9]{1,20}$/.test(context.commentId)) {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      let verified = await verifyOwnerAssertion(
        this.env?.LEDGER_OWNER_ASSERTION_KEYS,
        assertion,
        { ...context, nowMs: now },
      );
      const assertionHash = await sha256Canonical({ assertion });
      const sql = this.ctx.storage.sql;
      const eventType = {
        cancel: "OWNER_TASK_CANCELLED",
        quarantine: "OWNER_TASK_QUARANTINED",
        release: "OWNER_TASK_RELEASED",
      }[command.operation];
      const nextState = {
        cancel: "CANCELLED",
        quarantine: "QUARANTINED",
        release: "VALIDATING",
      }[command.operation];

      for (let attempt = 0; attempt < 3; attempt += 1) {
        // Only a cryptographically verified Owner assertion may move this clock.
        const effectiveNowMs = this.ctx.storage.transactionSync(
          () => advanceLedgerClock(sql, now, "owner"),
        );
        if (effectiveNowMs === null) {
          return { applied: false, reason: "LEDGER_CLOCK_ROLLBACK" };
        }
        now = effectiveNowMs;
        try {
          verified = await verifyOwnerAssertion(
            this.env?.LEDGER_OWNER_ASSERTION_KEYS,
            assertion,
            { ...context, nowMs: now },
          );
        } catch {
          return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
        }
        const taskRow = sql.exec("SELECT * FROM orchestrator_tasks WHERE task_id = ?", command.taskId).toArray()[0] ?? null;
        const currentTask = taskFromRow(taskRow);
        const taskTenantId = taskRow?.tenant_id ?? "__legacy__";
        const taskProjectId = taskRow?.project_id ?? "__legacy__";
        const auditHead = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", taskTenantId, taskProjectId).toArray()[0];
        const previousHash = auditHead?.event_hash ?? null;
        // Expected state/version are derived from this trusted Durable Object
        // snapshot. Never accept caller-supplied CAS fields for privileged actions.
        const expectedVersion = currentTask?.version ?? null;
        const expectedState = currentTask?.state ?? null;
        const transitionAllowed = currentTask && (
          command.operation === "release"
            ? currentTask.state === "QUARANTINED"
            : !["COMPLETED", "FAILED", "CANCELLED"].includes(currentTask.state) &&
              (command.operation !== "quarantine" || currentTask.state !== "QUARANTINED")
        );
        const taskHasAdmissionReceipt = taskRow
          ? hasTaskAdmissionReceipt(sql, {
              taskId: command.taskId, tenantId: taskTenantId, projectId: taskProjectId,
            })
          : false;
        const conflictReason = !currentTask ? "TASK_NOT_FOUND"
          : !transitionAllowed ? "ILLEGAL_OWNER_TRANSITION"
          : command.operation === "release" && !taskHasAdmissionReceipt ? "TASK_ADMISSION_REQUIRED"
          : null;
        const resultingTask = conflictReason ? null : {
          ...currentTask,
          state: nextState,
          version: currentTask.version + 1,
          updatedAt: now,
        };
        const auditEventId = conflictReason
          ? "owner-rejected-" + command.eventId
          : "owner-" + command.eventId;
        const auditType = conflictReason ? "OWNER_COMMAND_REJECTED" : eventType;
        const auditDetails = conflictReason ? {
          taskId: command.taskId,
          operation: command.operation,
          expectedVersion,
          currentVersion: currentTask?.version ?? null,
          expectedState,
          currentState: currentTask?.state ?? null,
          actorId: context.actorId,
          repositoryId: context.repositoryId,
          deliveryId: context.deliveryId,
          commentId: context.commentId,
          commandHash: context.commandHash,
          repository: provenance.repository,
          issueNumber: provenance.issueNumber,
          eventName: provenance.eventName,
          commentCreatedAt: provenance.commentCreatedAt,
          fromState: currentTask?.state ?? null,
          toState: null,
          reason: conflictReason,
        } : {
          taskId: command.taskId,
          operation: command.operation,
          expectedVersion,
          expectedState,
          resultingVersion: resultingTask.version,
          resultingState: resultingTask.state,
          actorId: context.actorId,
          repositoryId: context.repositoryId,
          deliveryId: context.deliveryId,
          commentId: context.commentId,
          commandHash: context.commandHash,
          repository: provenance.repository,
          issueNumber: provenance.issueNumber,
          eventName: provenance.eventName,
          commentCreatedAt: provenance.commentCreatedAt,
          fromState: currentTask.state,
          toState: resultingTask.state,
          reason: command.reason,
        };
        const detailsJson = serializeBounded(auditDetails, "Owner audit details");
        const eventHash = await sha256Canonical({
          eventId: auditEventId,
          taskId: command.taskId,
          actorId: context.actorId,
          actorRole: "owner",
          eventType: auditType,
          details: auditDetails,
          occurredAt: now,
          previousHash,
        });
        const successResult = conflictReason
          ? { applied: false, conflict: true, reason: conflictReason }
          : {
              applied: true,
              operation: command.operation,
              task: { taskId: resultingTask.taskId, state: resultingTask.state, version: resultingTask.version },
            };
        const resultJson = serializeBounded(successResult, "Owner command result");
        const transactionResult = this.ctx.storage.transactionSync(() => {
          // Recheck inside the state-mutation transaction to close a race with
          // another Owner command advancing the clock during async hashing.
          const transactionNow = advanceLedgerClock(sql, now, "owner");
          if (transactionNow === null) return { clockRollback: true };
          if (transactionNow !== now) return { retry: true, now: transactionNow };
          const priorReceipt = sql.exec(
            "SELECT * FROM orchestrator_owner_command_receipts WHERE delivery_id = ? OR comment_id = ?",
            context.deliveryId, context.commentId,
          ).toArray()[0];
          if (priorReceipt) {
            if ((priorReceipt.delivery_id === context.deliveryId ||
                 priorReceipt.comment_id === context.commentId) &&
                priorReceipt.body_sha256 === bodySha256 &&
                priorReceipt.command_hash === context.commandHash) {
              return { replay: true, result: parseJson(priorReceipt.result_json, "Owner command receipt") };
            }
            return { conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
          }
          const currentAuditHead = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", taskTenantId, taskProjectId).toArray()[0];
          if ((currentAuditHead?.event_hash ?? null) !== previousHash) return { retry: true };
          const currentRow = sql.exec(
            "SELECT state, version FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            command.taskId, taskTenantId, taskProjectId,
          ).toArray()[0] ?? null;
          if ((currentRow?.version ?? null) !== (taskRow?.version ?? null) ||
              (currentRow?.state ?? null) !== (taskRow?.state ?? null)) return { retry: true };
          const claimedDelivery = sql.exec(
            "SELECT * FROM orchestrator_github_webhook_deliveries WHERE delivery_id = ?",
            context.deliveryId,
          ).toArray()[0];
          if (claimedDelivery) return { conflict: true, reason: "DELIVERY_ALREADY_CLAIMED" };
          const consumed = sql.exec(
            "SELECT jti FROM orchestrator_owner_consumed_assertions WHERE jti = ?",
            verified.jti,
          ).toArray()[0];
          if (consumed) return { conflict: true, reason: "OWNER_ASSERTION_REPLAY" };
          sql.exec(
            "INSERT INTO orchestrator_owner_consumed_assertions (jti, assertion_hash, repository_id, actor_id, task_id, operation, delivery_id, comment_id, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            verified.jti, assertionHash, context.repositoryId, context.actorId, command.taskId,
            command.operation, context.deliveryId, context.commentId, verified.exp, Math.floor(now / 1000),
          );
          const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
          sql.exec(
            "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, 'issue_comment', ?, ?)",
            context.deliveryId, bodySha256, now, expiresAt,
          );
          if (!conflictReason) {
            sql.exec(
              "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = ?",
              resultingTask.state, resultingTask.version, serializeBounded(resultingTask, "task"),
              now, command.taskId, taskTenantId, taskProjectId, expectedVersion, expectedState,
            );
            const lease = sql.exec(
              "SELECT lease_generation FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
              command.taskId, taskTenantId, taskProjectId,
            ).toArray()[0];
            const nextGeneration = (lease?.lease_generation ?? 0) + 1;
            if (lease) {
              sql.exec(
                "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_generation = ?, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
                nextGeneration, now, command.taskId, taskTenantId, taskProjectId,
              );
            } else {
              sql.exec(
                "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, NULL, ?, 0, ?, ?, ?)",
                command.taskId, nextGeneration, now, taskTenantId, taskProjectId,
              );
            }
            syncClaimCandidateInTransaction(sql, command.taskId);
            if (command.operation === "release") {
              const releaseEventId = "owner-release-" + command.eventId;
              const releasePayload = {
                taskId: command.taskId,
                version: resultingTask.version,
                from: currentTask.state,
                to: resultingTask.state,
                ownerCommandId: command.eventId,
                ownerCommentId: context.commentId,
              };
              const queued = enqueueOutboxInTransaction(sql, {
                eventId: releaseEventId,
                idempotencyKey: tenantProjectIdempotencyKey(taskTenantId, taskProjectId, releaseEventId),
                tenantId: taskTenantId,
                projectId: taskProjectId,
                taskId: command.taskId,
                eventType: "task.transitioned",
                payloadJson: serializeBounded(releasePayload, "Owner release outbox payload"),
                now,
              });
              if (queued.conflict || !queued.event) {
                throw new Error("Owner release outbox enqueue failed.");
              }
            }
            if (command.operation === "cancel" || command.operation === "quarantine") {
              const reasonCode = command.operation === "cancel" ? "OWNER_CANCELLED" : "OWNER_QUARANTINED";
              sql.exec(
                "UPDATE orchestrator_outbox_events SET retry_state = 'DEAD_LETTER', last_error_code = ?, dead_lettered_at = ?, lease_worker_id = NULL, lease_generation = lease_generation + 1, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND status IN ('PENDING','IN_PROGRESS') AND retry_state != 'DEAD_LETTER'",
                reasonCode, now, now, command.taskId, taskTenantId, taskProjectId,
              );
            }
          }
          sql.exec(
            "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?)",
            auditEventId, command.taskId, context.actorId, auditType, detailsJson, previousHash, eventHash, now,
            taskTenantId, taskProjectId,
          );
          const storedResult = serializeBounded(successResult, "Owner command result");
          sql.exec(
            "INSERT INTO orchestrator_owner_command_receipts (delivery_id, comment_id, body_sha256, command_hash, assertion_jti, task_id, operation, repository, issue_number, comment_created_at, result_json, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            context.deliveryId, context.commentId, bodySha256, context.commandHash, verified.jti,
            command.taskId, command.operation, provenance.repository, provenance.issueNumber,
            provenance.commentCreatedAt, storedResult, now, taskTenantId, taskProjectId,
          );
          return { replay: false, result: successResult };
        });
        if (transactionResult.clockRollback) return { applied: false, reason: "LEDGER_CLOCK_ROLLBACK" };
        if (transactionResult.retry) {
          if (Number.isSafeInteger(transactionResult.now)) now = transactionResult.now;
          continue;
        }
        if (transactionResult.conflict) return { applied: false, conflict: true, reason: transactionResult.reason };
        return { ...transactionResult.result, ...(transactionResult.replay ? { replay: true } : {}) };
      }
      return { applied: false, reason: "AUDIT_CHAIN_CONTENTION" };
    } catch (error) {
      if (error?.code === "OWNER_ASSERTION_REJECTED") {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      if (["INVALID_INPUT", "RECORD_TOO_LARGE"].includes(error?.code)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      // Durable Object storage errors roll back transactionSync. Return only a
      // bounded failure code; never expose SQL details or stack traces to callers.
      return { applied: false, reason: "LEDGER_TRANSACTION_FAILED" };
    }
  }

  auditFromRow(row) {
    if (!row) return null;
    return {
      eventId: row.event_id,
      taskId: row.task_id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      actorId: row.actor_id,
      actorRole: row.actor_role,
      eventType: row.event_type,
      details: parseJson(row.details_json, "audit details"),
      previousHash: row.previous_hash,
      eventHash: row.event_hash,
      createdAt: row.created_at,
    };
  }

  async appendAuditEvent({ eventId, taskId, tenantId, projectId, actor, workerId, workerAssertion, eventType, details, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { appended: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(eventId, "eventId");
    identifier(taskId, "taskId");
    if (typeof workerId !== "string" || workerId.length === 0) {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    identifier(workerId, "workerId");
    identifier(eventType, "eventType");
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "appendAuditEvent", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    if (!actor || typeof actor !== "object" || actor.id !== verifiedAssertion.subject || actor.role !== verifiedAssertion.role) {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    const actorId = verifiedAssertion.subject;
    const actorRole = verifiedAssertion.role;
    let detailsJson;
    let detailsRejectionReason = null;
    try {
      detailsJson = serializeBounded(details, "audit details");
    } catch (error) {
      detailsRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_AUDIT_DETAILS";
    }
    const sql = this.ctx.storage.sql;
    if (detailsRejectionReason) {
      const consumed = this.ctx.storage.transactionSync(() => consumeWorkerAssertion(sql, verifiedAssertion, now));
      if (!consumed) return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
      return { appended: false, reason: detailsRejectionReason };
    }
    if (!sql.exec(
      "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0]) {
      return { appended: false, reason: "TASK_NOT_FOUND" };
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = sql.exec(
        "SELECT * FROM orchestrator_audit_events WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        eventId, tenantId, projectId,
      ).toArray()[0];
      if (existing) {
        const consumed = this.ctx.storage.transactionSync(() => consumeWorkerAssertion(sql, verifiedAssertion, now));
        if (!consumed) return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
        if (existing.task_id === taskId && existing.actor_id === actorId &&
            existing.actor_role === actorRole && existing.event_type === eventType &&
            existing.details_json === detailsJson && existing.created_at === now) {
          return { appended: false, replay: true, event: this.auditFromRow(existing) };
        }
        return { appended: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
      }
      const previous = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", tenantId, projectId).toArray()[0];
      const previousHash = previous?.event_hash ?? null;
      const eventHash = await sha256Canonical({
        eventId, taskId, actorId, actorRole, eventType, details: JSON.parse(detailsJson), occurredAt: now, previousHash,
      });
      const inserted = this.ctx.storage.transactionSync(() => {
        const latest = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", tenantId, projectId).toArray()[0];
        if ((latest?.event_hash ?? null) !== previousHash) return "retry";
        // event_id remains globally unique for backward compatibility. Keep
        // the collision response opaque and deterministic across tenant scopes.
        const duplicate = sql.exec(
          "SELECT event_id FROM orchestrator_audit_events WHERE event_id = ?",
          eventId,
        ).toArray()[0];
        if (duplicate) return "conflict";
        if (!consumeWorkerAssertion(sql, verifiedAssertion, now)) return "replay";
        sql.exec(
          "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          eventId, taskId, actorId, actorRole, eventType, detailsJson, previousHash, eventHash, now, tenantId, projectId,
        );
        return "inserted";
      });
      if (inserted === "replay") return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
      if (inserted === "conflict") return { appended: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
      if (inserted === "retry") continue;
      return { appended: true, event: {
        eventId, taskId, actorId, actorRole, eventType, details: JSON.parse(detailsJson),
        previousHash, eventHash, createdAt: now,
      } };
    }
    throw fail("Audit chain changed too frequently; retry the append.", "AUDIT_CHAIN_CONTENTION");
  }
}
