import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

const PREFIX = "/executor/v1/";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_BODY_BYTES = 16_384;
const MAX_REGISTRY_BYTES = 32_768;
const MAX_CLIENTS = 128;
const MAX_LEASE_MS = 120_000;
const MAX_SUMMARY_CHARS = 4_000;

function json(status, body) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'",
    },
  });
}

function error(status, code, message) {
  return json(status, { error: { code, message } });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, expected) {
  return isRecord(value) &&
    Object.keys(value).length === expected.length &&
    Object.keys(value).every(key => expected.includes(key));
}

function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw Object.assign(new Error(field + " is invalid."), { status: 400, code: "INVALID_REQUEST" });
  }
  return value;
}

function positiveInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw Object.assign(new Error(field + " is invalid."), { status: 400, code: "INVALID_REQUEST" });
  }
  return value;
}

async function readJsonLimited(request) {
  if (!request.body) throw Object.assign(new Error("JSON body is required."), { status: 400 });
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw Object.assign(new Error("Request body exceeds the size limit."), { status: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw Object.assign(new Error("Request JSON is invalid."), { status: 400 });
  }
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  ));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeHexEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" ||
      !SHA256.test(left) || !SHA256.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < 64; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function parseExecutorRegistry(env) {
  const raw = env?.PLATFORM_EXECUTOR_CLIENTS;
  if (typeof raw !== "string" || raw.length < 2 || raw.length > MAX_REGISTRY_BYTES) {
    throw new Error("Executor credential registry is unavailable.");
  }
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch {
    throw new Error("Executor credential registry is malformed.");
  }
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_CLIENTS) {
    throw new Error("Executor credential registry is malformed.");
  }
  const keyIds = new Set();
  const digests = new Set();
  const clients = [];
  for (const entry of entries) {
    if (!exactKeys(entry, ["keyId", "tokenSha256", "executorId", "tenantId", "projectId", "status"]) ||
        !IDENTIFIER.test(entry.keyId ?? "") || !SHA256.test(entry.tokenSha256 ?? "") ||
        !IDENTIFIER.test(entry.executorId ?? "") || !IDENTIFIER.test(entry.tenantId ?? "") ||
        !IDENTIFIER.test(entry.projectId ?? "") ||
        !["active", "verify_only", "revoked"].includes(entry.status)) {
      throw new Error("Executor credential registry contains an invalid entry.");
    }
    if (keyIds.has(entry.keyId) || digests.has(entry.tokenSha256)) {
      throw new Error("Executor credential registry contains duplicate key identities.");
    }
    keyIds.add(entry.keyId);
    digests.add(entry.tokenSha256);
    clients.push(Object.freeze({
      keyId: entry.keyId,
      tokenSha256: entry.tokenSha256,
      executorId: entry.executorId,
      tenantId: entry.tenantId,
      projectId: entry.projectId,
      status: entry.status,
    }));
  }
  return clients;
}

async function authenticateExecutor(request, env) {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9._~+\/-]{32,512})$/.exec(authorization);
  if (!match) return { error: error(401, "EXECUTOR_AUTHENTICATION_REQUIRED", "A valid Executor credential is required.") };
  const registry = parseExecutorRegistry(env);
  const digest = await sha256Hex(match[1]);
  let selected = null;
  for (const client of registry) {
    if (constantTimeHexEqual(digest, client.tokenSha256)) selected = client;
  }
  if (!selected || selected.status === "revoked") {
    return { error: error(401, "EXECUTOR_AUTHENTICATION_REQUIRED", "A valid Executor credential is required.") };
  }
  return { principal: selected };
}

function ledgerFor(env) {
  const binding = env?.ORCHESTRATOR_LEDGER;
  if (!binding || typeof binding.idFromName !== "function" || typeof binding.get !== "function") {
    throw new Error("OrchestratorLedger binding is unavailable.");
  }
  return binding.get(binding.idFromName("platform-task-admission-global-v1"));
}

async function workerAssertion(env, principal, operation, taskId, claimOperationId) {
  const expected = {
    subject: principal.executorId,
    operation,
    tenantId: principal.tenantId,
    projectId: principal.projectId,
    taskId: taskId ?? null,
    nowMs: Date.now(),
    ...(operation === "claimTask" ? { claimOperationId } : {}),
  };
  return await createAgentWorkerAssertion(
    env?.LEDGER_WORKER_ASSERTION_KEYS,
    env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
    expected,
  );
}

function assertScopeTask(task, principal, taskId) {
  if (!task || task.taskId !== taskId ||
      task.tenantId !== principal.tenantId ||
      task.projectId !== principal.projectId ||
      (task.executorId ?? task.assignedAgentId) !== principal.executorId) {
    throw Object.assign(new Error("Task scope does not match the authenticated Executor."), {
      status: 409, code: "EXECUTOR_TASK_SCOPE_MISMATCH",
    });
  }
}

function sameStartEvidence(task, principal, leaseGeneration, claimOperationId, startReservationId, executionPermitJti) {
  const evidence = task?.lastTransition?.evidence?.executorStart;
  return task?.state === "RUNNING" &&
    evidence?.executorId === principal.executorId &&
    evidence?.leaseGeneration === leaseGeneration &&
    evidence?.claimOperationId === claimOperationId &&
    evidence?.startReservationId === startReservationId &&
    evidence?.executionPermitJti === executionPermitJti;
}

function sameExecutionEvidence(task, principal, leaseGeneration, runId, resultDigest, outcome) {
  const evidence = task?.lastTransition?.evidence?.executionReceipt;
  const expectedState = outcome === "success" ? "VERIFYING" : "BLOCKED";
  return task?.state === expectedState &&
    (task.executorId ?? task.assignedAgentId) === principal.executorId &&
    evidence?.leaseGeneration === leaseGeneration &&
    evidence?.runId === runId &&
    evidence?.resultDigest === resultDigest &&
    evidence?.outcome === outcome;
}

async function claim(requestBody, env, principal) {
  if (!exactKeys(requestBody, ["claimOperationId"])) {
    return error(400, "INVALID_REQUEST", "Only claimOperationId is accepted.");
  }
  if (principal.status !== "active") {
    return error(403, "EXECUTOR_CREDENTIAL_READ_ONLY", "This credential cannot claim new work.");
  }
  const claimOperationId = identifier(requestBody.claimOperationId, "claimOperationId");
  const assertion = await workerAssertion(env, principal, "claimTask", null, claimOperationId);
  const result = await ledgerFor(env).claimTask({
    workerId: principal.executorId,
    workerAssertion: assertion,
    leaseMs: MAX_LEASE_MS,
    now: Date.now(),
    tenantId: principal.tenantId,
    projectId: principal.projectId,
    claimOperationId,
  });
  if (result?.claimed === true) {
    if (result.workerId !== principal.executorId ||
        result.task?.tenantId !== principal.tenantId ||
        result.task?.projectId !== principal.projectId ||
        (result.task?.executorId ?? result.task?.assignedAgentId) !== principal.executorId ||
        result.claimOperationId !== claimOperationId) {
      return error(503, "LEDGER_CLAIM_SCOPE_INVALID", "Ledger returned a claim outside the authenticated Executor scope.");
    }
    return json(200, result);
  }
  if (result?.claimed === false && typeof result.reason === "string" &&
      /^[A-Z0-9_]{1,64}$/.test(result.reason)) {
    return json(200, { claimed: false, reason: result.reason });
  }
  return error(503, "LEDGER_CLAIM_RESPONSE_INVALID", "Ledger claim response is invalid.");
}

async function renew(requestBody, env, principal) {
  if (!exactKeys(requestBody, ["taskId", "leaseGeneration"])) {
    return error(400, "INVALID_REQUEST", "Only taskId and leaseGeneration are accepted.");
  }
  const taskId = identifier(requestBody.taskId, "taskId");
  const leaseGeneration = positiveInteger(requestBody.leaseGeneration, "leaseGeneration");
  const assertion = await workerAssertion(env, principal, "renewLease", taskId);
  const result = await ledgerFor(env).renewLease({
    taskId, tenantId: principal.tenantId, projectId: principal.projectId,
    workerId: principal.executorId, workerAssertion: assertion,
    leaseGeneration, leaseMs: MAX_LEASE_MS, now: Date.now(),
  });
  return json(result?.renewed ? 200 : 409, result);
}

async function start(requestBody, env, principal) {
  if (principal.status !== "active") {
    return error(403, "EXECUTOR_CREDENTIAL_READ_ONLY", "This credential cannot start new work.");
  }
  if (!exactKeys(requestBody, ["taskId", "leaseGeneration", "expectedVersion", "claimOperationId"])) {
    return error(400, "INVALID_REQUEST", "Start request fields are invalid.");
  }
  const taskId = identifier(requestBody.taskId, "taskId");
  const leaseGeneration = positiveInteger(requestBody.leaseGeneration, "leaseGeneration");
  const expectedVersion = positiveInteger(requestBody.expectedVersion, "expectedVersion");
  const claimOperationId = identifier(requestBody.claimOperationId, "claimOperationId");
  const ledger = ledgerFor(env);
  const claimAssertion = await workerAssertion(env, principal, "claimTask", null, claimOperationId);
  const claimReceipt = await ledger.claimTask({
    workerId: principal.executorId,
    workerAssertion: claimAssertion,
    leaseMs: MAX_LEASE_MS,
    now: Date.now(),
    tenantId: principal.tenantId,
    projectId: principal.projectId,
    claimOperationId,
  });
  if (claimReceipt?.claimed !== true || claimReceipt.task?.taskId !== taskId ||
      claimReceipt.workerId !== principal.executorId ||
      claimReceipt.leaseGeneration !== leaseGeneration ||
      claimReceipt.claimOperationId !== claimOperationId ||
      claimReceipt.reconciliationRequired === true ||
      !IDENTIFIER.test(claimReceipt.startReservationId ?? "") ||
      !IDENTIFIER.test(claimReceipt.executionPermitJti ?? "") ||
      !Number.isSafeInteger(claimReceipt.leaseUntil) || claimReceipt.leaseUntil <= Date.now()) {
    return json(409, { started: false, reason: claimReceipt?.reason ?? "CLAIM_RECEIPT_MISMATCH" });
  }
  const current = ledger.getTask({ taskId, tenantId: principal.tenantId, projectId: principal.projectId });
  if (!current) return error(404, "TASK_NOT_FOUND", "Task was not found in the authenticated scope.");
  assertScopeTask(current, principal, taskId);
  if (sameStartEvidence(
    current, principal, leaseGeneration, claimOperationId,
    claimReceipt.startReservationId, claimReceipt.executionPermitJti,
  )) {
    const renewAssertion = await workerAssertion(env, principal, "renewLease", taskId);
    const renewed = await ledger.renewLease({
      taskId, tenantId: principal.tenantId, projectId: principal.projectId,
      workerId: principal.executorId, workerAssertion: renewAssertion,
      leaseGeneration, leaseMs: MAX_LEASE_MS, now: Date.now(),
    });
    if (!renewed?.renewed) return json(409, { started: false, reason: renewed?.reason ?? "LEASE_FENCE_MISMATCH" });
    return json(200, { started: true, replay: true, task: current, leaseUntil: renewed.leaseUntil });
  }
  if (current.state !== "SCHEDULED" || current.version !== expectedVersion) {
    return json(409, { started: false, reason: "TASK_VERSION_OR_STATE_CONFLICT", task: current });
  }
  const renewAssertion = await workerAssertion(env, principal, "renewLease", taskId);
  const renewed = await ledger.renewLease({
    taskId, tenantId: principal.tenantId, projectId: principal.projectId,
    workerId: principal.executorId, workerAssertion: renewAssertion,
    leaseGeneration, leaseMs: MAX_LEASE_MS, now: Date.now(),
  });
  if (!renewed?.renewed) return json(409, { started: false, reason: renewed?.reason ?? "LEASE_FENCE_MISMATCH" });

  const assertion = await workerAssertion(env, principal, "transitionTask", taskId);
  const now = Date.now();
  const result = await ledger.transitionTask({
    taskId, tenantId: principal.tenantId, projectId: principal.projectId,
    expectedVersion, expectedState: "SCHEDULED", nextState: "RUNNING",
    actor: { id: principal.executorId, role: "agent", authenticated: true, identityVerified: true },
    evidence: {
      executorStart: {
        executorId: principal.executorId,
        leaseGeneration,
        claimOperationId,
        startReservationId: claimReceipt.startReservationId,
        executionPermitJti: claimReceipt.executionPermitJti,
        startedAt: now,
      },
    },
    now,
    workerId: principal.executorId,
    workerAssertion: assertion,
    leaseGeneration,
  });
  if (!result?.updated) return json(409, { started: false, reason: result?.reason ?? "TASK_START_REJECTED" });
  return json(200, { started: true, replay: false, task: result.task, leaseUntil: renewed.leaseUntil });
}

async function verify(requestBody, env, principal) {
  if (!exactKeys(requestBody, [
    "taskId", "leaseGeneration", "expectedVersion", "runId", "resultDigest", "summary", "outcome",
  ])) {
    return error(400, "INVALID_REQUEST", "Verification request fields are invalid.");
  }
  const taskId = identifier(requestBody.taskId, "taskId");
  const leaseGeneration = positiveInteger(requestBody.leaseGeneration, "leaseGeneration");
  const expectedVersion = positiveInteger(requestBody.expectedVersion, "expectedVersion");
  const runId = identifier(requestBody.runId, "runId");
  if (typeof requestBody.resultDigest !== "string" || !SHA256.test(requestBody.resultDigest) ||
      typeof requestBody.summary !== "string" || requestBody.summary.length > MAX_SUMMARY_CHARS ||
      !["success", "failed"].includes(requestBody.outcome)) {
    return error(400, "INVALID_EXECUTION_EVIDENCE", "Execution evidence is invalid or exceeds its size limit.");
  }
  if (await sha256Hex(requestBody.summary) !== requestBody.resultDigest) {
    return error(400, "EXECUTION_EVIDENCE_DIGEST_MISMATCH", "Execution evidence digest does not match its summary.");
  }

  const ledger = ledgerFor(env);
  const current = ledger.getTask({ taskId, tenantId: principal.tenantId, projectId: principal.projectId });
  if (!current) return error(404, "TASK_NOT_FOUND", "Task was not found in the authenticated scope.");
  assertScopeTask(current, principal, taskId);
  const outcome = requestBody.outcome;
  const nextState = outcome === "success" ? "VERIFYING" : "BLOCKED";

  if (!sameExecutionEvidence(current, principal, leaseGeneration, runId, requestBody.resultDigest, outcome)) {
    if (current.state !== "RUNNING" || current.version !== expectedVersion) {
      return json(409, { updated: false, released: false, reason: "TASK_VERSION_OR_STATE_CONFLICT", task: current });
    }
    const renewAssertion = await workerAssertion(env, principal, "renewLease", taskId);
    const renewed = await ledger.renewLease({
      taskId, tenantId: principal.tenantId, projectId: principal.projectId,
      workerId: principal.executorId, workerAssertion: renewAssertion,
      leaseGeneration, leaseMs: MAX_LEASE_MS, now: Date.now(),
    });
    if (!renewed?.renewed) {
      return json(409, { updated: false, released: false, reason: renewed?.reason ?? "LEASE_FENCE_MISMATCH" });
    }

    const assertion = await workerAssertion(env, principal, "transitionTask", taskId);
    const now = Date.now();
    const result = await ledger.transitionTask({
      taskId, tenantId: principal.tenantId, projectId: principal.projectId,
      expectedVersion, expectedState: "RUNNING", nextState,
      actor: { id: principal.executorId, role: "agent", authenticated: true, identityVerified: true },
      evidence: {
        executionReceipt: {
          executorId: principal.executorId,
          leaseGeneration,
          runId,
          resultDigest: requestBody.resultDigest,
          summary: requestBody.summary,
          outcome,
          completedAt: now,
        },
      },
      now,
      workerId: principal.executorId,
      workerAssertion: assertion,
      leaseGeneration,
    });
    if (!result?.updated) {
      return json(409, { updated: false, released: false, reason: result?.reason ?? "TASK_VERIFY_REJECTED" });
    }
  }

  const releaseAssertion = await workerAssertion(env, principal, "releaseLease", taskId);
  const released = await ledger.releaseLease({
    taskId, tenantId: principal.tenantId, projectId: principal.projectId,
    workerId: principal.executorId, workerAssertion: releaseAssertion,
    leaseGeneration, now: Date.now(),
  });
  if (!released?.released) {
    return json(409, { updated: true, released: false, reason: released?.reason ?? "LEASE_RELEASE_UNCONFIRMED" });
  }
  const finalTask = ledger.getTask({ taskId, tenantId: principal.tenantId, projectId: principal.projectId });
  return json(200, { updated: true, released: true, replay: current.state === nextState, task: finalTask });
}

async function release(requestBody, env, principal) {
  if (!exactKeys(requestBody, ["taskId", "leaseGeneration"])) {
    return error(400, "INVALID_REQUEST", "Release request fields are invalid.");
  }
  const taskId = identifier(requestBody.taskId, "taskId");
  const leaseGeneration = positiveInteger(requestBody.leaseGeneration, "leaseGeneration");
  const assertion = await workerAssertion(env, principal, "releaseLease", taskId);
  const result = await ledgerFor(env).releaseLease({
    taskId, tenantId: principal.tenantId, projectId: principal.projectId,
    workerId: principal.executorId, workerAssertion: assertion,
    leaseGeneration, now: Date.now(),
  });
  return json(result?.released ? 200 : 409, result);
}

export async function handleExecutorRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX)) return null;
  if (request.headers.has("origin")) {
    return error(403, "BROWSER_ORIGIN_NOT_ALLOWED", "Executor API is server-to-server only.");
  }
  if (request.method !== "POST") {
    return error(405, "METHOD_NOT_ALLOWED", "POST is required.");
  }
  if ((request.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return error(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
  }

  const route = url.pathname.slice(PREFIX.length);
  if (!["claim", "renew", "start", "verify", "release"].includes(route)) {
    return error(404, "NOT_FOUND", "Executor API route was not found.");
  }

  let principal;
  try {
    const auth = await authenticateExecutor(request, env);
    if (auth.error) return auth.error;
    principal = auth.principal;
  } catch {
    return error(503, "EXECUTOR_REGISTRY_UNAVAILABLE", "Executor credential registry is unavailable.");
  }

  let body;
  try {
    body = await readJsonLimited(request);
    if (!isRecord(body)) throw Object.assign(new Error("JSON object required."), { status: 400 });
  } catch (failure) {
    return error(failure?.status ?? 400, failure?.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST",
      failure?.status === 413 ? "Request body exceeds the size limit." : "Request JSON is invalid.");
  }

  try {
    if (route === "claim") return await claim(body, env, principal);
    if (route === "renew") return await renew(body, env, principal);
    if (route === "start") return await start(body, env, principal);
    if (route === "verify") return await verify(body, env, principal);
    return await release(body, env, principal);
  } catch (failure) {
    const code = typeof failure?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(failure.code)
      ? failure.code
      : "EXECUTOR_OPERATION_FAILED";
    const status = Number.isSafeInteger(failure?.status) ? failure.status : 503;
    return error(status, code, status === 400 ? "Executor request is invalid." : "Executor operation could not be completed.");
  }
}
