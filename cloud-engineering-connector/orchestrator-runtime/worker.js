import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
  createScheduledWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import {
  admissionTextDigest,
  decodeTaskAdmissionGrantClaims,
  normalizeTaskForAdmission,
  taskAdmissionDigest,
  verifyPlatformAdmissionProofs,
  verifyTaskAdmissionGrant,
} from "../orchestrator-admission.js";
import {
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "./caller-identity.js";

const ROUTE = "/internal/v1/ledger";
const LEDGER_OBJECT_NAME = "platform-task-admission-global-v1";
const MAX_REQUEST_BYTES = 64 * 1024;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const HUMAN_PRINCIPAL = /^oidc:v1:[a-f0-9]{64}$/;
const OPERATIONS = new Set([
  "prepareRegistryClaimForAdmission",
  "createScheduledTask",
  "createHumanTask",
  "applyMembershipRevocationFence",
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireIdentifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw Object.assign(new TypeError(field + " is invalid."), { status: 400 });
  }
  return value;
}

function requireRecord(value, field) {
  if (!isRecord(value)) {
    throw Object.assign(new TypeError(field + " must be an object."), { status: 400 });
  }
  return value;
}

function compareKeyNames(left, right) {
  return left.localeCompare(right, "en");
}

function assertExactKeys(input, required, field = "input") {
  const actual = Object.keys(input).sort(compareKeyNames);
  const expected = [...required].sort(compareKeyNames);
  if (actual.length !== expected.length ||
      actual.some((key, index) => key !== expected[index])) {
    throw Object.assign(new TypeError(field + " contains missing or unexpected fields."), { status: 400 });
  }
}

function readAdmissionKeyPolicy(env) {
  const publicKeys = env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS;
  const policyText = env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY;
  if (typeof publicKeys !== "string" || publicKeys.length < 1 ||
      typeof policyText !== "string" || policyText.length < 1 || policyText.length > 8192) {
    throw Object.assign(new Error("Platform Admission verification configuration is unavailable."), { status: 503 });
  }
  let policy;
  try { policy = JSON.parse(policyText); } catch {
    throw Object.assign(new Error("Platform Admission key policy is invalid."), { status: 503 });
  }
  if (!isRecord(policy) || Object.keys(policy).length !== 2 ||
      !Number.isSafeInteger(policy.keysetVersion) || policy.keysetVersion < 1 ||
      !isRecord(policy.keyStatusSet)) {
    throw Object.assign(new Error("Platform Admission key policy is invalid."), { status: 503 });
  }
  return { publicKeys, policy };
}

function authorizeCaller(operation, input, caller) {
  if (operation === "prepareRegistryClaimForAdmission" || operation === "createScheduledTask") {
    if (caller.role !== "scheduler" || caller.principalId !== "orchestrator-scheduler") {
      throw Object.assign(new Error("Scheduler caller is not authorized for this operation."), { status: 403 });
    }
    return { actorId: caller.principalId, actorRole: "scheduler" };
  }
  if (operation === "createHumanTask") {
    if (caller.role !== "mcp_ingress" || !HUMAN_PRINCIPAL.test(caller.principalId) ||
        input.principalId !== caller.principalId) {
      throw Object.assign(new Error("MCP ingress caller is not authorized for this human Principal."), { status: 403 });
    }
    return { actorId: caller.principalId, actorRole: "human_oidc" };
  }
  if (operation === "applyMembershipRevocationFence") {
    if (caller.role !== "tenant_control" || caller.principalId !== "tenant-directory-control") {
      throw Object.assign(new Error("Tenant control caller is not authorized for membership revocation."), { status: 403 });
    }
    return { actorId: caller.principalId, actorRole: "tenant_control" };
  }
  throw Object.assign(new Error("Runtime operation is not authorized."), { status: 403 });
}

function assertNoCallerMintedCapability(input, operation) {
  for (const field of ["workerAssertion", "orchestratorAssertion", "now"]) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      throw Object.assign(new TypeError("Caller-supplied " + field + " is forbidden."), { status: 400 });
    }
  }
  if (operation === "prepareRegistryClaimForAdmission" &&
      ["schedulerAssertion", "directoryReceipt", "admissionGrant"].some(field =>
        Object.prototype.hasOwnProperty.call(input, field))) {
    throw Object.assign(new TypeError("Registry preparation proofs are minted or resolved by the Runtime/Ledger."), { status: 400 });
  }
}

async function readJsonLimited(request) {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_REQUEST_BYTES)) {
    throw Object.assign(new Error("Request body exceeds the limit."), { status: 413 });
  }
  if (!request.body) throw Object.assign(new TypeError("Request body is required."), { status: 400 });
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
        throw Object.assign(new Error("Request body exceeds the limit."), { status: 413 });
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
    throw Object.assign(new TypeError("Request body must be valid UTF-8 JSON."), { status: 400 });
  }
}

function ledgerFromEnvironment(env, objectName = LEDGER_OBJECT_NAME) {
  if (env?.ORCHESTRATOR_LEDGER_ID !== LEDGER_OBJECT_NAME) {
    throw Object.assign(new Error("Ledger object identity is not configured for the existing Scheduler Ledger."), {
      status: 503,
    });
  }
  if (typeof objectName !== "string" || !IDENTIFIER.test(objectName)) {
    throw Object.assign(new Error("Ledger object name is invalid."), { status: 400 });
  }
  const binding = env?.ORCHESTRATOR_LEDGER;
  if (!binding || typeof binding.idFromName !== "function" || typeof binding.get !== "function") {
    throw Object.assign(new Error("Ledger binding is unavailable."), { status: 503 });
  }
  const id = binding.idFromName(objectName);
  const ledger = binding.get(id);
  if (!ledger) throw Object.assign(new Error("Ledger binding is unavailable."), { status: 503 });
  return ledger;
}

async function createScheduledTask(input, caller, env, ledger, nowMs) {
  assertExactKeys(input, [
    "task", "idempotencyKey", "inputHash", "admissionGrant",
    "schedulerAssertion", "directoryReceipt",
  ]);
  let task;
  let decoded;
  try {
    task = normalizeTaskForAdmission(input.task);
    decoded = decodeTaskAdmissionGrantClaims(input.admissionGrant);
  } catch {
    throw Object.assign(new Error("Platform Admission Grant or Task is invalid."), { status: 403 });
  }
  const idempotencyKey = requireIdentifier(input.idempotencyKey, "input.idempotencyKey");
  const inputHash = input.inputHash;
  if (typeof inputHash !== "string" || !/^[a-f0-9]{64}$/.test(inputHash) ||
      typeof input.schedulerAssertion !== "string" || input.schedulerAssertion.length < 1 ||
      typeof input.directoryReceipt !== "string" || input.directoryReceipt.length < 1) {
    throw Object.assign(new Error("Scheduled admission proof envelope is invalid."), { status: 403 });
  }
  const claims = decoded.claims;
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
  const expected = {
    principalId: claims.sub,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    action: claims.action,
    resourceDigest: claims.resourceDigest,
    idempotencyKeyDigest,
    inputHash,
    membershipId: claims.membershipId,
    membershipVersion: claims.membershipVersion,
    policyScopeEpoch: claims.policyScopeEpoch,
    policyRuleVersion: claims.policyRuleVersion,
    policyRuleResourceDigest: claims.policyRuleResourceDigest,
    policyDecisionId: claims.policyDecisionId,
    admissionId: claims.admissionId,
    ...(claims.registryLinkageDigest === undefined ? {} : {
      registryLinkageDigest: claims.registryLinkageDigest,
    }),
    ...(claims.admissionMode === undefined ? {} : {
      admissionMode: claims.admissionMode,
    }),
    requestDigest: claims.requestDigest,
    schedulerAssertionDigest: claims.schedulerAssertionDigest,
    directoryReceiptDigest: claims.directoryReceiptDigest,
    signerKeysetVersion: claims.signerKeysetVersion,
    jti: claims.jti,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
    nowMs,
  };
  const schedulerPublicKeys = env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS;
  const directoryPublicKeys = env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS;
  if (typeof schedulerPublicKeys !== "string" || schedulerPublicKeys.length < 1 ||
      typeof directoryPublicKeys !== "string" || directoryPublicKeys.length < 1) {
    throw Object.assign(new Error("Platform Admission proof verification keys are unavailable."), { status: 503 });
  }
  try {
    const proofs = await verifyPlatformAdmissionProofs({
      trustedSchedulerPublicKeys: schedulerPublicKeys,
      trustedDirectoryPublicKeys: directoryPublicKeys,
      schedulerAssertion: input.schedulerAssertion,
      directoryReceipt: input.directoryReceipt,
      nowMs,
    }, expected);
    if (proofs.requestDigest !== claims.requestDigest ||
        proofs.schedulerAssertionDigest !== claims.schedulerAssertionDigest ||
        proofs.directoryReceiptDigest !== claims.directoryReceiptDigest) {
      throw new Error("Platform Admission proof digest mismatch.");
    }
    const keyPolicy = readAdmissionKeyPolicy(env);
    await verifyTaskAdmissionGrant(keyPolicy.publicKeys, input.admissionGrant, expected, keyPolicy.policy);
  } catch (error) {
    if (error?.status === 503) throw error;
    throw Object.assign(new Error("Platform Admission Grant or signed proofs are invalid."), { status: 403 });
  }
  const ledgerAssertionKeys = env.LEDGER_WORKER_ASSERTION_KEYS;
  const ledgerAssertionKid = env.LEDGER_WORKER_ASSERTION_ACTIVE_KID;
  if (typeof ledgerAssertionKeys !== "string" || ledgerAssertionKeys.length < 1 ||
      typeof ledgerAssertionKid !== "string" || !IDENTIFIER.test(ledgerAssertionKid)) {
    throw Object.assign(new Error("Ledger worker assertion signing is unavailable."), { status: 503 });
  }
  const workerAssertion = await createScheduledWorkerAssertion(ledgerAssertionKeys, ledgerAssertionKid, {
    subject: "orchestrator-runtime",
    role: "system",
    operation: "createTask",
    nowMs,
  });
  const privateKeySet = env.ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS;
  const activeKid = env.ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID;
  if (typeof privateKeySet !== "string" || privateKeySet.length < 1 ||
      typeof activeKid !== "string" || !IDENTIFIER.test(activeKid)) {
    throw Object.assign(new Error("Runtime signing is unavailable."), { status: 503 });
  }
  const orchestratorAssertion = await createOrchestratorWorkerAssertion(privateKeySet, activeKid, {
    subject: "orchestrator-runtime",
    operation: "createScheduledTask",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    actorId: caller.principalId,
    actorRole: caller.role,
    jti: caller.jti,
    nowMs,
  });
  if (typeof ledger.createTask !== "function") {
    throw Object.assign(new Error("Ledger scheduled Task operation is unavailable."), { status: 503 });
  }
  return ledger.createTask({
    task,
    idempotencyKey,
    inputHash,
    now: nowMs,
    workerId: "orchestrator-runtime",
    workerAssertion,
    schedulerAssertion: input.schedulerAssertion,
    directoryReceipt: input.directoryReceipt,
    admissionGrant: input.admissionGrant,
    orchestratorAssertion,
  });
}

async function applyMembershipRevocationFence(input, caller, env, nowMs) {
  assertExactKeys(input, ["tenantId", "transitionId", "transitionAssertion"]);
  const tenantId = requireIdentifier(input.tenantId, "input.tenantId");
  const transitionId = requireIdentifier(input.transitionId, "input.transitionId");
  if (typeof input.transitionAssertion !== "string" ||
      input.transitionAssertion.length < 1 || input.transitionAssertion.length > 8192) {
    throw Object.assign(new Error("Tenant authorization transition assertion is invalid."), { status: 403 });
  }
  const workerAssertionKeys = env.LEDGER_WORKER_ASSERTION_KEYS;
  const workerAssertionKid = env.LEDGER_WORKER_ASSERTION_ACTIVE_KID;
  if (typeof workerAssertionKeys !== "string" || workerAssertionKeys.length < 1 ||
      typeof workerAssertionKid !== "string" || !IDENTIFIER.test(workerAssertionKid)) {
    throw Object.assign(new Error("Ledger worker assertion signing is unavailable."), { status: 503 });
  }
  let workerAssertion;
  try {
    workerAssertion = await createScheduledWorkerAssertion(workerAssertionKeys, workerAssertionKid, {
      subject: "orchestrator-runtime",
      role: "system",
      operation: "applyMembershipRevocationFence",
      nowMs,
    });
  } catch {
    throw Object.assign(new Error("Ledger worker assertion signing is unavailable."), { status: 503 });
  }
  const privateKeySet = env.ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS;
  const activeKid = env.ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID;
  if (typeof privateKeySet !== "string" || privateKeySet.length < 1 ||
      typeof activeKid !== "string" || !IDENTIFIER.test(activeKid)) {
    throw Object.assign(new Error("Runtime signing is unavailable."), { status: 503 });
  }
  let orchestratorAssertion;
  try {
    orchestratorAssertion = await createOrchestratorWorkerAssertion(privateKeySet, activeKid, {
      subject: "orchestrator-runtime",
      operation: "applyMembershipRevocationFence",
      tenantId,
      projectId: null,
      taskId: null,
      transitionId,
      actorId: caller.principalId,
      actorRole: caller.role,
      jti: caller.jti,
      nowMs,
    });
  } catch {
    throw Object.assign(new Error("Runtime Ledger assertion signing is unavailable."), { status: 503 });
  }
  // Preserve the existing tenant-keyed Ledger identity used by MCP control.
  // Scheduler/Admission continues to use the single global Ledger name.
  const ledger = ledgerFromEnvironment(env, tenantId);
  if (typeof ledger.applyMembershipRevocationFence !== "function") {
    throw Object.assign(new Error("Ledger membership revocation operation is unavailable."), { status: 503 });
  }
  return ledger.applyMembershipRevocationFence({
    transitionAssertion: input.transitionAssertion,
    expectedTenantId: tenantId,
    expectedTransitionId: transitionId,
    workerAssertion,
    orchestratorAssertion,
    now: nowMs,
  });
}

async function prepareRegistryClaimForAdmission(input, caller, env, ledger, nowMs) {
  const tenantId = requireIdentifier(input.tenantId, "input.tenantId");
  const projectId = requireIdentifier(input.projectId, "input.projectId");
  const taskId = requireIdentifier(input.taskId, "input.taskId");
  const assertionKeys = env.LEDGER_WORKER_ASSERTION_KEYS;
  const assertionKid = env.LEDGER_WORKER_ASSERTION_ACTIVE_KID;
  if (typeof assertionKeys !== "string" || assertionKeys.length < 1 ||
      typeof assertionKid !== "string" || !IDENTIFIER.test(assertionKid)) {
    throw Object.assign(new Error("Ledger worker assertion signing is unavailable."), { status: 503 });
  }
  const runtimeAssertion = await createAgentWorkerAssertion(assertionKeys, assertionKid, {
    subject: "orchestrator-runtime",
    operation: "prepareRegistryClaimForAdmission",
    tenantId,
    projectId,
    taskId,
    nowMs,
  });
  const privateKeySet = env.ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS;
  const activeKid = env.ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID;
  if (typeof privateKeySet !== "string" || privateKeySet.length < 1 ||
      typeof activeKid !== "string" || !IDENTIFIER.test(activeKid)) {
    throw Object.assign(new Error("Runtime signing is unavailable."), { status: 503 });
  }
  const orchestratorAssertion = await createOrchestratorWorkerAssertion(privateKeySet, activeKid, {
    subject: "orchestrator-runtime",
    operation: "prepareRegistryClaimForAdmission",
    tenantId,
    projectId,
    taskId,
    actorId: caller.principalId,
    actorRole: caller.role,
    jti: caller.jti,
    nowMs,
  });
  if (typeof ledger.prepareRegistryClaimForAdmission !== "function") {
    throw Object.assign(new Error("Ledger Registry preparation operation is unavailable."), { status: 503 });
  }
  return ledger.prepareRegistryClaimForAdmission({
    tenantId,
    projectId,
    taskId,
    runtimeAssertion,
    orchestratorAssertion,
  });
}

async function dispatch(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = new URL(request.url);
  if (url.pathname !== ROUTE) return json({ error: "not_found" }, 404);
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "unsupported_media_type" }, 415);
  }
  if (request.headers.get("x-orchestrator-protocol") !== "1") {
    return json({ error: "invalid_internal_protocol" }, 400);
  }
  const body = await readJsonLimited(request);
  if (!isRecord(body) || Object.keys(body).some(key => !["operation", "input"].includes(key))) {
    return json({ error: "invalid_request_envelope" }, 400);
  }
  const operation = body.operation;
  if (typeof operation !== "string" || !OPERATIONS.has(operation)) {
    return json({ error: "operation_not_allowed" }, 400);
  }
  const input = requireRecord(body.input, "input");
  assertNoCallerMintedCapability(input, operation);
  const callerKeySet = env.ORCHESTRATOR_CALLER_ASSERTION_KEYS;
  if (typeof callerKeySet !== "string" || callerKeySet.length < 1) {
    return json({ error: "caller_authentication_not_configured" }, 503);
  }
  const nowMs = Date.now();
  let caller;
  try {
    const requestSha256 = await runtimeRequestDigest(body);
    caller = await verifyRuntimeCallerAssertion(
      callerKeySet,
      request.headers.get("x-orchestrator-caller-assertion") ?? "",
      { operation, requestSha256, nowMs },
    );
  } catch {
    return json({ error: "caller_authentication_required" }, 401);
  }
  let actor;
  try {
    actor = authorizeCaller(operation, input, caller);
  } catch {
    return json({ error: "caller_not_authorized" }, 403);
  }
  if (operation === "applyMembershipRevocationFence") {
    const result = await applyMembershipRevocationFence(input, caller, env, nowMs);
    return json({ result });
  }
  // Human admission remains deliberately unavailable until the separately
  // approved TenantDirectory named-RPC boundary is implemented. Reject before
  // resolving the Ledger binding so this disabled route has no Ledger access.
  if (operation === "createHumanTask") {
    return json({ error: "tenant_directory_private_rpc_not_approved" }, 503);
  }
  const ledger = ledgerFromEnvironment(env);
  if (operation === "prepareRegistryClaimForAdmission") {
    assertExactKeys(input, ["tenantId", "projectId", "taskId"]);
    const result = await prepareRegistryClaimForAdmission(input, { ...caller, ...actor }, env, ledger, nowMs);
    return json({ result });
  }
  if (operation === "createScheduledTask") {
    const result = await createScheduledTask(input, { ...caller, ...actor }, env, ledger, nowMs);
    return json({ result });
  }
  return json({ error: "operation_not_allowed" }, 400);
}

export default {
  async fetch(request, env) {
    try {
      return await dispatch(request, env);
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
      return json({
        error: status === 400 ? "invalid_request" :
          status === 403 ? "caller_not_authorized" :
          status === 503 ? "runtime_unavailable" : "orchestrator_runtime_failed",
      }, status);
    }
  },
};
