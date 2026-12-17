import { TASK_STATES } from "./orchestrator-core.js";
import { canonicalJson } from "./orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "./orchestrator-worker-identity.js";

const PATH_PREFIX = "/v1/executor/";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_CREDENTIAL_CONFIG_BYTES = 8_192;
const MAX_REQUEST_BYTES = 16_384;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 300_000;
const EXECUTOR_TRANSITIONS = Object.freeze({
  SCHEDULED: Object.freeze(["RUNNING"]),
  RUNNING: Object.freeze(["VERIFYING", "BLOCKED", "FAILED", "RETRY_WAIT"]),
});

function response(status, body) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string")) return false;
  const actual = Object.keys(value);
  const expected = new Set(keys);
  return expected.size === keys.length &&
    actual.length === ownKeys.length &&
    actual.length === expected.size &&
    actual.every(key => expected.has(key));
}

function validIdentifier(value) {
  return typeof value === "string" && ID.test(value);
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function parseCredentialConfig(raw) {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_CREDENTIAL_CONFIG_BYTES) {
    throw Object.assign(new Error("Executor credential configuration is unavailable."), { status: 503 });
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    throw Object.assign(new Error("Executor credential configuration is invalid."), { status: 503 });
  }
  if (!isRecord(parsed) || canonicalJson(parsed) !== raw ||
      Object.keys(parsed).length < 1 || Object.keys(parsed).length > 32) {
    throw Object.assign(new Error("Executor credential configuration is invalid."), { status: 503 });
  }
  for (const [kid, entry] of Object.entries(parsed)) {
    if (!KEY_ID.test(kid) || !exactKeys(entry, ["credentialSha256", "status", "workerId"]) ||
        !validIdentifier(entry.workerId) || !SHA256.test(entry.credentialSha256 ?? "") ||
        !["active", "drain_only", "revoked"].includes(entry.status)) {
      throw Object.assign(new Error("Executor credential configuration is invalid."), { status: 503 });
    }
  }
  return parsed;
}

async function authenticateExecutor(request, env) {
  const header = request.headers.get("authorization") ?? "";
  const parts = header.split(".");
  if (parts.length !== 3 || parts[0] !== "Bearer oec1" ||
      !KEY_ID.test(parts[1]) || !/^[A-Za-z0-9_-]{43,86}$/.test(parts[2])) {
    throw Object.assign(new Error("Executor authentication required."), { status: 401 });
  }
  const credentials = parseCredentialConfig(env?.EXECUTOR_CREDENTIALS);
  const entry = credentials[parts[1]];
  if (!entry || entry.status === "revoked") {
    throw Object.assign(new Error("Executor authentication required."), { status: 401 });
  }
  const suppliedDigest = await sha256Hex(parts[2]);
  if (!constantTimeEqual(suppliedDigest, entry.credentialSha256)) {
    throw Object.assign(new Error("Executor authentication required."), { status: 401 });
  }
  return { keyId: parts[1], workerId: entry.workerId, status: entry.status };
}

async function readJsonLimited(request) {
  const contentType = (request.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw Object.assign(new Error("Content-Type must be application/json."), { status: 415 });
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_REQUEST_BYTES)) {
    throw Object.assign(new Error("Request body exceeds the size limit."), { status: 413 });
  }
  if (!request.body) {
    throw Object.assign(new Error("Request body is required."), { status: 400 });
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REQUEST_BYTES) {
        try { await reader.cancel(); } catch {}
        throw Object.assign(new Error("Request body exceeds the size limit."), { status: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(value)) throw new Error("body must be an object");
    return value;
  } catch {
    throw Object.assign(new Error("Request body is invalid JSON."), { status: 400 });
  }
}

function requireScope(body) {
  if (!validIdentifier(body.tenantId) || !validIdentifier(body.projectId) ||
      !validIdentifier(body.taskId)) {
    throw Object.assign(new Error("Tenant, project and task scope are required."), { status: 400 });
  }
}

function requireLease(body) {
  if (!Number.isSafeInteger(body.leaseGeneration) || body.leaseGeneration < 1) {
    throw Object.assign(new Error("leaseGeneration must be a positive integer."), { status: 400 });
  }
}

const EXECUTOR_TASK_REQUIRED_FIELDS = Object.freeze([
  "createdAt", "projectId", "state", "taskId", "tenantId", "updatedAt", "version",
]);
const EXECUTOR_TASK_OPTIONAL_FIELDS = Object.freeze(["agentRound", "assignedAgentId", "executorId"]);
const EXECUTOR_STATE_READ_FAILURE_REASONS = new Set([
  "AUTHENTICATED_WORKER_REQUIRED",
  "LEDGER_INTEGRITY_ERROR",
  "NOT_FOUND",
  "TASK_ADMISSION_REQUIRED",
  "TENANT_PROJECT_SCOPE_REQUIRED",
]);

const EXECUTOR_TRANSITION_FAILURE_REASONS = new Set([
  "TENANT_PROJECT_SCOPE_REQUIRED",
  "AUTHENTICATED_WORKER_REQUIRED",
  "NOT_FOUND",
  "TASK_ADMISSION_REQUIRED",
  "LEDGER_INTEGRITY_ERROR",
  "VERSION_OR_STATE_CONFLICT",
  "LEASE_FENCE_MISMATCH",
  "ASSIGNEE_MISMATCH",
  "ARTIFACT_VERIFICATION_UNAVAILABLE",
  "INVALID_TASK",
  "UNAUTHENTICATED_ACTOR",
  "INVALID_EVIDENCE",
  "VERSION_CONFLICT",
  "INVALID_TRANSITION",
  "TERMINAL_STATE",
  "INVALID_TIMESTAMP",
  "OWNER_RESOLUTION_REQUIRED",
]);


const EXECUTOR_CLAIM_FAILURE_REASONS = new Set([
  "TENANT_PROJECT_SCOPE_REQUIRED",
  "AUTHENTICATED_WORKER_REQUIRED",
  "RECONCILIATION_REQUIRED",
  "CLAIM_OPERATION_CONFLICT",
  "LEDGER_INTEGRITY_ERROR",
  "CLAIM_OPERATION_NOT_ACTIVE",
  "EXECUTION_START_STALE",
  "TASK_ADMISSION_REQUIRED",
  "ASSIGNEE_MISMATCH",
  "NO_TASK_AVAILABLE",
  "LEASE_GENERATION_INVALID",
  "EXECUTION_START_AUTHORIZATION_STALE",
  "EXECUTION_START_ATTEMPT_PENDING",
  "EXECUTION_START_AUTHORITY_UNAVAILABLE",
  "LEASE_GENERATION_CHANGED",
  "EXECUTION_START_PERMIT_INVALID",
  "EXECUTION_START_PERMIT_EXPIRED",
  "EXECUTION_START_RESERVATION_CONFLICT",
  "EXECUTION_START_SIGNER_UNAVAILABLE",
  "ARTIFACT_VERIFICATION_UNAVAILABLE",
]);

const EXECUTOR_RENEW_FAILURE_REASONS = new Set([
  "TENANT_PROJECT_SCOPE_REQUIRED",
  "AUTHENTICATED_WORKER_REQUIRED",
  "TASK_NOT_FOUND",
  "TASK_ADMISSION_REQUIRED",
  "LEDGER_INTEGRITY_ERROR",
  "TASK_NOT_LEASE_ELIGIBLE",
  "ASSIGNEE_MISMATCH",
  "LEASE_FENCE_MISMATCH",
]);

const EXECUTOR_RELEASE_FAILURE_REASONS = new Set([
  "TENANT_PROJECT_SCOPE_REQUIRED",
  "AUTHENTICATED_WORKER_REQUIRED",
  "LEASE_FENCE_MISMATCH",
  "TASK_ADMISSION_REQUIRED",
  "LEDGER_INTEGRITY_ERROR",
  "ASSIGNEE_MISMATCH",
]);


function taskProjectionUnavailable() {
  return Object.assign(
    new Error("Task does not satisfy the versioned Executor state projection."),
    { status: 503, code: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" },
  );
}

function projectExecutorTask(task, scope, workerId) {
  if (!isRecord(task)) throw taskProjectionUnavailable();
  const prototype = Object.getPrototypeOf(task);
  const ownKeys = Reflect.ownKeys(task);
  const keys = Object.keys(task);
  const allowed = new Set([...EXECUTOR_TASK_REQUIRED_FIELDS, ...EXECUTOR_TASK_OPTIONAL_FIELDS]);
  if ((prototype !== Object.prototype && prototype !== null) ||
      ownKeys.length !== keys.length ||
      ownKeys.some(key => typeof key !== "string") ||
      EXECUTOR_TASK_REQUIRED_FIELDS.some(key => !Object.prototype.hasOwnProperty.call(task, key)) ||
      keys.some(key => !allowed.has(key)) ||
      keys.some(key => {
        const descriptor = Object.getOwnPropertyDescriptor(task, key);
        return !descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value");
      })) {
    throw taskProjectionUnavailable();
  }
  if (!validIdentifier(task.taskId) || task.taskId !== scope.taskId ||
      !validIdentifier(task.tenantId) || task.tenantId !== scope.tenantId ||
      !validIdentifier(task.projectId) || task.projectId !== scope.projectId ||
      !TASK_STATES.includes(task.state) ||
      !Number.isSafeInteger(task.version) || task.version < 1 ||
      !Number.isSafeInteger(task.createdAt) || task.createdAt < 1 ||
      !Number.isSafeInteger(task.updatedAt) || task.updatedAt < task.createdAt) {
    throw taskProjectionUnavailable();
  }
  // Pre-v23 Task JSON may omit agentRound; only absence receives the legacy zero default.
  const agentRound = Object.prototype.hasOwnProperty.call(task, "agentRound") ? task.agentRound : 0;
  if (!Number.isSafeInteger(agentRound) || agentRound < 0 || agentRound > 4) {
    throw taskProjectionUnavailable();
  }
  const assignedExecutorId = task.executorId ?? task.assignedAgentId;
  if (!validIdentifier(assignedExecutorId) || assignedExecutorId !== workerId ||
      (task.executorId !== undefined && task.assignedAgentId !== undefined &&
       task.executorId !== task.assignedAgentId)) {
    throw taskProjectionUnavailable();
  }
  return {
    taskId: task.taskId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    state: task.state,
    version: task.version,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    agentRound,
    ...(task.executorId !== undefined ? { executorId: task.executorId } : {}),
    ...(task.assignedAgentId !== undefined ? { assignedAgentId: task.assignedAgentId } : {}),
  };
}

function projectExecutorState(result, scope, workerId) {
  if (!isRecord(result)) throw taskProjectionUnavailable();
  if (result.read === false) {
    if (!EXECUTOR_STATE_READ_FAILURE_REASONS.has(result.reason)) throw taskProjectionUnavailable();
    return { read: false, reason: result.reason };
  }
  if (result.read !== true) throw taskProjectionUnavailable();
  if (result.workerId !== workerId ||
      typeof result.leaseCurrent !== "boolean" ||
      !Number.isSafeInteger(result.observedAt) || result.observedAt < 1) {
    throw taskProjectionUnavailable();
  }
  const lease = result.lease;
  let projectedLease = null;
  if (lease !== null) {
    if (!exactKeys(lease, [
      "executionPermitJti", "leaseGeneration", "leaseUntil", "startReservationId",
    ]) ||
        !Number.isSafeInteger(lease.leaseGeneration) || lease.leaseGeneration < 1 ||
        !Number.isSafeInteger(lease.leaseUntil) || lease.leaseUntil < 1 ||
        !validIdentifier(lease.startReservationId) ||
        !validIdentifier(lease.executionPermitJti)) {
      throw taskProjectionUnavailable();
    }
    projectedLease = {
      leaseGeneration: lease.leaseGeneration,
      leaseUntil: lease.leaseUntil,
      startReservationId: lease.startReservationId,
      executionPermitJti: lease.executionPermitJti,
    };
  }
  return {
    projectionVersion: 1,
    read: true,
    workerId,
    task: projectExecutorTask(result.task, scope, workerId),
    lease: projectedLease,
    leaseCurrent: result.leaseCurrent,
    observedAt: result.observedAt,
  };
}


function projectExecutorTransition(result, scope, workerId, expectedVersion, nextState) {
  if (!isRecord(result)) throw taskProjectionUnavailable();
  if (result.updated === false) {
    const reasonOnly = exactKeys(result, ["updated", "reason"]);
    const reasonWithTask = exactKeys(result, ["updated", "reason", "task"]);
    if ((!reasonOnly && !reasonWithTask) ||
        !EXECUTOR_TRANSITION_FAILURE_REASONS.has(result.reason)) {
      throw taskProjectionUnavailable();
    }
    return { updated: false, reason: result.reason };
  }
  if (result.updated !== true ||
      !exactKeys(result, ["outbox", "task", "updated"]) ||
      result.outbox !== null) {
    throw taskProjectionUnavailable();
  }
  const task = projectExecutorTask(result.task, scope, workerId);
  if (task.state !== nextState || task.version !== expectedVersion + 1) {
    throw taskProjectionUnavailable();
  }
  return { updated: true, task };
}

function projectExecutorClaim(result, scope, workerId, claimOperationId) {
  if (!isRecord(result)) throw taskProjectionUnavailable();
  if (result.claimed === false) {
    if (!exactKeys(result, ["claimed", "reason"]) ||
        !EXECUTOR_CLAIM_FAILURE_REASONS.has(result.reason)) {
      throw taskProjectionUnavailable();
    }
    return { claimed: false, reason: result.reason };
  }
  const allowed = [
    "admissionReceipt", "claimOperationId", "claimed", "executionPermitJti",
    "leaseGeneration", "leaseUntil", "reconciliationRequired", "replay",
    "startReservationId", "task", "workerId",
  ];
  const keys = Object.keys(result);
  if (!keys.includes("admissionReceipt") ||
      keys.some(key => !allowed.includes(key)) ||
      !exactKeys(result, keys) ||
      result.claimed !== true ||
      (result.replay !== undefined && typeof result.replay !== "boolean") ||
      result.workerId !== workerId ||
      result.claimOperationId !== claimOperationId ||
      !Number.isSafeInteger(result.leaseGeneration) || result.leaseGeneration < 1 ||
      !Number.isSafeInteger(result.leaseUntil) || result.leaseUntil < 1 ||
      typeof result.reconciliationRequired !== "boolean" ||
      !validIdentifier(result.startReservationId) ||
      !validIdentifier(result.executionPermitJti) ||
      !isRecord(result.admissionReceipt)) {
    throw taskProjectionUnavailable();
  }
  const taskId = result.task?.taskId;
  if (!validIdentifier(taskId) ||
      (scope.taskId !== undefined && taskId !== scope.taskId) ||
      result.leaseUntil <= Date.now()) {
    throw taskProjectionUnavailable();
  }
  // Candidate discovery intentionally omits taskId from the request. Bind the
  // Ledger-selected Task into the projection scope only after validating the
  // caller's tenant/project scope and any explicitly requested taskId.
  const task = projectExecutorTask(result.task, { ...scope, taskId }, workerId);
  return {
    claimed: true,
    ...(result.replay === true ? { replay: true } : {}),
    workerId,
    task,
    leaseGeneration: result.leaseGeneration,
    leaseUntil: result.leaseUntil,
    reconciliationRequired: result.reconciliationRequired,
    startReservationId: result.startReservationId,
    executionPermitJti: result.executionPermitJti,
    claimOperationId,
  };
}


function projectExecutorLeaseRenewal(result, expectedGeneration) {
  if (!isRecord(result)) throw taskProjectionUnavailable();
  if (result.renewed === false) {
    if (!exactKeys(result, ["reason", "renewed"]) ||
        !EXECUTOR_RENEW_FAILURE_REASONS.has(result.reason)) {
      throw taskProjectionUnavailable();
    }
    return { renewed: false, reason: result.reason };
  }
  if (result.renewed !== true ||
      !exactKeys(result, ["leaseGeneration", "leaseUntil", "renewed"]) ||
      result.leaseGeneration !== expectedGeneration ||
      !Number.isSafeInteger(result.leaseUntil) || result.leaseUntil <= Date.now()) {
    throw taskProjectionUnavailable();
  }
  return {
    renewed: true,
    leaseGeneration: expectedGeneration,
    leaseUntil: result.leaseUntil,
  };
}

function projectExecutorLeaseRelease(result, expectedGeneration) {
  if (!isRecord(result)) throw taskProjectionUnavailable();
  if (result.released === false) {
    if (!exactKeys(result, ["reason", "released"]) ||
        !EXECUTOR_RELEASE_FAILURE_REASONS.has(result.reason)) {
      throw taskProjectionUnavailable();
    }
    return { released: false, reason: result.reason };
  }
  if (result.released !== true ||
      !exactKeys(result, ["leaseGeneration", "released"]) ||
      result.leaseGeneration !== expectedGeneration) {
    throw taskProjectionUnavailable();
  }
  return { released: true, leaseGeneration: expectedGeneration };
}

function requireLeaseMs(value) {
  if (!Number.isSafeInteger(value) || value < MIN_LEASE_MS || value > MAX_LEASE_MS) {
    throw Object.assign(new Error("leaseMs is outside the Executor lease policy."), { status: 400 });
  }
}

function validateEvidence(evidence, nextState) {
  const keys = ["artifactRefs", "reasonCode", "resultDigest", "testCounts"];
  if (!isRecord(evidence) || Object.keys(evidence).some(key => !keys.includes(key))) {
    throw Object.assign(new Error("Executor evidence contains unsupported fields."), { status: 400 });
  }
  if (evidence.resultDigest !== undefined && !SHA256.test(evidence.resultDigest)) {
    throw Object.assign(new Error("resultDigest must be a SHA-256 digest."), { status: 400 });
  }
  if (evidence.artifactRefs !== undefined &&
      (!Array.isArray(evidence.artifactRefs) || evidence.artifactRefs.length > 32 ||
       evidence.artifactRefs.some(value => typeof value !== "string" ||
         !/^(?:artifact:\/\/|sha256:)[A-Za-z0-9._:/-]{1,256}$/.test(value)))) {
    throw Object.assign(new Error("artifactRefs is invalid or exceeds its bound."), { status: 400 });
  }
  if (evidence.reasonCode !== undefined && !validIdentifier(evidence.reasonCode)) {
    throw Object.assign(new Error("reasonCode is invalid."), { status: 400 });
  }
  if (evidence.testCounts !== undefined &&
      (!exactKeys(evidence.testCounts, ["failed", "passed", "skipped"]) ||
       Object.values(evidence.testCounts).some(value => !Number.isSafeInteger(value) || value < 0))) {
    throw Object.assign(new Error("testCounts is invalid."), { status: 400 });
  }
  if (nextState === "VERIFYING" && !SHA256.test(evidence.resultDigest ?? "")) {
    throw Object.assign(new Error("VERIFYING requires a resultDigest."), { status: 400 });
  }
  if (["BLOCKED", "FAILED", "RETRY_WAIT"].includes(nextState) && !validIdentifier(evidence.reasonCode)) {
    throw Object.assign(new Error("A bounded reasonCode is required for this transition."), { status: 400 });
  }
}

async function workerAssertion(env, workerId, operation, scope, extra = {}) {
  if (typeof env?.LEDGER_WORKER_ASSERTION_KEYS !== "string" ||
      typeof env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID !== "string") {
    throw Object.assign(new Error("Ledger worker assertion configuration is unavailable."), { status: 503 });
  }
  try {
    return await createAgentWorkerAssertion(
      env.LEDGER_WORKER_ASSERTION_KEYS,
      env.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
      {
        subject: workerId,
        operation,
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        taskId: scope.taskId ?? null,
        nowMs: Date.now(),
        ...extra,
      },
    );
  } catch {
    throw Object.assign(new Error("Ledger worker assertion could not be issued."), { status: 503 });
  }
}

function getLedger(env, tenantId) {
  if (!validIdentifier(tenantId)) {
    throw Object.assign(new Error("Tenant scope is required."), { status: 400 });
  }
  const binding = env?.ORCHESTRATOR_LEDGER;
  if (!binding || typeof binding.idFromName !== "function" || typeof binding.get !== "function") {
    throw Object.assign(new Error("Orchestrator Ledger binding is unavailable."), { status: 503 });
  }
  return binding.get(binding.idFromName(tenantId));
}

async function rateLimit(env, key) {
  const limiter = env?.MCP_RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") {
    throw Object.assign(new Error("Executor rate limiter is unavailable."), { status: 503 });
  }
  let result;
  try { result = await limiter.limit({ key }); } catch {
    throw Object.assign(new Error("Executor rate limiter is unavailable."), { status: 503 });
  }
  if (!result || typeof result.success !== "boolean") {
    throw Object.assign(new Error("Executor rate limiter is unavailable."), { status: 503 });
  }
  if (!result.success) {
    throw Object.assign(new Error("Executor rate limit exceeded."), { status: 429 });
  }
}

function validateClaim(body) {
  const keys = body.taskId === undefined
    ? ["claimOperationId", "leaseMs", "projectId", "tenantId"]
    : ["claimOperationId", "leaseMs", "projectId", "taskId", "tenantId"];
  if (!exactKeys(body, keys) || !validIdentifier(body.tenantId) ||
      !validIdentifier(body.projectId) || !validIdentifier(body.claimOperationId) ||
      (body.taskId !== undefined && !validIdentifier(body.taskId))) {
    throw Object.assign(new Error("Claim request is invalid."), { status: 400 });
  }
  requireLeaseMs(body.leaseMs);
}


export async function handlePlatformExecutorRequest(request, env) {
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith(PATH_PREFIX)) return null;
  if (request.method !== "POST") return response(405, { error: "METHOD_NOT_ALLOWED" });

  try {
    const executor = await authenticateExecutor(request, env);
    const operation = pathname.slice(PATH_PREFIX.length);
    if (!["claim", "renew", "release", "state", "transition"].includes(operation)) {
      return response(404, { error: "NOT_FOUND" });
    }
    if (executor.status === "drain_only" && operation === "claim") {
      return response(403, { error: "EXECUTOR_DRAIN_ONLY" });
    }
    // Keep an aggregate per-worker abuse ceiling before parsing request bodies.
    await rateLimit(env, "executor:" + executor.workerId);
    const body = await readJsonLimited(request);
    if (!validIdentifier(body?.tenantId)) {
      throw Object.assign(new Error("Tenant scope is required."), { status: 400 });
    }
    // Add a tenant-specific bucket so one tenant cannot consume another
    // tenant's per-tenant allowance for the same shared executor identity.
    await rateLimit(env, "executor:" + executor.workerId + ":tenant:" + body.tenantId);
    const ledger = getLedger(env, body.tenantId);

    if (operation === "claim") {
      validateClaim(body);
      const scope = { tenantId: body.tenantId, projectId: body.projectId, taskId: body.taskId };
      const assertion = await workerAssertion(env, executor.workerId, "claimTask", scope, {
        claimOperationId: body.claimOperationId,
      });
      const result = await ledger.claimTask({
        workerId: executor.workerId,
        workerAssertion: assertion,
        tenantId: body.tenantId,
        projectId: body.projectId,
        ...(body.taskId ? { taskId: body.taskId } : {}),
        claimOperationId: body.claimOperationId,
        leaseMs: body.leaseMs,
        now: Date.now(),
      });
      return response(200, projectExecutorClaim(result, scope, executor.workerId, body.claimOperationId));
    }


    requireScope(body);
    const scope = { tenantId: body.tenantId, projectId: body.projectId, taskId: body.taskId };

    if (operation === "renew") {
      if (!exactKeys(body, ["leaseGeneration", "leaseMs", "projectId", "taskId", "tenantId"])) {
        throw Object.assign(new Error("Lease renewal request is invalid."), { status: 400 });
      }
      requireLease(body);
      requireLeaseMs(body.leaseMs);
      const assertion = await workerAssertion(env, executor.workerId, "renewLease", scope);
      const result = await ledger.renewLease({
        ...scope, workerId: executor.workerId, workerAssertion: assertion,
        leaseGeneration: body.leaseGeneration, leaseMs: body.leaseMs, now: Date.now(),
      });
      return response(200, projectExecutorLeaseRenewal(result, body.leaseGeneration));
    }

    if (operation === "release") {
      if (!exactKeys(body, ["leaseGeneration", "projectId", "taskId", "tenantId"])) {
        throw Object.assign(new Error("Lease release request is invalid."), { status: 400 });
      }
      requireLease(body);
      const assertion = await workerAssertion(env, executor.workerId, "releaseLease", scope);
      const result = await ledger.releaseLease({
        ...scope, workerId: executor.workerId, workerAssertion: assertion,
        leaseGeneration: body.leaseGeneration, now: Date.now(),
      });
      return response(200, projectExecutorLeaseRelease(result, body.leaseGeneration));
    }

    if (operation === "state") {
      if (!exactKeys(body, ["projectId", "taskId", "tenantId"])) {
        throw Object.assign(new Error("Execution state request is invalid."), { status: 400 });
      }
      const assertion = await workerAssertion(env, executor.workerId, "readExecutionState", scope);
      const result = await ledger.readExecutionState({
        ...scope, workerId: executor.workerId, workerAssertion: assertion, now: Date.now(),
      });
      return response(200, projectExecutorState(result, scope, executor.workerId));
    }

    if (operation === "transition") {
      if (!exactKeys(body, ["expectedState", "expectedVersion", "evidence", "leaseGeneration", "nextState", "projectId", "taskId", "tenantId"]) ||
          !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1 ||
          !["SCHEDULED", "RUNNING"].includes(body.expectedState) ||
          !EXECUTOR_TRANSITIONS[body.expectedState]?.includes(body.nextState)) {
        throw Object.assign(new Error("Executor transition is not permitted."), { status: 403 });
      }
      requireLease(body);
      // Reject the unavailable verifier gate before validating worker-supplied
      // evidence. A caller must not need to fabricate a digest or artifact ref
      // merely to receive the authoritative fail-closed response.
      if (body.nextState === "VERIFYING") {
        throw Object.assign(
          new Error("Artifact manifest verification is not configured."),
          { status: 503, code: "ARTIFACT_VERIFICATION_UNAVAILABLE" },
        );
      }
      validateEvidence(body.evidence, body.nextState);
      const assertion = await workerAssertion(env, executor.workerId, "transitionTask", scope);
      const result = await ledger.transitionTask({
        ...scope,
        workerId: executor.workerId,
        workerAssertion: assertion,
        leaseGeneration: body.leaseGeneration,
        expectedVersion: body.expectedVersion,
        expectedState: body.expectedState,
        nextState: body.nextState,
        actor: {
          id: executor.workerId,
          role: "agent",
          authenticated: true,
          identityVerified: true,
        },
        evidence: body.evidence,
        now: Date.now(),
      });
      return response(200, projectExecutorTransition(
        result, scope, executor.workerId, body.expectedVersion, body.nextState,
      ));
    }

    return response(404, { error: "NOT_FOUND" });
  } catch (error) {
    const status = Number.isSafeInteger(error?.status) ? error.status : 503;
    const code = error?.code === "ARTIFACT_VERIFICATION_UNAVAILABLE" ||
      error?.code === "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" ? error.code
      : status === 401 ? "EXECUTOR_AUTHENTICATION_REQUIRED"
      : status === 403 ? "EXECUTOR_OPERATION_FORBIDDEN"
      : status === 429 ? "EXECUTOR_RATE_LIMITED"
      : status === 413 ? "REQUEST_TOO_LARGE"
      : status === 415 ? "UNSUPPORTED_MEDIA_TYPE"
      : status === 400 ? "INVALID_EXECUTOR_REQUEST"
      : "EXECUTOR_DEPENDENCY_UNAVAILABLE";
    return response(status, { error: code });
  }
}
