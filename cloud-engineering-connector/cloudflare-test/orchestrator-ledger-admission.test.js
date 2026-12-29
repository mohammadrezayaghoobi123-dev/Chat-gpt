import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion, createOrchestratorWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";
import {
  admissionTextDigest,
  decodeTaskAdmissionGrantClaims,
  taskAdmissionGrantDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../orchestrator-admission.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";

const WORKER_KEYS = JSON.stringify({ test: "f".repeat(64) });

async function makeAdmissionFixture({ suffix = crypto.randomUUID(), taskId, tenantId, projectId,
  idempotencyKey, inputHash, admissionId, jti, action = "task.create", resourceDigest,
  registryLinkageDigest, legacyPlatformAdmission = false, state = "SCHEDULED" } = {}) {
  const now = Date.now();
  const issuedAt = Math.floor(now / 1000);
  const privateKeyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", privateKeyPair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", privateKeyPair.publicKey);
  // Chromium/Node implementations may include a non-standard EdDSA JWK alg label.
  // The protocol fixes Ed25519 through the WebCrypto algorithm parameter, so
  // omit the optional JWK alg member rather than accepting an ambiguous alias.
  delete privateJwk.alg;
  delete publicJwk.alg;
  // Defensive normalization: the public JWK export in this Workers runtime
  // includes a private-member property; never place it in a verifier key ring.
  delete publicJwk.d;
  const privateKeys = JSON.stringify({ test: privateJwk });
  const publicKeys = JSON.stringify({ test: publicJwk });
  const runtimePair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const runtimePrivateJwk = await crypto.subtle.exportKey("jwk", runtimePair.privateKey);
  const runtimePublicJwk = await crypto.subtle.exportKey("jwk", runtimePair.publicKey);
  delete runtimePublicJwk.d;
  const runtimePrivateKeys = JSON.stringify({ runtime: runtimePrivateJwk });
  const runtimePublicKeys = JSON.stringify({ runtime: runtimePublicJwk });
  const task = {
    taskId: taskId ?? "task-admission-" + suffix,
    tenantId: tenantId ?? "tenant-admission-" + suffix,
    projectId: projectId ?? "project-admission-" + suffix,
    state,
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "worker-admission-" + suffix,
    agentRound: 0,
  };
  const idempotency = idempotencyKey ?? "idempotency-admission-" + suffix;
  const hash = inputHash ?? "a".repeat(64);
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKeyDigest = await admissionTextDigest(idempotency);
  const claims = {
    principalId: "principal-admission-" + suffix,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash: hash,
    membershipId: "membership-admission-" + suffix,
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-decision-" + suffix,
    ...(action ? { action, resourceDigest: resourceDigest ?? taskDigest } : {}),
    ...(!legacyPlatformAdmission ? { admissionMode: "scheduler_registry" } : {}),
    ...(registryLinkageDigest !== undefined ? { registryLinkageDigest } : {}),
    admissionId: admissionId ?? "admission-" + suffix,
    signerKeysetVersion: 1,
    jti: jti ?? "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 60,
  };
  const proofs = await createPlatformAdmissionProofFixture(claims, now);
  const grant = await createTaskAdmissionGrant(privateKeys, "test", claims, proofs);
  return {
    now,
    task,
    idempotencyKey: idempotency,
    inputHash: hash,
    publicKeys,
    privateKeys,
    runtimePrivateKeys,
    runtimePublicKeys,
    keyPolicy: { keysetVersion: 1, keyStatusSet: { test: { status: "active" } } },
    grant,
    claims,
    proofs,
    digest: await taskAdmissionGrantDigest(grant),
  };
}

async function workerAssertion(now) {
  return createScheduledWorkerAssertion(WORKER_KEYS, "test", {
    subject: "orchestrator-runtime",
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function prepareRealDirectoryReservation({ tenantId, projectId, taskId, admissionId, suffix }) {
  const directory = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  const reservationKeys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const reservationPublic = await crypto.subtle.exportKey("jwk", reservationKeys.publicKey);
  const reservationPrivate = await crypto.subtle.exportKey("jwk", reservationKeys.privateKey);
  const reservationPublicJwk = {
    kty: "OKP", crv: "Ed25519", x: reservationPublic.x, ext: true, key_ops: ["verify"],
  };
  const reservationPrivateJwk = {
    kty: "OKP", crv: "Ed25519", x: reservationPrivate.x, d: reservationPrivate.d,
    ext: true, key_ops: ["sign"],
  };
  const permitKeys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const permitPublicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", permitKeys.publicKey));
  const permitPublicSet = JSON.stringify({ registryA: encodeBase64Url(permitPublicRaw) });
  const operationPayload = {
    tenantId, projectId, taskId, operationType: "execution_start",
    schedulerNamespace: "scheduler-" + suffix, scheduledWindow: "window-" + suffix,
  };
  const requestDigest = await sha256Canonical(operationPayload);
  const identity = {
    environment: "staging", tenantId, operationType: operationPayload.operationType,
    schedulerNamespace: operationPayload.schedulerNamespace, scheduledWindow: operationPayload.scheduledWindow,
  };
  const identityDigest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(JSON.stringify(identity)),
  ));
  const operationId = "op-" + Array.from(identityDigest, byte => byte.toString(16).padStart(2, "0")).join("");
  const nowMs = Date.now();
  const issuedAt = Math.floor(nowMs / 1000);
  const permitClaims = {
    v: 1, iss: "tenant-registry", aud: "tenant-directory",
    purpose: "tenant-registry-operation", op: "acceptRegistryOperation", env: "staging",
    tenantId, projectId, taskId, operationType: operationPayload.operationType,
    schedulerNamespace: operationPayload.schedulerNamespace, scheduledWindow: operationPayload.scheduledWindow,
    operationId, permitId: "permit-" + suffix, attemptNumber: 1, tenantRevision: 1,
    pauseEpoch: 0, policyVersion: "policy-v1", permitKeyPolicyRevision: 1,
    requestDigest, iat: issuedAt, exp: issuedAt + 30, jti: "trp-jti-" + suffix,
  };
  const permitPayload = encodeBase64Url(new TextEncoder().encode(canonicalJson(permitClaims)));
  const permitSigningInput = "trp1.registryA." + permitPayload;
  const permitSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, permitKeys.privateKey, new TextEncoder().encode(permitSigningInput),
  ));
  await runInDurableObject(directory, instance => {
    instance.env.TENANT_DIRECTORY_ENVIRONMENT = "staging";
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS = permitPublicSet;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY = JSON.stringify({
      revision: 1, activeKid: "registryA", verifyOnlyUntil: {},
    });
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS =
      JSON.stringify({ registryA: reservationPublicJwk });
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS =
      JSON.stringify({ registryA: { status: "active" } });
  });
  const accepted = await directory.acceptRegistryOperation({
    permit: permitSigningInput + "." + encodeBase64Url(permitSignature),
    operationPayload,
  });
  const claimRequestId = "claim-" + suffix;
  const leaseMs = 120_000;
  const claimAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
    subject: "orchestrator-ledger",
    operation: "claimRegistryOperationOutbox",
    tenantId, projectId, taskId, operationId, attemptNumber: 1,
    environment: "staging", outboxId: accepted.outboxId,
    claimRequestId, requestDigest, leaseMs, nowMs: Date.now(),
  });
  const claim = await directory.claimRegistryOperationOutbox({
    tenantId, environment: "staging", operationId, attemptNumber: 1,
    outboxId: accepted.outboxId, claimRequestId, requestDigest, leaseMs,
    assertion: claimAssertion,
  });
  expect(claim.claimed).toBe(true);
  const claimAssertionJti = await runInDurableObject(directory, instance =>
    instance.ctx.storage.sql.exec(
      "SELECT claim_assertion_jti FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      accepted.outboxId,
    ).toArray()[0].claim_assertion_jti);
  const claimPrincipal = "orchestrator-ledger";
  const claimGeneration = claim.claimGeneration;
  const claimLeaseUntil = claim.leaseUntil;
  const registryAcceptanceReceiptDigest = "a".repeat(64);
  const linkage = {
    admissionId, attemptNumber: 1, claimAssertionJti, claimGeneration, claimLeaseUntil,
    claimPrincipal, claimRequestId, environment: "staging", linkageVersion: 1,
    operationId, outboxId: accepted.outboxId, projectId,
    registryAcceptanceReceiptDigest, registryOperationDigest: requestDigest, taskId, tenantId,
  };
  const registryLinkageDigest = await sha256Canonical(linkage);
  const signedLinkage = { ...linkage };
  delete signedLinkage.linkageVersion;
  const reservationIssuedAt = Math.floor(Date.now() / 1000);
  const reservationClaims = {
    v: 1, iss: "platform-admission-directory-signer", aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer", operation: "reserveRegistryAdmission",
    ...signedLinkage, jti: "reservation-jti-" + suffix, iat: reservationIssuedAt,
    exp: reservationIssuedAt + 20,
    registryLinkageDigest,
  };
  const reservationAssertion = await createRegistryAdmissionReservationAssertion(
    reservationPrivateJwk, "registryA", reservationClaims,
  );
  const reserved = await directory.reserveRegistryAdmission({
    admissionId, assertion: reservationAssertion, attemptNumber: 1,
    operationId, outboxId: accepted.outboxId, tenantId,
  });
  expect(reserved.reserved).toBe(true);
  return { registryLinkageDigest, operationId, outboxId: accepted.outboxId, requestDigest };
}



function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function createTask(instance, fixture, overrides = {}) {
  const now = overrides.now ?? Date.now();
  if (!overrides.withoutKeyPolicy) {
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(
      overrides.keyPolicy ?? fixture.keyPolicy,
    );
  }
  instance.env.ORCHESTRATOR_LEDGER_RUNTIME_ASSERTION_PUBLIC_KEYS = fixture.runtimePublicKeys;
  const task = overrides.task ?? fixture.task;
  const orchestratorAssertion = overrides.orchestratorAssertion ?? await createOrchestratorWorkerAssertion(
    fixture.runtimePrivateKeys, "runtime", {
      subject: "orchestrator-runtime",
      operation: "createScheduledTask",
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: "scheduler-caller-jti-" + crypto.randomUUID(),
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      nowMs: now,
    },
  );
  return instance.createTask({
    task,
    idempotencyKey: overrides.idempotencyKey ?? fixture.idempotencyKey,
    inputHash: overrides.inputHash ?? fixture.inputHash,
    now,
    workerId: "orchestrator-runtime",
    workerAssertion: overrides.workerAssertion ?? await workerAssertion(now),
    orchestratorAssertion,
    schedulerAssertion: overrides.schedulerAssertion ?? fixture.proofs.schedulerAssertion,
    directoryReceipt: overrides.directoryReceipt ?? fixture.proofs.directoryReceipt,
    ...(overrides.withoutGrant ? {} : { admissionGrant: overrides.grant ?? fixture.grant }),
  });
}


function insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now }) {
  const task = {
    taskId, tenantId, projectId, state: "SCHEDULED", version: 1,
    createdAt: now, updatedAt: now, executorId: workerId, agentRound: 0,
  };
  const sql = instance.ctx.storage.sql;
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    taskId, "legacy-idempotency-" + taskId, "f".repeat(64), task.state, task.version,
    JSON.stringify(task), task.createdAt, task.updatedAt, tenantId, projectId,
  );
  sql.exec(
    "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?)",
    taskId, workerId, now, tenantId, projectId,
  );
  return task;
}

function tableCount(instance, table) {
  return Number(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM " + table).one().count);
}

function expectAdmissionRejectedWithoutPersistence(instance, result, reason, additionalTables = []) {
  expect(result).toEqual({ created: false, reason });
  for (const table of [
    "orchestrator_tasks",
    "orchestrator_task_admission_receipts",
    ...additionalTables,
  ]) expect(tableCount(instance, table)).toBe(0);
}

async function createTaskWithAdmission(instance, fixture) {
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
  const created = await createTask(instance, fixture);
  expect(created.created).toBe(true);
  return created;
}


async function createTaskWithExecutionLease(instance, fixture) {
  await createTaskWithAdmission(instance, fixture);
  const sql = instance.ctx.storage.sql;
  const workerId = fixture.task.executorId;
  const now = Math.max(Date.now(), fixture.task.updatedAt + 1);
  const leaseUntil = now + 60_000;
  sql.exec(
    "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) " +
    "VALUES (?, ?, 1, ?, ?, ?, ?)",
    fixture.task.taskId, workerId, leaseUntil, now, fixture.task.tenantId, fixture.task.projectId,
  );
  return { sql, workerId, now, leaseUntil };
}

function createTaskTransitionAssertion(fixture, workerId, now, operation = "transitionTask") {
  return createAgentWorkerAssertion(WORKER_KEYS, "test", {
    subject: workerId,
    operation,
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
    nowMs: now,
  });
}

async function historicalRegistryProofFor(instance, fixture) {
  return instance.getHistoricalRegistryAdmissionProof({
    taskId: fixture.task.taskId,
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
  });
}

function expectInvalidHistoricalRegistryProof(receipt, reason) {
  expect(receipt).toMatchObject({
    found: true,
    valid: false,
    terminal: false,
    reason,
  });
}

async function makeHistoricalReservationFixture(fixture, {
  suffix = "terminal-proof",
  registryLinkageDigest = "d".repeat(64),
} = {}) {
  const reservationAssertion = "tdra1.test.payload.signature";
  const assertionBytes = new TextEncoder().encode(reservationAssertion);
  const digestBytes = await crypto.subtle.digest("SHA-256", assertionBytes);
  const reservationDigest = Array.from(new Uint8Array(digestBytes), byte =>
    byte.toString(16).padStart(2, "0")).join("");
  const reservedAt = Date.now();
  return {
    found: true,
    valid: true,
    admissionId: fixture.claims.admissionId,
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
    environment: "staging",
    linkageVersion: 1,
    operationId: "op-" + "e".repeat(64),
    outboxId: "outbox-" + suffix,
    attemptNumber: 1,
    registryOperationDigest: "a".repeat(64),
    registryAcceptanceReceiptDigest: "b".repeat(64),
    registryLinkageDigest,
    claimPrincipal: "orchestrator-ledger",
    claimRequestId: "claim-" + suffix,
    claimGeneration: 1,
    claimAssertionJti: "claim-assertion-" + suffix,
    claimLeaseUntil: reservedAt + 60_000,
    reservationAssertionJti: "reservation-jti-" + suffix,
    reservationKeyId: "test",
    reservationAssertion,
    reservationDigest,
    reservedAt,
  };
}


async function acceptVersionTwoGrant(ledger, newer, newerGrant) {
  return runInDurableObject(ledger, async instance => {
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
    instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = newer.publicKeys;
    const accepted = await createTask(instance, newer, {
      grant: newerGrant,
      keyPolicy: { keysetVersion: 2, keyStatusSet: { test: { status: "active" } } },
    });
    expect(accepted.created).toBe(true);
    const highWater = instance.ctx.storage.sql.exec(
      "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
    ).one();
    expect(highWater.keyset_version).toBe(2);
    expect(highWater.keyset_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    return highWater;
  });
}

async function expectWeakAdmissionKeysetTriggerRejected(triggerName, replacementSql) {
  const ledger = ledgerFor("admission-keyset-forged-" + triggerName + "-" + crypto.randomUUID());
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec(
      "INSERT INTO orchestrator_admission_keyset_high_water (singleton_id, keyset_version, keyset_fingerprint, observed_at) VALUES (1, 1, ?, 1)",
      "a".repeat(64),
    );
    sql.exec("DROP TRIGGER " + triggerName);
    sql.exec(replacementSql);
    expect(instance.ping().ok).toBe(false);
  });
}

describe("OrchestratorLedger atomic Task Admission boundary", () => {
  it("accepts a Grant at the trusted Ledger keyset version before testing a future version", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-version-current-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(fixture.keyPolicy);
      const result = await createTask(instance, fixture);
      expect(result.created).toBe(true);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
    });
  });

  it("commits one hash-chained task.admitted audit event in the same transaction as Task, Receipt, Outbox and assertion JTI", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "atomic-admission-audit" });
    const ledger = ledgerFor("admission-audit-atomic-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture);
      expect(result.created).toBe(true);
      const rows = instance.ctx.storage.sql.exec(
        "SELECT event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id " +
          "FROM orchestrator_audit_events WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        event_id: "task-admitted-" + fixture.digest.slice(0, 40),
        task_id: fixture.task.taskId,
        actor_id: "orchestrator-scheduler",
        actor_role: "scheduler",
        event_type: "task.admitted",
        tenant_id: fixture.task.tenantId,
        project_id: fixture.task.projectId,
      });
      expect(rows[0].event_hash).toMatch(/^[a-f0-9]{64}$/);
      const receiptAuditLink = instance.ctx.storage.sql.exec(
        "SELECT audit_event_id FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one().audit_event_id;
      expect(receiptAuditLink).toBe(rows[0].event_id);
      expect(result.admissionReceipt.auditEventId).toBe(rows[0].event_id);
      expect(JSON.parse(rows[0].details_json)).toMatchObject({
        admissionId: fixture.claims.admissionId,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        grantDigest: fixture.digest,
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(2);
    });
  });

  it("rolls back Task, Receipt, Claim Candidate, Outbox and assertion consumption when the audit insert fails", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "atomic-admission-audit-failure" });
    const ledger = ledgerFor("admission-audit-rollback-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER reject_admission_audit_insert BEFORE INSERT ON orchestrator_audit_events " +
          "BEGIN SELECT RAISE(ABORT, 'forced admission audit failure'); END",
      );
      await expect(createTask(instance, fixture)).rejects.toThrow();
      for (const table of [
        "orchestrator_tasks",
        "orchestrator_task_admission_receipts",
        "orchestrator_claim_candidates",
        "orchestrator_outbox_events",
        "orchestrator_audit_events",
        "orchestrator_consumed_assertions",
        "orchestrator_admission_keyset_high_water",
      ]) expect(tableCount(instance, table)).toBe(0);
    });
  });

  it("binds Registry linkage digest into the immutable Ledger Admission Receipt and task.admitted event", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({ registryLinkageDigest });
    expect(fixture.claims.registryLinkageDigest).toBe(registryLinkageDigest);
    expect(decodeTaskAdmissionGrantClaims(fixture.grant).claims.registryLinkageDigest).toBe(registryLinkageDigest);
    const ledger = ledgerFor("admission-registry-linkage-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture);
      expect(result.created).toBe(true);
      expect(instance.ping().ok).toBe(true);
      expect(instance.ping().storage.admissionReceiptLinkageIntegrity).toBe(true);
      expect(result.admissionReceipt.registryLinkageDigest).toBe(registryLinkageDigest);
      expect(result.outbox.event.payload.registryLinkageDigest).toBe(registryLinkageDigest);
      const row = instance.ctx.storage.sql.exec(
        "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(row.registry_linkage_digest).toBe(registryLinkageDigest);
      expect(instance.ctx.storage.sql.exec(
        "SELECT admission_mode FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one().admission_mode).toBe("scheduler_registry");
      const replay = await createTask(instance, fixture);
      expect(replay.replay).toBe(true);
      expect(replay.admissionReceipt.registryLinkageDigest).toBe(registryLinkageDigest);
    });
  });

  it("rejects Registry linkage digest substitution and downgrade on Task Admission replay", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({
      suffix: "registry-linkage-replay-guard",
      registryLinkageDigest,
    });
    const substitutedClaims = {
      ...fixture.claims,
      registryLinkageDigest: "e".repeat(64),
      jti: "admission-jti-registry-substituted",
    };
    const substitutedProofs = await createPlatformAdmissionProofFixture(substitutedClaims, fixture.now);
    const substitutedGrant = await createTaskAdmissionGrant(
      fixture.privateKeys, "test", substitutedClaims, substitutedProofs,
    );
    const downgradedClaims = { ...fixture.claims, jti: "admission-jti-registry-downgraded" };
    delete downgradedClaims.registryLinkageDigest;
    const downgradedProofs = await createPlatformAdmissionProofFixture(downgradedClaims, fixture.now);
    const downgradedGrant = await createTaskAdmissionGrant(
      fixture.privateKeys, "test", downgradedClaims, downgradedProofs,
    );
    const ledger = ledgerFor("admission-registry-replay-guard-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const substituted = await createTask(instance, fixture, {
        grant: substitutedGrant,
        schedulerAssertion: substitutedProofs.schedulerAssertion,
        directoryReceipt: substitutedProofs.directoryReceipt,
      });
      expect(substituted).toMatchObject({
        created: false,
        conflict: true,
        reason: "TASK_ADMISSION_RECEIPT_MISMATCH",
      });
      const downgraded = await createTask(instance, fixture, {
        grant: downgradedGrant,
        schedulerAssertion: downgradedProofs.schedulerAssertion,
        directoryReceipt: downgradedProofs.directoryReceipt,
      });
      expect(downgraded).toMatchObject({
        created: false,
        conflict: true,
        reason: "TASK_ADMISSION_RECEIPT_MISMATCH",
      });
      const row = instance.ctx.storage.sql.exec(
        "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(row.registry_linkage_digest).toBe(registryLinkageDigest);
    });
  });

  it("does not advance Admission keyset high-water before the Runtime worker assertion is accepted", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "unauthenticated-keyset-high-water" });
    const claims = { ...fixture.claims, signerKeysetVersion: 2 };
    const grant = await createTaskAdmissionGrant(fixture.privateKeys, "test", claims, fixture.proofs);
    const ledger = ledgerFor("unauthenticated-keyset-high-water-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture, {
        grant,
        keyPolicy: { keysetVersion: 2, keyStatusSet: { test: { status: "active" } } },
        workerAssertion: "invalid-runtime-worker-assertion",
      });
      expect(result).toEqual({ created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT keyset_version FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
      ).toArray()).toHaveLength(0);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
    });
  });

  it("persists the admission keyset high-water mark and rejects a lower version after observing a newer keyset", async () => {
    const newer = await makeAdmissionFixture();
    const newerClaims = { ...newer.claims, signerKeysetVersion: 2 };
    const newerGrant = await createTaskAdmissionGrant(
      newer.privateKeys, "test", newerClaims, newer.proofs,
    );
    const older = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-high-water-rollback-" + crypto.randomUUID());
    const acceptedHighWater = await acceptVersionTwoGrant(ledger, newer, newerGrant);
    expect(acceptedHighWater.keyset_version).toBe(2);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = older.publicKeys;
      const rejected = await createTask(instance, older);
      expect(rejected).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
    });
  });

  it("retains the admission keyset high-water mark across Durable Object eviction and reconstruction", async () => {
    const newer = await makeAdmissionFixture();
    const newerClaims = { ...newer.claims, signerKeysetVersion: 2 };
    const newerGrant = await createTaskAdmissionGrant(
      newer.privateKeys, "test", newerClaims, newer.proofs,
    );
    const older = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-high-water-eviction-" + crypto.randomUUID());

    await acceptVersionTwoGrant(ledger, newer, newerGrant);

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = older.publicKeys;
      const rejected = await createTask(instance, older, {
        keyPolicy: { keysetVersion: 1, keyStatusSet: { test: { status: "active" } } },
      });
      expect(rejected).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT keyset_version FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
      ).one().keyset_version).toBe(2);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
    });
  });

  it("rejects a changed admission keyset fingerprint at the same persisted version", async () => {
    const first = await makeAdmissionFixture();
    const second = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-high-water-fingerprint-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = first.publicKeys;
      const accepted = await createTask(instance, first);
      expect(accepted.created).toBe(true);

      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = second.publicKeys;
      const rejected = await createTask(instance, second, {
        keyPolicy: { keysetVersion: 1, keyStatusSet: { test: { status: "active" } } },
      });
      expect(rejected).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT keyset_version FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
      ).one().keyset_version).toBe(1);
    });
  });

  it("serializes concurrent identical admissions into one Task, Receipt, Claim Candidate, Audit event, and Outbox event", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-concurrent-identical-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;

      // The same signed Grant can be retried with a fresh Runtime assertion.
      // Audit identity/time must remain stable even when those assertions have
      // different NumericDate values.
      const results = await Promise.all([
        createTask(instance, fixture, { now: fixture.now }),
        createTask(instance, fixture, { now: fixture.now + 2000 }),
      ]);

      expect(results.filter(result => result.created === true)).toHaveLength(1);
      expect(results.filter(result => result.replay === true)).toHaveLength(1);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      expect(tableCount(instance, "orchestrator_audit_events")).toBe(1);
      expect(Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_type = 'task.admitted'",
      ).one().count)).toBe(1);
      expect(tableCount(instance, "orchestrator_admission_keyset_high_water")).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT keyset_version FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
      ).one().keyset_version).toBe(1);
    });
  });

  it("does not advance the durable keyset high-water mark for an invalid Grant", async () => {
    const fixture = await makeAdmissionFixture();
    const grantParts = fixture.grant.split(".");
    grantParts[3] = (grantParts[3][0] === "A" ? "B" : "A") + grantParts[3].slice(1);
    const invalidGrant = grantParts.join(".");
    const ledger = ledgerFor("admission-keyset-invalid-grant-no-advance-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture, {
        grant: invalidGrant,
        keyPolicy: { keysetVersion: 2, keyStatusSet: { test: { status: "active" } } },
      });
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_INVALID", [
        "orchestrator_admission_keyset_high_water",
      ]);
    });
  });

  it("rejects a Grant whose signer keyset version exceeds the trusted Ledger key policy", async () => {
    const fixture = await makeAdmissionFixture();
    const futureClaims = { ...fixture.claims, signerKeysetVersion: 2 };
    const futureGrant = await createTaskAdmissionGrant(
      fixture.privateKeys, "test", futureClaims, fixture.proofs,
    );
    const ledger = ledgerFor("admission-keyset-version-mismatch-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify({
        keysetVersion: 1,
        keyStatusSet: { test: { status: "active" } },
      });
      const result = await createTask(instance, fixture, { grant: futureGrant });
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_INVALID");
    });
  });

  it("fails closed when the Ledger has no trusted admission keyset policy", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-keyset-policy-missing-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = undefined;
      const result = await createTask(instance, fixture, { withoutKeyPolicy: true });
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_INVALID", [
        "orchestrator_outbox_events",
      ]);
    });
  });

  it("rejects a signed Grant when its proof digests do not match the Scheduler and Directory proofs presented to Ledger", async () => {
    const fixture = await makeAdmissionFixture();
    const unrelatedProofs = await createPlatformAdmissionProofFixture(fixture.claims, fixture.now);
    const mismatchedGrant = await createTaskAdmissionGrant(
      fixture.privateKeys, "test", fixture.claims, unrelatedProofs,
    );
    const ledger = ledgerFor("admission-proof-digest-mismatch-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(fixture.keyPolicy);
      const result = await createTask(instance, fixture, { grant: mismatchedGrant });
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_INVALID", [
        "orchestrator_outbox_events",
        "orchestrator_claim_candidates",
        "orchestrator_consumed_assertions",
      ]);
    });
  });

  it("requires both Scheduler Assertion and TenantDirectory Policy Receipt before signing the final Platform Grant", async () => {
    const fixture = await makeAdmissionFixture();
    const incompleteProofSets = [
      undefined,
      {},
      { schedulerAssertion: "unverified-scheduler-proof" },
      { directoryReceipt: "unverified-directory-receipt" },
    ];
    for (const proofs of incompleteProofSets) {
      await expect(
        createTaskAdmissionGrant(fixture.privateKeys, "test", fixture.claims, proofs),
      ).rejects.toMatchObject({ code: "TASK_ADMISSION_INVALID" });
    }
  });

  it("rejects legacy scheduler Task creation without an Admission Grant before consuming the assertion or writing state", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-required-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const before = {
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      };
      const result = await createTask(instance, fixture, { withoutGrant: true });
      expect(result).toEqual({ created: false, reason: "TASK_ADMISSION_REQUIRED" });
      expect({
        tasks: tableCount(instance, "orchestrator_tasks"),
        receipts: tableCount(instance, "orchestrator_task_admission_receipts"),
        outbox: tableCount(instance, "orchestrator_outbox_events"),
        assertions: tableCount(instance, "orchestrator_consumed_assertions"),
        candidates: tableCount(instance, "orchestrator_claim_candidates"),
      }).toEqual(before);
    });
  });


  it("rejects a historical mode-less Platform Grant for new Task creation without persistence", async () => {
    const legacyRegistryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({
      legacyPlatformAdmission: true,
      registryLinkageDigest: legacyRegistryLinkageDigest,
    });
    expect(decodeTaskAdmissionGrantClaims(fixture.grant).claims.admissionMode).toBeUndefined();
    expect(decodeTaskAdmissionGrantClaims(fixture.grant).claims.registryLinkageDigest)
      .toBe(legacyRegistryLinkageDigest);
    const ledger = ledgerFor("admission-legacy-mode-new-task-denied-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture);
      expectAdmissionRejectedWithoutPersistence(
        instance,
        result,
        "TASK_ADMISSION_MODE_REQUIRED",
        ["orchestrator_outbox_events", "orchestrator_claim_candidates"],
      );
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:orchestrator-runtime",
      ).one().count).toBe(1);
    });
  });

  it("fails closed when the Admission public-key ring is absent without consuming the Scheduler assertion", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-public-key-missing-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      const result = await createTask(instance, fixture);
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_INVALID");
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("verifies the exact signed Task, tenant, project, idempotency, and input hashes before admission", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-substitution-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const mutations = [
        { task: { ...fixture.task, tenantId: "tenant-foreign" } },
        { task: { ...fixture.task, projectId: "project-foreign" } },
        { task: { ...fixture.task, taskId: "task-foreign" } },
        { inputHash: "b".repeat(64) },
        { idempotencyKey: "foreign-idempotency-key" },
      ];
      for (const mutation of mutations) {
        const result = await createTask(instance, fixture, mutation);
        expect(result).toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
      }
      const parts = fixture.grant.split(".");
      parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
      expect(await createTask(instance, fixture, { grant: parts.join(".") }))
        .toMatchObject({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
    });
  });

  it("stores an immutable one-time Admission Receipt with the Task and returns only a verified replay", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-valid-replay-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const first = await createTask(instance, fixture);
      expect(first).toMatchObject({
        created: true,
        admissionReceipt: {
          admissionId: fixture.claims.admissionId,
          jti: fixture.claims.jti,
          taskDigest: fixture.claims.taskDigest,
        },
      });
      expect(first.outbox).toMatchObject({
        enqueued: true,
        event: { eventType: "task.admitted" },
      });
      const replay = await createTask(instance, fixture, { now: Date.now() });
      expect(replay).toMatchObject({
        created: false,
        replay: true,
        admissionReceipt: {
          admissionId: fixture.claims.admissionId,
          jti: fixture.claims.jti,
        },
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(4);

      const receipt = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        fixture.claims.admissionId,
      ).toArray()[0];
      expect(receipt.admission_mode).toBe("scheduler_registry");
      expect(receipt).toMatchObject({
        jti: fixture.claims.jti,
        tenant_id: fixture.task.tenantId,
        project_id: fixture.task.projectId,
        principal_id: fixture.claims.principalId,
        task_digest: fixture.claims.taskDigest,
        idempotency_key_digest: fixture.claims.idempotencyKeyDigest,
        input_hash: fixture.inputHash,
        grant_digest: fixture.digest,
      });
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET grant_digest = ? WHERE admission_id = ?",
        "0".repeat(64), fixture.claims.admissionId,
      )).toThrow();
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        fixture.claims.admissionId,
      )).toThrow();
    });
  });

  it("rejects a Platform JTI already consumed by a historical OIDC admission_jti", async () => {
    const suffix = crypto.randomUUID();
    const sharedJti = "cross-mode-shared-jti-" + suffix;
    const fixture = await makeAdmissionFixture({ suffix: "platform-cross-mode-" + suffix, jti: sharedJti });
    const ledger = ledgerFor("admission-cross-mode-jti-collision-" + suffix);
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const sql = instance.ctx.storage.sql;
      const priorTaskId = "human-oidc-prior-task-" + suffix;
      const priorTenantId = "human-oidc-prior-tenant-" + suffix;
      const priorProjectId = "human-oidc-prior-project-" + suffix;
      const now = Date.now();
      const priorTask = {
        taskId: priorTaskId,
        tenantId: priorTenantId,
        projectId: priorProjectId,
        state: "SCHEDULED",
        version: 1,
        createdAt: now - 1000,
        updatedAt: now - 1000,
        executorId: "human-oidc-prior-worker-" + suffix,
        agentRound: 0,
      };
      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        priorTaskId, "prior-human-idempotency-" + suffix, "a".repeat(64),
        priorTask.state, priorTask.version, JSON.stringify(priorTask),
        priorTask.createdAt, priorTask.updatedAt, priorTenantId, priorProjectId,
      );
      // v34 OIDC Receipts preserve their one-time JTI in admission_jti,
      // whereas Platform Receipts store it in jti. The cross-mode guard must
      // detect the collision even when tenant/project/task identities differ.
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "receipt_id, admission_mode, issuer, admission_id, admission_jti, task_id, " +
          "tenant_id, project_id, principal_id, task_digest, idempotency_key_digest, " +
          "input_hash, membership_id, membership_version, policy_scope_epoch, " +
          "policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "rechecked_at, recheck_decision_id, issued_at, expires_at, consumed_at, " +
          "key_id, grant_sha256, evidence_json, evidence_sha256, replay_fingerprint_sha256" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "human-oidc-receipt-" + suffix,
        "legacy_human_oidc",
        "oidc:v1",
        "human-oidc-admission-" + suffix,
        sharedJti,
        priorTaskId,
        priorTenantId,
        priorProjectId,
        "oidc:v1:" + "b".repeat(64),
        "c".repeat(64),
        "d".repeat(64),
        "e".repeat(64),
        "human-oidc-membership-" + suffix,
        2,
        1,
        1,
        "*",
        "human-oidc-policy-" + suffix,
        Math.floor(now / 1000) - 30,
        "human-oidc-recheck-" + suffix,
        Math.floor(now / 1000) - 60,
        Math.floor(now / 1000) + 60,
        Math.floor(now / 1000) - 10,
        "oidc-key-" + suffix,
        "f".repeat(64),
        JSON.stringify({ issuer: "oidc:v1", principalId: "oidc:v1:" + "b".repeat(64) }),
        "1".repeat(64),
        "2".repeat(64),
      );

      const rejected = await createTask(instance, fixture);
      expect(rejected).toEqual({ created: false, reason: "TASK_ADMISSION_INVALID" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(sql.exec(
        "SELECT admission_jti, admission_mode FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        priorTaskId,
      ).one()).toEqual({ admission_jti: sharedJti, admission_mode: "legacy_human_oidc" });

      const secondPlatformTaskId = "platform-cross-mode-trigger-task-" + suffix;
      const secondTenantId = "platform-cross-mode-trigger-tenant-" + suffix;
      const secondProjectId = "platform-cross-mode-trigger-project-" + suffix;
      const secondTask = {
        taskId: secondPlatformTaskId, tenantId: secondTenantId, projectId: secondProjectId,
        state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
        executorId: "platform-cross-mode-trigger-worker-" + suffix, agentRound: 0,
      };
      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        secondPlatformTaskId, "platform-trigger-idempotency-" + suffix, "9".repeat(64),
        secondTask.state, secondTask.version, JSON.stringify(secondTask),
        secondTask.createdAt, secondTask.updatedAt, secondTenantId, secondProjectId,
      );
      expect(() => sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "admission_mode, admission_id, jti, task_id, tenant_id, project_id, principal_id, " +
          "task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, " +
          "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "issued_at, expires_at, key_id, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "legacy_platform_admission",
        "platform-cross-mode-admission-" + suffix,
        sharedJti,
        secondPlatformTaskId,
        secondTenantId,
        secondProjectId,
        "principal-platform-trigger-" + suffix,
        "3".repeat(64),
        "4".repeat(64),
        "5".repeat(64),
        "membership-platform-trigger-" + suffix,
        1, 0, 1, "*", "policy-platform-trigger-" + suffix,
        Math.floor(now / 1000), Math.floor(now / 1000) + 60,
        "platform-key-" + suffix, now,
      )).toThrow();
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
    });
  });

  it("rejects Task Admission replay when the matching Outbox row has a substituted event ID", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "admission-outbox-replay-event-id-substitution" });
    const ledger = ledgerFor("admission-outbox-replay-event-id-substitution-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const first = await createTask(instance, fixture);
      expect(first.created).toBe(true);

      const sql = instance.ctx.storage.sql;
      const admittedOutbox = sql.exec(
        "SELECT idempotency_key FROM orchestrator_outbox_events WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "task.admitted",
      ).toArray()[0];
      expect(admittedOutbox?.idempotency_key).toBeTruthy();
      sql.exec(
        "UPDATE orchestrator_outbox_events SET event_id = ? WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
        "tampered-outbox-event-" + crypto.randomUUID(),
        admittedOutbox.idempotency_key,
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "task.admitted",
      );

      const replay = await createTask(instance, fixture, { now: Date.now() });
      expect(replay).toMatchObject({
        created: false,
        conflict: true,
        reason: "TASK_ADMISSION_OUTBOX_MISMATCH",
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
    });
  });

  it("rejects Task Admission replay when the matching Outbox payload has been substituted", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "admission-outbox-replay-payload-substitution" });
    const ledger = ledgerFor("admission-outbox-replay-payload-substitution-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const first = await createTask(instance, fixture);
      expect(first.created).toBe(true);

      const sql = instance.ctx.storage.sql;
      const admittedOutbox = sql.exec(
        "SELECT idempotency_key, payload_json FROM orchestrator_outbox_events WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "task.admitted",
      ).toArray()[0];
      expect(admittedOutbox?.idempotency_key).toBeTruthy();
      const substitutedPayload = JSON.parse(admittedOutbox.payload_json);
      substitutedPayload.taskDigest = "0".repeat(64);
      sql.exec(
        "UPDATE orchestrator_outbox_events SET payload_json = ? WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
        JSON.stringify(substitutedPayload),
        admittedOutbox.idempotency_key,
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "task.admitted",
      );

      const replay = await createTask(instance, fixture, { now: Date.now() });
      expect(replay).toMatchObject({
        created: false,
        conflict: true,
        reason: "TASK_ADMISSION_OUTBOX_MISMATCH",
      });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
    });
  });

  it("binds the Admission Receipt to the exact project action and resource digest", async () => {
    const fixture = await makeAdmissionFixture({ action: "task.create" });
    const ledger = ledgerFor("admission-policy-scope-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;

      const result = await createTask(instance, fixture);
      expect(result).toMatchObject({
        created: true,
        admissionReceipt: {
          action: "task.create",
          resourceDigest: fixture.claims.resourceDigest,
        },
      });
      const stored = instance.ctx.storage.sql.exec(
        "SELECT action, resource_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).toArray()[0];
      expect(stored).toEqual({
        action: "task.create",
        resource_digest: fixture.claims.resourceDigest,
      });
    });
  });

  it("rejects a grant that expires between signature verification and the transaction commit", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-expiry-fence-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const proof = await workerAssertion(fixture.now);
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce((fixture.claims.expiresAt - 1) * 1000)
        .mockReturnValueOnce(fixture.claims.expiresAt * 1000);
      let result;
      try {
        result = await createTask(instance, fixture, {
          now: fixture.now,
          workerAssertion: proof,
        });
      } finally {
        clock.mockRestore();
      }
      expectAdmissionRejectedWithoutPersistence(instance, result, "TASK_ADMISSION_EXPIRED", [
        "orchestrator_outbox_events",
        "orchestrator_consumed_assertions",
      ]);
    });
  });

  it("rolls back Task, Receipt, Outbox, Claim Candidate, and one-time assertion together on persistence failure", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-atomic-rollback-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          task_digest TEXT NOT NULL,
          idempotency_key_digest TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL,
          policy_scope_epoch INTEGER NOT NULL,
          policy_rule_version INTEGER NOT NULL,
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER reject_admission_receipt BEFORE INSERT ON orchestrator_task_admission_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_ADMISSION_RECEIPT_ABORT'); END",
      );
      const proof = await workerAssertion(fixture.now);
      await expect(createTask(instance, fixture, {
        now: fixture.now,
        workerAssertion: proof,
      })).rejects.toThrow();
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      expect(tableCount(instance, "orchestrator_audit_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_admission_keyset_high_water")).toBe(0);
      instance.ctx.storage.sql.exec("DROP TRIGGER reject_admission_receipt");
    });
  });

  it("rolls back every Admission side effect when Outbox insertion fails after Receipt and Claim writes", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "admission-outbox-atomic-rollback" });
    const ledger = ledgerFor("admission-outbox-atomic-rollback-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "CREATE TRIGGER reject_admission_outbox BEFORE INSERT ON orchestrator_outbox_events " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_ADMISSION_OUTBOX_ABORT'); END",
      );

      const proof = await workerAssertion(fixture.now);
      await expect(createTask(instance, fixture, {
        now: fixture.now,
        workerAssertion: proof,
      })).rejects.toThrow(/TEST_ADMISSION_OUTBOX_ABORT/);

      // The injected failure occurs after Task, Audit, immutable Receipt,
      // Claim Candidate, one-time assertion consumption and keyset observation.
      // All of those writes must share the Outbox transaction boundary.
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_audit_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      expect(tableCount(instance, "orchestrator_admission_keyset_high_water")).toBe(0);

      sql.exec("DROP TRIGGER reject_admission_outbox");
    });
  });

  it("keeps the immutable Admission Receipt internal and stores no bearer Grant material", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-receipt-internal-projection-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const sql = instance.ctx.storage.sql;
      const readReceipt = () => sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND principal_id = ? AND task_digest = ? AND idempotency_key_digest = ? AND input_hash = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        fixture.claims.principalId,
        fixture.claims.taskDigest,
        fixture.claims.idempotencyKeyDigest,
        fixture.inputHash,
      ).toArray()[0] ?? null;

      expect(readReceipt()).toBeNull();
      expect((await createTask(instance, fixture)).created).toBe(true);
      const receipt = readReceipt();
      expect(receipt).toMatchObject({
        admission_id: fixture.claims.admissionId,
        jti: fixture.claims.jti,
        task_id: fixture.task.taskId,
        tenant_id: fixture.task.tenantId,
        project_id: fixture.task.projectId,
        principal_id: fixture.claims.principalId,
        task_digest: fixture.claims.taskDigest,
        idempotency_key_digest: fixture.claims.idempotencyKeyDigest,
        input_hash: fixture.inputHash,
        grant_digest: fixture.digest,
      });
      expect(JSON.stringify(receipt)).not.toContain(fixture.grant);
      expect(Object.keys(receipt)).not.toContain("grant");
      expect(typeof instance.getTaskAdmissionReceipt).toBe("undefined");
      expect(sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND principal_id = ? AND task_digest = ? AND idempotency_key_digest = ? AND input_hash = ?",
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        fixture.claims.principalId,
        fixture.claims.taskDigest,
        fixture.claims.idempotencyKeyDigest,
        "b".repeat(64),
      ).toArray()).toHaveLength(0);
    });
  });
  it("rejects direct and queue-based claims for legacy Tasks without an Admission Receipt", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-claim-" + suffix;
    const projectId = "project-legacy-claim-" + suffix;
    const workerId = "worker-legacy-claim-" + suffix;
    const taskId = "task-legacy-claim-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("legacy-unadmitted-claim-" + suffix);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);

      const directClaimOperationId = "claim-legacy-direct-" + taskId;
      const directAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation: "claimTask", tenantId, projectId, taskId,
        claimOperationId: directClaimOperationId, nowMs: now,
      });
      const direct = await instance.claimTask({
        tenantId, projectId, workerId, workerAssertion: directAssertion,
        claimOperationId: directClaimOperationId, leaseMs: 30_000, now, taskId,
      });
      expect(direct).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const queueClaimOperationId = "claim-legacy-queue-" + taskId;
      const queueAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation: "claimTask", tenantId, projectId,
        claimOperationId: queueClaimOperationId, nowMs: now,
      });
      const queued = await instance.claimTask({
        tenantId, projectId, workerId, workerAssertion: queueAssertion,
        claimOperationId: queueClaimOperationId, leaseMs: 30_000, now,
      });
      expect(queued).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      expect(tableCount(instance, "orchestrator_execution_leases")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
      // A refused legacy candidate may be removed from the claim index, but
      // the Task and lack of an Admission Receipt remain unchanged.
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
    });
  });


  it("rejects all Task-scoped writes for a legacy Task without an Admission Receipt", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-writes-" + suffix;
    const projectId = "project-legacy-writes-" + suffix;
    const workerId = "worker-legacy-writes-" + suffix;
    const taskId = "task-legacy-writes-" + suffix;
    const now = Date.now();
    const leaseGeneration = 5;
    const ledger = ledgerFor("legacy-unadmitted-writes-" + suffix);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, leaseGeneration, now + 60_000, now, tenantId, projectId,
      );
      const assertion = operation => createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId, operation, tenantId, projectId, taskId, nowMs: Date.now(),
      });

      const transition = await instance.transitionTask({
        taskId, tenantId, projectId, expectedVersion: 1, expectedState: "SCHEDULED",
        nextState: "RUNNING", actor: { id: workerId, role: "agent" }, evidence: {},
        now, workerId, workerAssertion: await assertion("transitionTask"), leaseGeneration,
      });
      expect(transition).toEqual({ updated: false, reason: "TASK_ADMISSION_REQUIRED" });

      const message = await instance.recordMessage({
        messageId: "message-legacy-" + suffix, taskId, tenantId, projectId,
        inputHash: "a".repeat(64), envelope: {}, now, workerId,
        workerAssertion: await assertion("recordMessage"),
      });
      expect(message).toEqual({ accepted: false, reason: "TASK_ADMISSION_REQUIRED" });

      const round = await instance.advanceAgentRound({
        taskId, tenantId, projectId, expectedVersion: 1, expectedRound: 0, nextRound: 1,
        workerId, workerAssertion: await assertion("advanceAgentRound"), leaseGeneration, now,
      });
      expect(round).toEqual({ advanced: false, reason: "TASK_ADMISSION_REQUIRED" });

      const renewed = await instance.renewLease({
        taskId, tenantId, projectId, workerId, workerAssertion: await assertion("renewLease"),
        leaseGeneration, leaseMs: 30_000, now,
      });
      expect(renewed).toEqual({ renewed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const released = await instance.releaseLease({
        taskId, tenantId, projectId, workerId, workerAssertion: await assertion("releaseLease"),
        leaseGeneration, now,
      });
      expect(released).toEqual({ released: false, reason: "TASK_ADMISSION_REQUIRED" });

      const outbox = await instance.enqueueOutbox({
        eventId: "event-legacy-" + suffix,
        idempotencyKey: "outbox-legacy-" + suffix,
        taskId, tenantId, projectId, eventType: "task.transitioned",
        payload: { version: 2 }, now, workerId,
        workerAssertion: await assertion("enqueueOutbox"),
      });
      expect(outbox).toEqual({ enqueued: false, reason: "TASK_ADMISSION_REQUIRED" });

      const persistedTask = instance.getTask({ taskId, tenantId, projectId });
      expect(persistedTask).toMatchObject({ taskId, state: "SCHEDULED", version: 1 });
      const persistedLease = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      expect(persistedLease).toEqual({
        worker_id: workerId, lease_generation: leaseGeneration, lease_until: now + 60_000,
      });
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_processed_messages")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("quarantines pre-v15 Claim Candidates without fabricating Admission Receipts during schema migration", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-legacy-migration-" + suffix;
    const projectId = "project-legacy-migration-" + suffix;
    const workerId = "worker-legacy-migration-" + suffix;
    const taskId = "task-legacy-migration-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("legacy-unadmitted-migration-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      const oldLeaseGeneration = 7;
      sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, oldLeaseGeneration, now + 60_000, now, tenantId, projectId,
      );
      const oldEventId = "event-legacy-migration-" + suffix;
      sql.exec(
        "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'task.transitioned', ?, 'IN_PROGRESS', 1, ?, 9, ?, ?, ?, ?, ?)",
        oldEventId, "idem-legacy-migration-" + suffix, taskId, JSON.stringify({ version: 1 }),
        "publisher-old", now + 60_000, now, now, tenantId, projectId,
      );

      // Simulate a pre-v15 instance at the exact migration boundary: its old Task
      // and Candidate exist, while the v15 migration marker has not been committed.
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 15");
      instance.ensureSchema();

      expect(tableCount(instance, "orchestrator_schema_migrations")).toBeGreaterThan(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15").one().count).toBe(1);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(instance.getTask({ taskId, tenantId, projectId })).toMatchObject({ taskId, tenantId, projectId });
      const fencedLease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      expect(fencedLease).toEqual({ worker_id: null, lease_generation: oldLeaseGeneration + 1, lease_until: 0 });
      const quarantinedOutbox = sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until " +
          "FROM orchestrator_outbox_events WHERE event_id = ?",
        oldEventId,
      ).one();
      expect(quarantinedOutbox).toEqual({
        status: "PENDING",
        retry_state: "DEAD_LETTER",
        last_error_code: "TASK_ADMISSION_REQUIRED",
        lease_worker_id: null,
        lease_generation: 10,
        lease_until: 0,
      });
      const publisherAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "test", {
        subject: "orchestrator-outbox-publisher", role: "publisher",
        operation: "claimOutbox", nowMs: Date.now(),
      });
      const claim = await instance.claimOutbox({
        workerId: "orchestrator-outbox-publisher",
        workerAssertion: publisherAssertion,
        leaseMs: 30_000,
        now: Date.now(),
      });
      expect(claim).toEqual({ claimed: false, reason: "NO_OUTBOX_AVAILABLE" });
    });
  });


  it("does not repeat the one-time v15 quarantine after the migration marker is committed", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-post-v15-" + suffix;
    const projectId = "project-post-v15-" + suffix;
    const workerId = "worker-post-v15-" + suffix;
    const taskId = "task-post-v15-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("post-v15-migration-idempotency-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      insertLegacyUnadmittedTask(instance, { taskId, tenantId, projectId, workerId, now });
      sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, workerId, 11, now + 60_000, now, tenantId, projectId,
      );
      const eventId = "event-post-v15-" + suffix;
      sql.exec(
        "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'task.transitioned', ?, 'IN_PROGRESS', 1, ?, 13, ?, ?, ?, ?, ?)",
        eventId, "idem-post-v15-" + suffix, taskId, JSON.stringify({ version: 1 }),
        "publisher-post-v15", now + 60_000, now, now, tenantId, projectId,
      );

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15",
      ).one().count).toBe(1);
      const leaseBefore = sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one();
      const outboxBefore = sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until, updated_at FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).one();
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);

      // Re-entering ensureSchema after v15 is committed must not replay the
      // destructive migration cleanup. Runtime queries still exclude the
      // unadmitted Task and its Outbox event.
      instance.ensureSchema();

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 15",
      ).one().count).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_claim_candidates")).toBe(1);
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual(leaseBefore);
      expect(sql.exec(
        "SELECT status, retry_state, last_error_code, lease_worker_id, lease_generation, lease_until, updated_at FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).one()).toEqual(outboxBefore);

      const claimNow = Date.now();
      const claimOperationId = "claim-legacy-write-" + taskId;
      const claimAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "claimTask",
        tenantId,
        projectId,
        taskId,
        claimOperationId,
        nowMs: claimNow,
      });
      const directClaim = await instance.claimTask({
        taskId,
        tenantId,
        projectId,
        workerId,
        workerAssertion: claimAssertion,
        claimOperationId,
        leaseMs: 30_000,
        now: claimNow,
      });
      expect(directClaim).toEqual({ claimed: false, reason: "TASK_ADMISSION_REQUIRED" });

      const publisherNow = Date.now();
      const publisherAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "test", {
        subject: "orchestrator-outbox-publisher",
        role: "publisher",
        operation: "claimOutbox",
        nowMs: publisherNow,
      });
      const outboxClaim = await instance.claimOutbox({
        workerId: "orchestrator-outbox-publisher",
        workerAssertion: publisherAssertion,
        leaseMs: 30_000,
        now: publisherNow,
      });
      expect(outboxClaim).toEqual({ claimed: false, reason: "NO_OUTBOX_AVAILABLE" });
    });
  });

  it("adds action/resource columns to legacy v15 receipts without fabricating policy scope", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-v15-receipt-" + suffix;
    const projectId = "project-v15-receipt-" + suffix;
    const taskId = "task-v15-receipt-" + suffix;
    const now = Date.now();
    const ledger = ledgerFor("admission-v15-row-preservation-" + suffix);

    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const task = {
        taskId, tenantId, projectId, state: "SCHEDULED", version: 1,
        createdAt: now, updatedAt: now, executorId: "worker-v15-" + suffix, agentRound: 0,
      };
      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        taskId, "v15-client-idem-" + suffix, "a".repeat(64), task.state, task.version,
        JSON.stringify(task), now, now, tenantId, projectId,
      );

      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_delete");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN action");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN resource_digest");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 16");

      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "admission_id, jti, admission_mode, task_id, tenant_id, project_id, principal_id, task_digest, " +
          "idempotency_key_digest, input_hash, membership_id, membership_version, " +
          "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "issued_at, expires_at, key_id, grant_digest, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "admission-v15-" + suffix, "jti-v15-" + suffix, "legacy_platform_admission", taskId, tenantId, projectId,
        "principal-v15-" + suffix, "b".repeat(64), "c".repeat(64), "a".repeat(64),
        "membership-v15-" + suffix, 1, 1, 1, "*", "decision-v15-" + suffix,
        Math.floor(now / 1000), Math.floor(now / 1000) + 60, "legacy-key",
        "d".repeat(64), now,
      );

      expect(sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
        .toArray().some(column => column.name === "action")).toBe(false);
      instance.ensureSchema();

      const migrated = sql.exec(
        "SELECT action, resource_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        taskId,
      ).one();
      expect(migrated).toEqual({ action: "", resource_digest: "" });
      expect(instance.ping().schemaVersion).toBe(35);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 16",
      ).one().count).toBe(1);
    });
  });


  it("fails Ledger readiness when the named admission keyset monotonic trigger is weakened", async () => {
    await expectWeakAdmissionKeysetTriggerRejected("orchestrator_admission_keyset_high_water_monotonic", `
      CREATE TRIGGER orchestrator_admission_keyset_high_water_monotonic
      BEFORE UPDATE ON orchestrator_admission_keyset_high_water
      WHEN NEW.keyset_version < OLD.keyset_version
      BEGIN
        SELECT RAISE(ABORT, 'weak monotonic trigger');
      END
    `);
  });

  it("fails Ledger readiness when the named admission keyset no-delete trigger is weakened", async () => {
    await expectWeakAdmissionKeysetTriggerRejected("orchestrator_admission_keyset_high_water_no_delete", `
      CREATE TRIGGER orchestrator_admission_keyset_high_water_no_delete
      BEFORE DELETE ON orchestrator_admission_keyset_high_water
      WHEN OLD.singleton_id != 1
      BEGIN
        SELECT RAISE(ABORT, 'weak no-delete trigger');
      END
    `);
  });


  it("fails Ledger readiness when the named admission keyset no-replace trigger is weakened", async () => {
    await expectWeakAdmissionKeysetTriggerRejected("orchestrator_admission_keyset_high_water_no_replace", `
      CREATE TRIGGER orchestrator_admission_keyset_high_water_no_replace
      BEFORE INSERT ON orchestrator_admission_keyset_high_water
      WHEN NEW.singleton_id != 1
      BEGIN
        SELECT RAISE(ABORT, 'weak no-replace trigger');
      END
    `);
  });


  it("does not recreate a deleted admission keyset high-water table after schema v29 was committed", async () => {
    const ledger = ledgerFor("admission-keyset-dropped-table-after-v29-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 29",
      ).one().count).toBe(1);
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_monotonic");
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_no_delete");
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_no_replace");
      sql.exec("DROP TABLE orchestrator_admission_keyset_high_water");

      expect(() => instance.ensureSchema()).toThrow(/durable Admission keyset high-water table is missing/);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='orchestrator_admission_keyset_high_water'",
      ).one().count).toBe(0);
      expect(instance.ping().ok).toBe(false);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 29",
      ).one().count).toBe(1);
    });
  });

  it("fails Ledger readiness when the named admission keyset table loses its durable constraints", async () => {
    const ledger = ledgerFor("admission-keyset-forged-table-schema-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_monotonic");
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_no_delete");
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_high_water_no_replace");
      sql.exec("DROP TABLE orchestrator_admission_keyset_high_water");
      sql.exec(`
        CREATE TABLE orchestrator_admission_keyset_high_water (
          singleton_id INTEGER,
          keyset_version INTEGER NOT NULL,
          keyset_fingerprint TEXT NOT NULL,
          observed_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_admission_keyset_high_water_monotonic
        BEFORE UPDATE ON orchestrator_admission_keyset_high_water
        WHEN NEW.singleton_id != OLD.singleton_id OR NEW.keyset_version <= OLD.keyset_version
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water version must increase');
        END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_admission_keyset_high_water_no_delete
        BEFORE DELETE ON orchestrator_admission_keyset_high_water
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water is immutable');
        END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_admission_keyset_high_water_no_replace
        BEFORE INSERT ON orchestrator_admission_keyset_high_water
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_admission_keyset_high_water
          WHERE singleton_id = NEW.singleton_id
        )
        BEGIN
          SELECT RAISE(ABORT, 'admission keyset high-water cannot be replaced');
        END
      `);
      expect(instance.ping().ok).toBe(false);
    });
  });

  it("rejects SQLite REPLACE from overwriting the durable admission keyset high-water row", async () => {
    const ledger = ledgerFor("admission-keyset-replace-guard-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const originalFingerprint = "a".repeat(64);
      sql.exec(
        "INSERT INTO orchestrator_admission_keyset_high_water (singleton_id, keyset_version, keyset_fingerprint, observed_at) VALUES (1, 1, ?, 1)",
        originalFingerprint,
      );
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_admission_keyset_high_water (singleton_id, keyset_version, keyset_fingerprint, observed_at) VALUES (1, 2, ?, 2)",
        "b".repeat(64),
      )).toThrow();
      expect(sql.exec(
        "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id = 1",
      ).one()).toEqual({ keyset_version: 1, keyset_fingerprint: originalFingerprint });
    });
  });


  it("keeps the durable admission keyset high-water row immutable except for a strictly higher version", async () => {
    const ledger = ledgerFor("admission-keyset-direct-storage-guards-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const originalFingerprint = "a".repeat(64);
      const nextFingerprint = "b".repeat(64);
      sql.exec(
        "INSERT INTO orchestrator_admission_keyset_high_water (singleton_id, keyset_version, keyset_fingerprint, observed_at) VALUES (1, 2, ?, 1)",
        originalFingerprint,
      );

      expect(() => sql.exec(
        "UPDATE orchestrator_admission_keyset_high_water SET keyset_version=2, keyset_fingerprint=?, observed_at=2 WHERE singleton_id=1",
        nextFingerprint,
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_admission_keyset_high_water SET keyset_version=1, keyset_fingerprint=?, observed_at=2 WHERE singleton_id=1",
        originalFingerprint,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_admission_keyset_high_water WHERE singleton_id=1",
      )).toThrow();

      expect(sql.exec(
        "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id=1",
      ).one()).toEqual({ keyset_version: 2, keyset_fingerprint: originalFingerprint });

      sql.exec(
        "UPDATE orchestrator_admission_keyset_high_water SET keyset_version=3, keyset_fingerprint=?, observed_at=3 WHERE singleton_id=1",
        nextFingerprint,
      );
      expect(sql.exec(
        "SELECT keyset_version, keyset_fingerprint FROM orchestrator_admission_keyset_high_water WHERE singleton_id=1",
      ).one()).toEqual({ keyset_version: 3, keyset_fingerprint: nextFingerprint });
    });
  });


  it("rejects SQLite REPLACE from overwriting durable Registry claim intent", async () => {
    const ledger = ledgerFor("registry-claim-intent-replace-guard-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const taskId = "task-" + crypto.randomUUID();
      const originalAssertion = "signed-claim-assertion-original";
      sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (" +
        "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, " +
        "operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, " +
        "lease_ms, status, claim_generation, claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'scheduler-v1', ?, ?, 1, ?, ?, ?, " +
        "30000, 'PREPARED', NULL, NULL, NULL, NULL, 1, 1)",
        "claim-request-" + taskId,
        "tenant-" + crypto.randomUUID(),
        "project-" + crypto.randomUUID(),
        taskId,
        "operation-" + taskId,
        "outbox-" + taskId,
        "d".repeat(64),
        originalAssertion,
        "claim-jti-" + taskId,
      );
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_registry_claim_attempts (" +
        "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, " +
        "operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, " +
        "lease_ms, status, claim_generation, claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'scheduler-v1', ?, ?, 1, ?, ?, ?, " +
        "30000, 'PREPARED', NULL, NULL, NULL, NULL, 1, 2)",
        "claim-request-" + taskId,
        "tenant-" + "x".repeat(12),
        "project-" + "y".repeat(12),
        taskId,
        "operation-" + taskId,
        "outbox-" + taskId,
        "e".repeat(64),
        "signed-claim-assertion-replacement",
        "claim-jti-replacement-" + taskId,
      )).toThrow();
      expect(sql.exec(
        "SELECT request_digest, claim_assertion, claim_assertion_jti, updated_at " +
        "FROM orchestrator_registry_claim_attempts WHERE claim_request_id=?",
        "claim-request-" + taskId,
      ).one()).toEqual({
        request_digest: "d".repeat(64),
        claim_assertion: originalAssertion,
        claim_assertion_jti: "claim-jti-" + taskId,
        updated_at: 1,
      });
    });
  });


  it("fails Ledger readiness when the Registry claim no-replace trigger is weakened", async () => {
    const ledger = ledgerFor("registry-claim-intent-weak-no-replace-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_registry_claim_attempts_no_replace");
      sql.exec(`
        CREATE TRIGGER orchestrator_registry_claim_attempts_no_replace
        BEFORE INSERT ON orchestrator_registry_claim_attempts
        WHEN NEW.status <> 'PREPARED'
        BEGIN SELECT RAISE(ABORT, 'weak Registry claim no-replace trigger'); END
      `);
      expect(instance.ping().ok).toBe(false);
    });
  });

  it("fails closed on terminal transitions for Registry-bound Tasks until terminalization proof is implemented", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "registry-terminalization-gate-" + crypto.randomUUID() });
    const ledger = ledgerFor("registry-terminalization-gate-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const { sql, workerId, now, leaseUntil } = await createTaskWithExecutionLease(instance, fixture);
      sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (" +
        "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, " +
        "operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, " +
        "lease_ms, status, claim_generation, claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'scheduler-v1', ?, ?, 1, ?, ?, ?, " +
        "30000, 'CLAIMED', 1, ?, ?, NULL, ?, ?)",
        "claim-request-" + fixture.task.taskId,
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "registry-operation-" + fixture.task.taskId,
        "registry-outbox-" + fixture.task.taskId,
        "d".repeat(64),
        "test-signed-claim-assertion",
        "claim-jti-" + fixture.task.taskId,
        "claim-event-" + fixture.task.taskId,
        leaseUntil,
        now,
        now,
      );

      const workerAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "transitionTask",
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        nowMs: now,
      });
      const result = await instance.transitionTask({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        expectedVersion: 1,
        expectedState: "SCHEDULED",
        nextState: "CANCELLED",
        actor: { id: workerId, role: "agent", authenticated: true, identityVerified: true },
        evidence: {},
        now,
        workerId,
        workerAssertion,
        leaseGeneration: 1,
      });
      expect(result).toEqual({
        updated: false,
        reason: "REGISTRY_TERMINALIZATION_NOT_READY",
      });
      const task = sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id=?",
        fixture.task.taskId,
      ).one();
      const lease = sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id=?",
        fixture.task.taskId,
      ).one();
      expect(task).toEqual({ state: "SCHEDULED", version: 1 });
      expect(lease).toEqual({
        worker_id: workerId,
        lease_generation: 1,
        lease_until: leaseUntil,
      });
    });
  });


  it("fails closed on RUNNING to VERIFYING without a Ledger-owned Artifact Verifier receipt", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "artifact-verification-gate-" + crypto.randomUUID() });
    const ledger = ledgerFor("artifact-verification-gate-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const { sql, workerId, now: initialNow, leaseUntil } = await createTaskWithExecutionLease(instance, fixture);
      let now = initialNow;
      const assertion = operation => createTaskTransitionAssertion(fixture, workerId, now, operation);
      const actor = { id: workerId, role: "agent", authenticated: true, identityVerified: true };
      const started = await instance.transitionTask({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        expectedVersion: 1,
        expectedState: "SCHEDULED",
        nextState: "RUNNING",
        actor,
        evidence: {},
        now,
        workerId,
        workerAssertion: await assertion("transitionTask"),
        leaseGeneration: 1,
      });
      expect(started).toMatchObject({ updated: true, task: { state: "RUNNING", version: 2 } });

      const outboxBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one().count;
      now += 1;
      const verifyingAssertion = await assertion("transitionTask");
      const rejected = await instance.transitionTask({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        expectedVersion: 2,
        expectedState: "RUNNING",
        nextState: "VERIFYING",
        actor,
        evidence: { evidenceDigest: "a".repeat(64) },
        now,
        workerId,
        workerAssertion: verifyingAssertion,
        leaseGeneration: 1,
      });
      expect(rejected).toEqual({
        updated: false,
        reason: "ARTIFACT_VERIFICATION_UNAVAILABLE",
      });
      expect(sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one()).toEqual({ state: "RUNNING", version: 2 });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one()).toEqual({
        worker_id: workerId,
        lease_generation: 1,
        lease_until: leaseUntil,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one().count).toBe(outboxBefore);

      // The failed handoff still consumes the one-time assertion; replaying it
      // must not be able to retry a transition after the missing proof appears.
      now += 1;
      const replay = await instance.transitionTask({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        expectedVersion: 2,
        expectedState: "RUNNING",
        nextState: "VERIFYING",
        actor,
        evidence: { evidenceDigest: "a".repeat(64) },
        now,
        workerId,
        workerAssertion: verifyingAssertion,
        leaseGeneration: 1,
      });
      expect(replay).toEqual({
        updated: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject=? AND operation='transitionTask'",
        workerId,
      ).one().count).toBe(2);
    });
  });


  it("rejects ordinary worker VALIDATING to READY even with a synthetically present Lease", async () => {
    const fixture = await makeAdmissionFixture({
      suffix: "validation-ready-worker-bypass-" + crypto.randomUUID(),
      state: "VALIDATING",
    });
    const ledger = ledgerFor("validation-ready-worker-bypass-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const { sql, workerId, now, leaseUntil } = await createTaskWithExecutionLease(instance, fixture);
      const workerAssertion = await createTaskTransitionAssertion(fixture, workerId, now);
      const outboxBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one().count;
      const auditBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        fixture.task.tenantId, fixture.task.projectId,
      ).one().count;

      const result = await instance.transitionTask({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        expectedVersion: fixture.task.version,
        expectedState: "VALIDATING",
        nextState: "READY",
        actor: { id: workerId, role: "agent", authenticated: true, identityVerified: true },
        evidence: { note: "worker-supplied evidence is not a Validation Receipt" },
        now,
        workerId,
        workerAssertion,
        leaseGeneration: 1,
      });
      expect(result).toEqual({
        updated: false,
        reason: "VALIDATION_RECEIPT_REQUIRED",
      });
      expect(sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one()).toEqual({ state: "VALIDATING", version: fixture.task.version });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one()).toEqual({
        worker_id: workerId,
        lease_generation: 1,
        lease_until: leaseUntil,
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id=? AND tenant_id=? AND project_id=?",
        fixture.task.taskId, fixture.task.tenantId, fixture.task.projectId,
      ).one().count).toBe(outboxBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE tenant_id=? AND project_id=?",
        fixture.task.tenantId, fixture.task.projectId,
      ).one().count).toBe(auditBefore);
    });
  });


  it("refuses a Registry-bound Task receipt when TenantDirectory has no historical reservation proof", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({ registryLinkageDigest });
    const ledger = ledgerFor("terminal-registry-proof-missing-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      await createTaskWithAdmission(instance, fixture);

      const receipt = await historicalRegistryProofFor(instance, fixture);
      expectInvalidHistoricalRegistryProof(receipt, "TASK_REGISTRY_HISTORICAL_RESERVATION_MISSING");
    });
  });

  it("fails closed when a legacy Registry claim attempt exists without an immutable linkage digest", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("terminal-registry-legacy-claim-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      await createTaskWithAdmission(instance, fixture);
      const now = Date.now();
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (" +
          "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, " +
          "scheduler_namespace, operation_id, outbox_id, attempt_number, request_digest, " +
          "claim_assertion, claim_assertion_jti, lease_ms, status, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', ?, ?, ?, 1, ?, 'synthetic-claim', ?, 1000, 'PREPARED', ?, ?)",
        "legacy-claim-" + crypto.randomUUID(),
        fixture.task.tenantId,
        fixture.task.projectId,
        fixture.task.taskId,
        "scheduler-" + crypto.randomUUID(),
        "op-" + "f".repeat(64),
        "outbox-legacy-claim",
        "a".repeat(64),
        "legacy-claim-jti",
        now,
        now,
      );
      const receipt = await historicalRegistryProofFor(instance, fixture);
      expectInvalidHistoricalRegistryProof(receipt, "TASK_REGISTRY_HISTORICAL_RESERVATION_INVALID");
    });
  });

  it("preserves non-Registry Task receipt behavior without requesting Registry proof", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("terminal-no-registry-proof-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const receipt = await instance.getTerminalTaskReceipt({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
      });
      console.log("TASK_RECEIPT_V2_DEBUG", JSON.stringify(receipt));
      expect(receipt).toMatchObject({
        found: true,
        valid: true,
        terminal: false,
        receiptVersion: 2,
      });
    });
  });

  it("verifies the historical reservation through a real TenantDirectory Durable Object", async () => {
    const suffix = crypto.randomUUID();
    const tenantId = "tenant-cross-do-" + suffix;
    const projectId = "project-cross-do-" + suffix;
    const taskId = "task-cross-do-" + suffix;
    const admissionId = "admission-cross-do-" + suffix;
    const directoryProof = await prepareRealDirectoryReservation({
      tenantId, projectId, taskId, admissionId, suffix,
    });
    const fixture = await makeAdmissionFixture({
      taskId, tenantId, projectId, admissionId,
      registryLinkageDigest: directoryProof.registryLinkageDigest,
    });
    const ledger = ledgerFor("terminal-registry-real-directory-" + suffix);
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const receipt = await instance.getHistoricalRegistryAdmissionProof({ taskId, tenantId, projectId });
      expect(receipt).toMatchObject({
        found: true,
        valid: true,
        terminal: false,
        receiptVersion: 3,
        registryAdmissionProof: {
          admissionId,
          tenantId,
          projectId,
          taskId,
          operationId: directoryProof.operationId,
          outboxId: directoryProof.outboxId,
          registryOperationDigest: directoryProof.requestDigest,
          registryLinkageDigest: directoryProof.registryLinkageDigest,
        },
      });
    });
  });

  it("binds a validated historical Registry reservation into the Ledger receipt digest", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({ registryLinkageDigest });
    const historical = await makeHistoricalReservationFixture(fixture);
    const expectedProof = Object.fromEntries([
      "admissionId",
      "linkageVersion",
      "attemptNumber",
      "claimAssertionJti",
      "claimGeneration",
      "claimLeaseUntil",
      "claimPrincipal",
      "claimRequestId",
      "environment",
      "operationId",
      "outboxId",
      "projectId",
      "registryAcceptanceReceiptDigest",
      "registryLinkageDigest",
      "registryOperationDigest",
      "reservationAssertion",
      "reservationAssertionJti",
      "reservationKeyId",
      "reservedAt",
      "taskId",
      "tenantId",
    ].map(key => [key, historical[key]]));
    expectedProof.reservationAssertionDigest = historical.reservationDigest;
    const ledger = ledgerFor("terminal-registry-proof-valid-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => name,
        get: name => ({
          getHistoricalRegistryAdmissionReservation: async input => {
            expect(name).toBe(fixture.task.tenantId);
            expect(input).toEqual({
              admissionId: fixture.claims.admissionId,
              tenantId: fixture.task.tenantId,
            });
            return historical;
          },
        }),
      };
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const receipt = await instance.getHistoricalRegistryAdmissionProof({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
      });
      expect(receipt).toMatchObject({
        found: true,
        valid: true,
        receiptVersion: 3,
        registryAdmissionProof: expectedProof,
      });
      const expectedPayload = {
        receiptVersion: 3,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        state: fixture.task.state,
        version: fixture.task.version,
        updatedAt: fixture.task.updatedAt,
        admissionId: fixture.claims.admissionId,
        admissionJti: fixture.claims.jti,
        taskDigest: fixture.claims.taskDigest,
        grantDigest: fixture.digest,
        completionReview: null,
        registryAdmissionProof: expectedProof,
      };
      expect(receipt.receiptDigest).toBe(await sha256Canonical(expectedPayload));
    });
  });

  it("rejects a historical Registry proof whose linkage digest differs from the immutable admission receipt", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({ registryLinkageDigest });
    const historical = await makeHistoricalReservationFixture(fixture, {
      suffix: "terminal-proof-substituted",
      registryLinkageDigest: "c".repeat(64),
    });
    const ledger = ledgerFor("terminal-registry-proof-substituted-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => name,
        get: () => ({ getHistoricalRegistryAdmissionReservation: async () => historical }),
      };
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const receipt = await historicalRegistryProofFor(instance, fixture);
      expectInvalidHistoricalRegistryProof(receipt, "TASK_REGISTRY_HISTORICAL_RESERVATION_INVALID");
    });
  });
  it("keeps the Task-level receipt v2 unchanged for Registry-bound Tasks", async () => {
    const registryLinkageDigest = "d".repeat(64);
    const fixture = await makeAdmissionFixture({ registryLinkageDigest });
    const ledger = ledgerFor("task-receipt-v2-registry-isolation-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => name,
        get: () => ({
          getHistoricalRegistryAdmissionReservation: async () => {
            throw new Error("Task-level receipt must not request Registry proof");
          },
        }),
      };
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const receipt = await instance.getTerminalTaskReceipt({
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
      });
      expect(receipt).toMatchObject({
        found: true,
        valid: true,
        terminal: false,
        receiptVersion: 2,
      });
      expect(receipt).not.toHaveProperty("registryAdmissionProof");
      expect(receipt.receiptDigest).toBe(await sha256Canonical({
        receiptVersion: 2,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        state: fixture.task.state,
        version: fixture.task.version,
        updatedAt: fixture.task.updatedAt,
        admissionId: fixture.claims.admissionId,
        admissionJti: fixture.claims.jti,
        taskDigest: fixture.claims.taskDigest,
        grantDigest: fixture.digest,
        completionReview: null,
      }));
    });
  });

  it("accepts scheduled Task creation only through a verified Runtime assertion, not a Runtime-minted Scheduler identity", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "runtime-only-ledger-boundary" });
    const ledger = ledgerFor("runtime-only-ledger-boundary-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const result = await createTask(instance, fixture);
      expect(result.created).toBe(true);
      expect(result.admissionReceipt).toBeDefined();
    });
  });


  it("rejects direct Scheduler-to-Ledger Task creation even with a valid Platform Grant", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "direct-scheduler-ledger-denied" });
    const ledger = ledgerFor("direct-scheduler-ledger-denied-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify(fixture.keyPolicy);
      const directSchedulerAssertion = await createScheduledWorkerAssertion(WORKER_KEYS, "test", {
        subject: "orchestrator-scheduler",
        role: "system",
        operation: "createTask",
        nowMs: Date.now(),
      });
      const result = await instance.createTask({
        task: fixture.task,
        idempotencyKey: fixture.idempotencyKey,
        inputHash: fixture.inputHash,
        now: Date.now(),
        workerId: "orchestrator-scheduler",
        workerAssertion: directSchedulerAssertion,
        schedulerAssertion: fixture.proofs.schedulerAssertion,
        directoryReceipt: fixture.proofs.directoryReceipt,
        admissionGrant: fixture.grant,
      });
      expect(result).toEqual({ created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });
      expect(tableCount(instance, "orchestrator_tasks")).toBe(0);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(0);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(0);
    });
  });


  it("preserves scheduler_registry Admission Receipts across Durable Object eviction without inventing OIDC evidence", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "v34-pr779-preservation" });
    const ledger = ledgerFor("v34-pr779-preservation-" + crypto.randomUUID());
    let original;
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      original = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
    });

    await evictDurableObject(ledger);
    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      const columns = new Set(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(column => column.name));
      expect(instance.ping().schemaVersion).toBe(35);
      expect(instance.ping().ok).toBe(true);
      const dependentReceiptTriggers = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' " +
          "AND tbl_name != 'orchestrator_task_admission_receipts' " +
          "AND instr(sql, 'orchestrator_task_admission_receipts') > 0",
      ).toArray();
      expect(dependentReceiptTriggers.length).toBeGreaterThan(0);
      expect(dependentReceiptTriggers.every(trigger => !trigger.sql.includes("v33_backup"))).toBe(true);
      expect(columns.has("admission_mode")).toBe(true);
      expect(columns.has("receipt_id")).toBe(true);
      expect(columns.has("evidence_json")).toBe(true);
      const migrated = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(migrated.admission_mode).toBe("scheduler_registry");
      expect(migrated.admission_id).toBe(original.admission_id);
      expect(migrated.jti).toBe(original.jti);
      expect(migrated.grant_digest).toBe(original.grant_digest);
      expect(migrated.registry_linkage_digest).toBe(original.registry_linkage_digest);
      expect(migrated.receipt_id).toBeNull();
      expect(migrated.issuer).toBeNull();
      expect(migrated.admission_jti).toBeNull();
      expect(migrated.grant_sha256).toBeNull();
      expect(migrated.rechecked_at).toBeNull();
      expect(migrated.recheck_decision_id).toBeNull();
      expect(migrated.consumed_at).toBeNull();
      expect(migrated.evidence_json).toBeNull();
      expect(migrated.evidence_sha256).toBeNull();
      expect(migrated.replay_fingerprint_sha256).toBeNull();
      expect(migrated.audit_event_id).toBe(original.audit_event_id);
      expect(sql.exec(
        "SELECT event_id FROM orchestrator_audit_events WHERE event_id = ? AND task_id = ?",
        original.audit_event_id, fixture.task.taskId,
      ).toArray()).toHaveLength(1);
      expect(migrated.created_at).toBe(original.created_at);
    });
  });

  it("reconstructs the exact PR779 Schema v33 Platform receipt and migrates it losslessly to v34", async () => {
    // Create a valid current Task, then reconstruct the exact pre-v34 table
    // shape below. Schema v33 did not persist an admission_mode discriminator;
    // migration must therefore classify its historical Platform row as legacy.
    const fixture = await makeAdmissionFixture({
      suffix: "v33-platform-receipt-migration",
    });
    const ledger = ledgerFor("v33-platform-receipt-migration-" + crypto.randomUUID());
    let original;
    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      const task = fixture.task;
      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        task.taskId, "legacy-idempotency-" + task.taskId, fixture.inputHash,
        task.state, task.version, JSON.stringify(task), task.createdAt, task.updatedAt,
        task.tenantId, task.projectId,
      );

      // This is a historical v33 Platform receipt fixture, not a new Task
      // admission: mode-less historical Grants cannot authorize new Tasks.
      const claims = fixture.claims;
      original = {
        admission_id: claims.admissionId,
        jti: claims.jti,
        task_id: task.taskId,
        tenant_id: task.tenantId,
        project_id: task.projectId,
        principal_id: claims.principalId,
        action: claims.action,
        resource_digest: claims.resourceDigest,
        task_digest: claims.taskDigest,
        idempotency_key_digest: claims.idempotencyKeyDigest,
        input_hash: fixture.inputHash,
        membership_id: claims.membershipId,
        membership_version: claims.membershipVersion,
        policy_scope_epoch: claims.policyScopeEpoch,
        policy_rule_version: claims.policyRuleVersion,
        policy_rule_resource_digest: claims.policyRuleResourceDigest,
        policy_decision_id: claims.policyDecisionId,
        issued_at: claims.issuedAt,
        expires_at: claims.expiresAt,
        key_id: "test",
        grant_digest: fixture.digest,
        created_at: fixture.now,
        registry_linkage_digest: null,
      };

      // Reconstruct the pre-v34 PR #779 Platform table (v31 Registry linkage
      // included), not a v34 table with its migration marker merely removed.
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_replace");
      sql.exec("DROP INDEX IF EXISTS orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 34");
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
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
          registry_linkage_digest TEXT CHECK(registry_linkage_digest IS NULL OR (length(registry_linkage_digest) = 64 AND registry_linkage_digest NOT GLOB '*[^0-9a-f]*')),
          UNIQUE(tenant_id, project_id, idempotency_key_digest)
        )
      `);
      const columns = Object.keys(original);
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" + columns.join(",") + ") VALUES (" +
          columns.map(() => "?").join(",") + ")",
        ...columns.map(name => original[name]),
      );
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);

      const reconstructedColumns = new Set(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(column => column.name));
      expect(reconstructedColumns.has("admission_mode")).toBe(false);
      expect(reconstructedColumns.has("receipt_id")).toBe(false);
      expect(reconstructedColumns.has("registry_linkage_digest")).toBe(true);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(0);

      // SQLite identifiers are case-insensitive. Migration must preserve external
      // triggers even when their receipt-table reference uses mixed-case spelling.
      sql.exec(`
        CREATE TRIGGER preserve_uppercase_receipt_reference
        BEFORE UPDATE ON orchestrator_tasks
        WHEN EXISTS (
          SELECT 1 FROM ORCHESTRATOR_TASK_ADMISSION_RECEIPTS
          WHERE task_id = OLD.task_id
        )
        BEGIN SELECT RAISE(ABORT, 'PRESERVED_RECEIPT_REFERENCE'); END
      `);
      sql.exec(
        "CREATE VIEW preserved_receipt_view AS SELECT task_id, admission_id FROM ORCHESTRATOR_TASK_ADMISSION_RECEIPTS",
      );
      sql.exec(
        "CREATE TABLE preserved_receipt_side_effects (task_id TEXT NOT NULL, admission_id TEXT NOT NULL)",
      );
      sql.exec(`
        CREATE TRIGGER preserved_receipt_view_insert_side_effect
        INSTEAD OF INSERT ON PRESERVED_RECEIPT_VIEW
        BEGIN
          INSERT INTO preserved_receipt_side_effects (task_id, admission_id)
          VALUES (NEW.task_id, NEW.admission_id);
        END
      `);

      // Force a deterministic failure after v34 has dropped the dependent
      // view and its trigger, but before the legacy receipt table is renamed.
      const originalReceiptTableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).one().sql;
      const originalReceiptViewSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='view' AND name='preserved_receipt_view'",
      ).one().sql;
      const originalViewTriggerSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='preserved_receipt_view_insert_side_effect'",
      ).one().sql;
      sql.exec("CREATE TABLE orchestrator_task_admission_receipts_v33_backup (sentinel TEXT NOT NULL)");

      expect(() => instance.ensureSchema()).toThrow(/already exists|already another table or index/i);
      expect(sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).one().sql).toBe(originalReceiptTableSql);
      expect(sql.exec(
        "SELECT task_id, admission_id FROM orchestrator_task_admission_receipts",
      ).toArray()).toEqual([{
        task_id: original.task_id,
        admission_id: original.admission_id,
      }]);
      expect(sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='view' AND name='preserved_receipt_view'",
      ).one().sql).toBe(originalReceiptViewSql);
      expect(sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='preserved_receipt_view_insert_side_effect'",
      ).one().sql).toBe(originalViewTriggerSql);
      expect(sql.exec(
        "SELECT task_id, admission_id FROM preserved_receipt_view",
      ).toArray()).toEqual([{
        task_id: original.task_id,
        admission_id: original.admission_id,
      }]);
      const rollbackSideEffectTaskId = "rollback-side-effect-task-" + original.task_id;
      const rollbackSideEffectAdmissionId = "rollback-side-effect-admission-" + original.task_id;
      sql.exec(
        "INSERT INTO preserved_receipt_view (task_id, admission_id) VALUES (?, ?)",
        rollbackSideEffectTaskId,
        rollbackSideEffectAdmissionId,
      );
      expect(sql.exec(
        "SELECT task_id, admission_id FROM preserved_receipt_side_effects",
      ).toArray()).toEqual([{
        task_id: rollbackSideEffectTaskId,
        admission_id: rollbackSideEffectAdmissionId,
      }]);
      sql.exec("DELETE FROM preserved_receipt_side_effects");
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts_v33_backup'",
      ).one().count).toBe(1);

      sql.exec("DROP TABLE orchestrator_task_admission_receipts_v33_backup");
    });

    await evictDurableObject(ledger);
    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      expect(instance.ping().schemaVersion).toBe(35);
      expect(instance.ping().ok).toBe(true);
      const migrated = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(migrated.admission_mode).toBe("legacy_platform_admission");
      for (const [name, value] of Object.entries(original)) {
        expect(migrated[name]).toEqual(value);
      }
      expect(migrated.receipt_id).toBeNull();
      expect(migrated.issuer).toBeNull();
      expect(migrated.admission_jti).toBeNull();
      expect(migrated.grant_sha256).toBeNull();
      expect(migrated.rechecked_at).toBeNull();
      expect(migrated.recheck_decision_id).toBeNull();
      expect(migrated.consumed_at).toBeNull();
      expect(migrated.evidence_json).toBeNull();
      expect(migrated.evidence_sha256).toBeNull();
      expect(migrated.replay_fingerprint_sha256).toBeNull();
      expect(migrated.audit_event_id).toBeNull();
      const preservedViewReceipt = sql.exec(
        "SELECT task_id, admission_id FROM preserved_receipt_view WHERE task_id = ?",
        original.task_id,
      ).one();
      expect(preservedViewReceipt.task_id).toBe(original.task_id);
      expect(preservedViewReceipt.admission_id).toBe(original.admission_id);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(1);
      const triggers = sql.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
      ).toArray();
      expect(triggers.map(trigger => trigger.name).sort()).toEqual([
        "orchestrator_task_admission_receipts_no_delete",
        "orchestrator_task_admission_receipts_no_replace",
        "orchestrator_task_admission_receipts_no_update",
      ]);
      expect(() => sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET action = 'tampered' WHERE task_id = ?",
        fixture.task.taskId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      )).toThrow();
      const preservedTrigger = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'preserve_uppercase_receipt_reference'",
      ).one();
      expect(preservedTrigger.sql).toContain("ORCHESTRATOR_TASK_ADMISSION_RECEIPTS");
      expect(preservedTrigger.sql).not.toContain("orchestrator_task_admission_receipts_v33_backup");
      expect(() => sql.exec(
        "UPDATE orchestrator_tasks SET updated_at = updated_at + 1 WHERE task_id = ?",
        fixture.task.taskId,
      )).toThrow(/PRESERVED_RECEIPT_REFERENCE/);
      const preservedViewTrigger = sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'preserved_receipt_view_insert_side_effect'",
      ).toArray();
      expect(preservedViewTrigger).toHaveLength(1);
      const sideEffectTaskId = "side-effect-task-" + fixture.task.taskId;
      const sideEffectAdmissionId = "side-effect-admission-" + fixture.task.taskId;
      sql.exec(
        "INSERT INTO preserved_receipt_view (task_id, admission_id) VALUES (?, ?)",
        sideEffectTaskId,
        sideEffectAdmissionId,
      );
      expect(sql.exec(
        "SELECT task_id, admission_id FROM preserved_receipt_side_effects",
      ).toArray()).toEqual([{
        task_id: sideEffectTaskId,
        admission_id: sideEffectAdmissionId,
      }]);
    });
  });


  it("refuses v34 migration when an unexpected trigger is attached to the legacy Admission Receipt table", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "v34-rollback-unexpected-receipt-trigger" });
    const ledger = ledgerFor("v34-rollback-unexpected-receipt-trigger-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const original = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();

      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_replace");
      sql.exec("DROP INDEX IF EXISTS orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 34");
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          action TEXT NOT NULL DEFAULT '',
          resource_digest TEXT NOT NULL DEFAULT '',
          task_digest TEXT NOT NULL,
          idempotency_key_digest TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL,
          policy_scope_epoch INTEGER NOT NULL,
          policy_rule_version INTEGER NOT NULL,
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          registry_linkage_digest TEXT
        )
      `);
      const columns = [
        "admission_id", "jti", "task_id", "tenant_id", "project_id", "principal_id",
        "action", "resource_digest", "task_digest", "idempotency_key_digest", "input_hash",
        "membership_id", "membership_version", "policy_scope_epoch", "policy_rule_version",
        "policy_rule_resource_digest", "policy_decision_id", "issued_at", "expires_at",
        "key_id", "grant_digest", "created_at", "registry_linkage_digest",
      ];
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" + columns.join(",") + ") VALUES (" +
          columns.map(() => "?").join(",") + ")",
        ...columns.map(name => original[name]),
      );
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_replace
        BEFORE INSERT ON orchestrator_task_admission_receipts
        WHEN EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts WHERE admission_id = NEW.admission_id)
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER unexpected_legacy_receipt_guard
        BEFORE INSERT ON ORCHESTRATOR_TASK_ADMISSION_RECEIPTS
        BEGIN SELECT RAISE(ABORT, 'UNEXPECTED_LEGACY_RECEIPT_GUARD'); END
      `);
      // Re-run the schema validator against the deliberately malformed legacy
      // table while this Durable Object instance is still available. Evicting it
      // would make initialization throw before the assertion can observe the guard.
      expect(() => instance.ensureSchema()).toThrow(
        /unexpected triggers attached to historical Admission Receipt storage/i,
      );
      const postMigrationColumnNames = new Set(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(column => column.name));
      expect(postMigrationColumnNames.has("admission_mode")).toBe(false);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='unexpected_legacy_receipt_guard'",
      ).one().count).toBe(1);
    });
  });

  it.each([
    ["explicit index", false, true],
    ["UNIQUE autoindex", true, false],
  ])("refuses v34 migration when an unexpected %s is attached to the legacy Admission Receipt table", async (kind, uniquePrincipalId, unexpectedExplicitIndex) => {
    const fixtureSuffix = "v34-rollback-unexpected-receipt-" + kind.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase();
    const fixture = await makeAdmissionFixture({ suffix: fixtureSuffix });
    const ledger = ledgerFor(fixtureSuffix + "-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const original = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();

      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_task_admission_receipts_no_replace");
      sql.exec("DROP INDEX IF EXISTS orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 34");
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL${uniquePrincipalId ? " UNIQUE" : ""},
          action TEXT NOT NULL DEFAULT '',
          resource_digest TEXT NOT NULL DEFAULT '',
          task_digest TEXT NOT NULL,
          idempotency_key_digest TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL,
          policy_scope_epoch INTEGER NOT NULL,
          policy_rule_version INTEGER NOT NULL,
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          registry_linkage_digest TEXT
        )
      `);
      const receiptColumnNames = [
        "admission_id", "jti", "task_id", "tenant_id", "project_id", "principal_id",
        "action", "resource_digest", "task_digest", "idempotency_key_digest", "input_hash",
        "membership_id", "membership_version", "policy_scope_epoch", "policy_rule_version",
        "policy_rule_resource_digest", "policy_decision_id", "issued_at", "expires_at",
        "key_id", "grant_digest", "created_at", "registry_linkage_digest",
      ];
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" + receiptColumnNames.join(",") + ") VALUES (" +
          receiptColumnNames.map(() => "?").join(",") + ")",
        ...receiptColumnNames.map(name => original[name]),
      );
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      if (unexpectedExplicitIndex) {
        sql.exec(
          "CREATE INDEX unexpected_legacy_receipt_lookup ON ORCHESTRATOR_TASK_ADMISSION_RECEIPTS(tenant_id, principal_id)",
        );
      }
      const legacyIndexes = sql.exec(
        "PRAGMA index_list(orchestrator_task_admission_receipts)",
      ).toArray();
      const findPrincipalIdAutoindex = indexes => indexes.find(index => {
        if (index.origin !== "u" || typeof index.name !== "string") return false;
        const quotedName = index.name.replaceAll('"', '""');
        const columns = sql.exec("PRAGMA index_info(\"" + quotedName + "\")")
          .toArray().map(column => column.name);
        return columns.length === 1 && columns[0] === "principal_id";
      });
      if (uniquePrincipalId) {
        expect(findPrincipalIdAutoindex(legacyIndexes)).toBeDefined();
      } else {
        expect(legacyIndexes.some(index =>
          index.name === "unexpected_legacy_receipt_lookup" && index.origin === "c",
        )).toBe(true);
      }
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_replace
        BEFORE INSERT ON orchestrator_task_admission_receipts
        WHEN EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts WHERE admission_id = NEW.admission_id)
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);

      expect(() => instance.ensureSchema()).toThrow(
        uniquePrincipalId
          ? /unexpected legacy autoindexes/i
          : /unexpected indexes attached to historical Admission Receipt storage/i,
      );
      const postMigrationColumnNames = new Set(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(column => column.name));
      expect(postMigrationColumnNames.has("admission_mode")).toBe(false);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(0);
      if (unexpectedExplicitIndex) {
        expect(sql.exec(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='index' AND name='unexpected_legacy_receipt_lookup'",
        ).one().count).toBe(1);
      } else {
        const indexesAfterRollback = sql.exec(
          "PRAGMA index_list(orchestrator_task_admission_receipts)",
        ).toArray();
        expect(findPrincipalIdAutoindex(indexesAfterRollback)).toBeDefined();
      }
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts_v33_backup'",
      ).one().count).toBe(0);
    });
  });

  it("migrates PR792 OIDC-shaped receipts while preserving issuer and evidence without fabricating PR779 fields", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "v34-pr792-preservation" });
    const ledger = ledgerFor("v34-pr792-preservation-" + crypto.randomUUID());
    let original;
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const taskReceipt = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      const auditEventId = "migration-audit-" + crypto.randomUUID();
      sql.exec(
        "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, 'principal', 'TASK_ADMISSION_ACCEPTED', ?, NULL, ?, ?, ?, ?)",
        auditEventId, taskReceipt.task_id, taskReceipt.principal_id,
        JSON.stringify({ source: "historical-oidc-migration-fixture" }),
        "e".repeat(64), Date.now(), taskReceipt.tenant_id, taskReceipt.project_id,
      );
      original = {
        receiptId: "oidc-receipt-" + crypto.randomUUID(),
        issuer: "oidc:v1",
        admissionJti: "oidc-jti-" + crypto.randomUUID(),
        grantSha256: "b".repeat(64),
        admissionId: taskReceipt.admission_id,
        principalId: taskReceipt.principal_id,
        tenantId: taskReceipt.tenant_id,
        projectId: taskReceipt.project_id,
        taskId: taskReceipt.task_id,
        taskDigest: taskReceipt.task_digest,
        idempotencyKeyDigest: taskReceipt.idempotency_key_digest,
        inputHash: taskReceipt.input_hash,
        membershipId: taskReceipt.membership_id,
        membershipVersion: taskReceipt.membership_version,
        policyScopeEpoch: taskReceipt.policy_scope_epoch,
        policyRuleVersion: taskReceipt.policy_rule_version,
        policyRuleResourceDigest: taskReceipt.policy_rule_resource_digest,
        policyDecisionId: taskReceipt.policy_decision_id,
        recheckedAt: 1766500000,
        recheckDecisionId: "recheck-decision-" + crypto.randomUUID(),
        issuedAt: taskReceipt.issued_at,
        expiresAt: taskReceipt.expires_at,
        consumedAt: 1766500001,
        evidenceJson: JSON.stringify({ issuer: "oidc:v1", principalId: taskReceipt.principal_id }),
        evidenceSha256: "c".repeat(64),
        replayFingerprintSha256: "d".repeat(64),
        auditEventId,
      };
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      // This fixture reconstructs the PR #792 pre-v34 OIDC receipt shape.
      // Remove the v34 marker so ensureSchema executes the migration instead
      // of treating the intentionally replaced table as corrupted v34 storage.
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 34");
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
          receipt_id TEXT PRIMARY KEY,
          issuer TEXT NOT NULL,
          key_id TEXT NOT NULL,
          admission_jti TEXT NOT NULL,
          grant_sha256 TEXT NOT NULL CHECK(length(grant_sha256) = 64),
          admission_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          task_digest TEXT NOT NULL CHECK(length(task_digest) = 64),
          idempotency_key_digest TEXT NOT NULL CHECK(length(idempotency_key_digest) = 64),
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch >= 0),
          policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version > 0),
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          rechecked_at INTEGER NOT NULL CHECK(rechecked_at > 0),
          recheck_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL CHECK(issued_at > 0),
          expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
          consumed_at INTEGER NOT NULL CHECK(consumed_at > 0),
          evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
          evidence_sha256 TEXT NOT NULL CHECK(length(evidence_sha256) = 64),
          replay_fingerprint_sha256 TEXT NOT NULL CHECK(length(replay_fingerprint_sha256) = 64),
          audit_event_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_audit_events(event_id) ON DELETE RESTRICT,
          action TEXT NOT NULL DEFAULT '',
          resource_digest TEXT NOT NULL DEFAULT '',
          registry_linkage_digest TEXT,
          UNIQUE(issuer, admission_jti)
        )
      `);
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (receipt_id, issuer, key_id, admission_jti, grant_sha256, admission_id, principal_id, tenant_id, project_id, task_id, task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, rechecked_at, recheck_decision_id, issued_at, expires_at, consumed_at, evidence_json, evidence_sha256, replay_fingerprint_sha256, audit_event_id, registry_linkage_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        original.receiptId, original.issuer, taskReceipt.key_id, original.admissionJti,
        original.grantSha256, original.admissionId, original.principalId, original.tenantId,
        original.projectId, original.taskId, original.taskDigest, original.idempotencyKeyDigest,
        original.inputHash, original.membershipId, original.membershipVersion,
        original.policyScopeEpoch, original.policyRuleVersion, original.policyRuleResourceDigest,
        original.policyDecisionId, original.recheckedAt, original.recheckDecisionId,
        original.issuedAt, original.expiresAt, original.consumedAt, original.evidenceJson,
        original.evidenceSha256, original.replayFingerprintSha256, original.auditEventId,
        original.registryLinkageDigest ?? null,
      );
    });

    await evictDurableObject(ledger);
    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      expect(instance.ping().schemaVersion).toBe(35);
      expect(instance.ping().ok).toBe(true);
      const migrated = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(migrated.admission_mode).toBe("legacy_human_oidc");
      expect(migrated.receipt_id).toBe(original.receiptId);
      expect(migrated.issuer).toBe("oidc:v1");
      expect(migrated.admission_jti).toBe(original.admissionJti);
      expect(migrated.grant_sha256).toBe(original.grantSha256);
      expect(migrated.rechecked_at).toBe(original.recheckedAt);
      expect(migrated.recheck_decision_id).toBe(original.recheckDecisionId);
      expect(migrated.consumed_at).toBe(original.consumedAt);
      expect(migrated.evidence_json).toBe(original.evidenceJson);
      expect(migrated.evidence_sha256).toBe(original.evidenceSha256);
      expect(migrated.replay_fingerprint_sha256).toBe(original.replayFingerprintSha256);
      expect(migrated.audit_event_id).toBe(original.auditEventId);
      expect(migrated.jti).toBeNull();
      expect(migrated.grant_digest).toBeNull();
      expect(migrated.created_at).toBeNull();
      expect(migrated.registry_linkage_digest).toBeNull();
    });
  });

  it("rejects malformed historical Registry linkage before destructive v34 migration and preserves the v33 table", async () => {
    const fixture = await makeAdmissionFixture({ suffix: "v34-rollback-invalid-registry-linkage" });
    const ledger = ledgerFor("v34-rollback-invalid-registry-linkage-" + crypto.randomUUID());
    let original;
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const created = await createTask(instance, fixture);
      expect(created.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const taskReceipt = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      const auditEventId = "migration-audit-" + crypto.randomUUID();
      sql.exec(
        "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, 'principal', 'TASK_ADMISSION_ACCEPTED', ?, NULL, ?, ?, ?, ?)",
        auditEventId, taskReceipt.task_id, taskReceipt.principal_id,
        JSON.stringify({ source: "historical-oidc-migration-fixture" }),
        "e".repeat(64), Date.now(), taskReceipt.tenant_id, taskReceipt.project_id,
      );
      original = {
        receiptId: "oidc-receipt-" + crypto.randomUUID(),
        issuer: "oidc:v1",
        admissionJti: "oidc-jti-" + crypto.randomUUID(),
        grantSha256: "b".repeat(64),
        admissionId: taskReceipt.admission_id,
        principalId: taskReceipt.principal_id,
        tenantId: taskReceipt.tenant_id,
        projectId: taskReceipt.project_id,
        taskId: taskReceipt.task_id,
        taskDigest: taskReceipt.task_digest,
        idempotencyKeyDigest: taskReceipt.idempotency_key_digest,
        inputHash: taskReceipt.input_hash,
        membershipId: taskReceipt.membership_id,
        membershipVersion: taskReceipt.membership_version,
        policyScopeEpoch: taskReceipt.policy_scope_epoch,
        policyRuleVersion: taskReceipt.policy_rule_version,
        policyRuleResourceDigest: taskReceipt.policy_rule_resource_digest,
        policyDecisionId: taskReceipt.policy_decision_id,
        recheckedAt: 1766500000,
        recheckDecisionId: "recheck-decision-" + crypto.randomUUID(),
        issuedAt: taskReceipt.issued_at,
        expiresAt: taskReceipt.expires_at,
        consumedAt: 1766500001,
        evidenceJson: JSON.stringify({ issuer: "oidc:v1", principalId: taskReceipt.principal_id }),
        evidenceSha256: "c".repeat(64),
        replayFingerprintSha256: "d".repeat(64),
        auditEventId,
        registryLinkageDigest: "not-a-sha256-digest",
      };
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      // This fixture reconstructs the PR #792 pre-v34 OIDC receipt shape.
      // Remove the v34 marker so ensureSchema executes the migration instead
      // of treating the intentionally replaced table as corrupted v34 storage.
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 34");
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
          receipt_id TEXT PRIMARY KEY,
          issuer TEXT NOT NULL,
          key_id TEXT NOT NULL,
          admission_jti TEXT NOT NULL,
          grant_sha256 TEXT NOT NULL CHECK(length(grant_sha256) = 64),
          admission_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          task_digest TEXT NOT NULL CHECK(length(task_digest) = 64),
          idempotency_key_digest TEXT NOT NULL CHECK(length(idempotency_key_digest) = 64),
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch >= 0),
          policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version > 0),
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          rechecked_at INTEGER NOT NULL CHECK(rechecked_at > 0),
          recheck_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL CHECK(issued_at > 0),
          expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
          consumed_at INTEGER NOT NULL CHECK(consumed_at > 0),
          evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
          evidence_sha256 TEXT NOT NULL CHECK(length(evidence_sha256) = 64),
          replay_fingerprint_sha256 TEXT NOT NULL CHECK(length(replay_fingerprint_sha256) = 64),
          audit_event_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_audit_events(event_id) ON DELETE RESTRICT,
          action TEXT NOT NULL DEFAULT '',
          resource_digest TEXT NOT NULL DEFAULT '',
          registry_linkage_digest TEXT,
          UNIQUE(issuer, admission_jti)
        )
      `);
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (receipt_id, issuer, key_id, admission_jti, grant_sha256, admission_id, principal_id, tenant_id, project_id, task_id, task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, rechecked_at, recheck_decision_id, issued_at, expires_at, consumed_at, evidence_json, evidence_sha256, replay_fingerprint_sha256, audit_event_id, registry_linkage_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        original.receiptId, original.issuer, taskReceipt.key_id, original.admissionJti,
        original.grantSha256, original.admissionId, original.principalId, original.tenantId,
        original.projectId, original.taskId, original.taskDigest, original.idempotencyKeyDigest,
        original.inputHash, original.membershipId, original.membershipVersion,
        original.policyScopeEpoch, original.policyRuleVersion, original.policyRuleResourceDigest,
        original.policyDecisionId, original.recheckedAt, original.recheckDecisionId,
        original.issuedAt, original.expiresAt, original.consumedAt, original.evidenceJson,
        original.evidenceSha256, original.replayFingerprintSha256, original.auditEventId,
        original.registryLinkageDigest ?? null,
      );
    });

    await runInDurableObject(ledger, instance => {
      const sql = instance.ctx.storage.sql;
      expect(() => instance.ensureSchema()).toThrow(
        "Schema v34 refuses malformed historical Registry linkage evidence.",
      );
      const columns = new Set(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(column => column.name));
      expect(columns.has("admission_mode")).toBe(false);
      expect(columns.has("registry_linkage_digest")).toBe(true);
      const preserved = sql.exec(
        "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        fixture.task.taskId,
      ).one();
      expect(preserved.registry_linkage_digest).toBe("not-a-sha256-digest");
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version = 34",
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(1);
    });
  });



  it("rejects generic Outbox replay when the persisted event ID was substituted", async () => {
    const suffix = "outbox-event-id-replay-" + crypto.randomUUID();
    const fixture = await makeAdmissionFixture({ suffix });
    const ledger = ledgerFor(suffix);
    await runInDurableObject(ledger, async instance => {
      await createTaskWithAdmission(instance, fixture);
      const sql = instance.ctx.storage.sql;
      const workerId = "outbox-worker-" + suffix;
      const eventId = "outbox-event-" + suffix;
      const idempotencyKey = "outbox-idempotency-" + suffix;
      const payload = { source: "generic-outbox-replay-test", taskId: fixture.task.taskId };
      const now = Date.now();
      const assertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "enqueueOutbox",
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        nowMs: now,
      });
      const first = await instance.enqueueOutbox({
        eventId,
        idempotencyKey,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        eventType: "task.admitted.test",
        payload,
        workerId,
        workerAssertion: assertion,
        now,
      });
      expect(first.enqueued).toBe(true);

      const substitutedEventId = "outbox-event-substituted-" + suffix;
      sql.exec(
        "UPDATE orchestrator_outbox_events SET event_id = ? WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        substitutedEventId, eventId, fixture.task.tenantId, fixture.task.projectId,
      );
      const replayNow = Date.now();
      const replayAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "enqueueOutbox",
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        nowMs: replayNow,
      });
      const replay = await instance.enqueueOutbox({
        eventId,
        idempotencyKey,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        eventType: "task.admitted.test",
        payload,
        workerId,
        workerAssertion: replayAssertion,
        now: replayNow,
      });
      expect(replay).toMatchObject({
        enqueued: false,
        conflict: true,
        reason: "IDEMPOTENCY_CONFLICT",
      });
    });
  });


  it("rejects generic Outbox replay when the persisted canonical payload was substituted", async () => {
    const suffix = "outbox-payload-replay-" + crypto.randomUUID();
    const fixture = await makeAdmissionFixture({ suffix });
    const ledger = ledgerFor(suffix);
    await runInDurableObject(ledger, async instance => {
      await createTaskWithAdmission(instance, fixture);
      const sql = instance.ctx.storage.sql;
      const workerId = "outbox-worker-" + suffix;
      const eventId = "outbox-event-" + suffix;
      const idempotencyKey = "outbox-idempotency-" + suffix;
      const payload = { source: "generic-outbox-replay-test", taskId: fixture.task.taskId };
      const now = Date.now();
      const assertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "enqueueOutbox",
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        nowMs: now,
      });
      const first = await instance.enqueueOutbox({
        eventId,
        idempotencyKey,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        eventType: "task.admitted.test",
        payload,
        workerId,
        workerAssertion: assertion,
        now,
      });
      expect(first.enqueued).toBe(true);

      const substitutedPayload = JSON.stringify({ source: "tampered-outbox-replay-test", taskId: fixture.task.taskId });
      sql.exec(
        "UPDATE orchestrator_outbox_events SET payload_json = ? WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        substitutedPayload, eventId, fixture.task.tenantId, fixture.task.projectId,
      );
      const replayNow = Date.now();
      const replayAssertion = await createAgentWorkerAssertion(WORKER_KEYS, "test", {
        subject: workerId,
        operation: "enqueueOutbox",
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        nowMs: replayNow,
      });
      const replay = await instance.enqueueOutbox({
        eventId,
        idempotencyKey,
        taskId: fixture.task.taskId,
        tenantId: fixture.task.tenantId,
        projectId: fixture.task.projectId,
        eventType: "task.admitted.test",
        payload,
        workerId,
        workerAssertion: replayAssertion,
        now: replayNow,
      });
      expect(replay).toMatchObject({
        enqueued: false,
        conflict: true,
        reason: "IDEMPOTENCY_CONFLICT",
      });
    });
  });

  it("rejects replay of a previously consumed Runtime caller JTI even with a fresh Ledger worker assertion", async () => {
    const fixture = await makeAdmissionFixture();
    const ledger = ledgerFor("admission-runtime-caller-jti-replay-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = fixture.publicKeys;
      const callerJti = "scheduler-caller-jti-" + crypto.randomUUID();
      const orchestratorAssertion = await createOrchestratorWorkerAssertion(
        fixture.runtimePrivateKeys, "runtime", {
          subject: "orchestrator-runtime",
          operation: "createScheduledTask",
          actorId: "orchestrator-scheduler",
          actorRole: "scheduler",
          jti: callerJti,
          tenantId: fixture.task.tenantId,
          projectId: fixture.task.projectId,
          taskId: fixture.task.taskId,
          nowMs: Date.now(),
        },
      );

      const first = await createTask(instance, fixture, { orchestratorAssertion });
      expect(first.created).toBe(true);
      const consumedAfterFirst = tableCount(instance, "orchestrator_consumed_assertions");
      expect(consumedAfterFirst).toBe(2);

      // createTask mints a fresh HMAC Ledger assertion on this call. Reusing
      // only the signed Runtime caller JTI must still be rejected atomically.
      const replay = await createTask(instance, fixture, {
        orchestratorAssertion,
        now: Date.now(),
      });
      expect(replay).toEqual({
        created: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });
      expect(tableCount(instance, "orchestrator_consumed_assertions")).toBe(consumedAfterFirst);
      expect(tableCount(instance, "orchestrator_tasks")).toBe(1);
      expect(tableCount(instance, "orchestrator_task_admission_receipts")).toBe(1);
      expect(tableCount(instance, "orchestrator_outbox_events")).toBe(1);
    });
  });



});
