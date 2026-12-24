import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import {
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "./caller-identity.js";

const ROUTE = "/internal/v1/ledger";
const LEDGER_OBJECT_NAME = "orchestrator-ledger-v1";
const MAX_REQUEST_BYTES = 64 * 1024;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const HUMAN_PRINCIPAL = /^oidc:v1:[a-f0-9]{64}$/;
const OPERATIONS = new Set([
  "prepareRegistryClaimForAdmission",
  "createScheduledTask",
  "createHumanTask",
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

function ledgerFromEnvironment(env) {
  const binding = env?.ORCHESTRATOR_LEDGER;
  if (!binding || typeof binding.idFromName !== "function" || typeof binding.get !== "function") {
    throw Object.assign(new Error("Ledger binding is unavailable."), { status: 503 });
  }
  const id = binding.idFromName(LEDGER_OBJECT_NAME);
  const ledger = binding.get(id);
  if (!ledger) throw Object.assign(new Error("Ledger binding is unavailable."), { status: 503 });
  return ledger;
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
  const schedulerAssertion = await createAgentWorkerAssertion(assertionKeys, assertionKid, {
    subject: "orchestrator-scheduler",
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
    schedulerAssertion,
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
  const ledger = ledgerFromEnvironment(env);
  if (operation === "prepareRegistryClaimForAdmission") {
    const result = await prepareRegistryClaimForAdmission(input, { ...caller, ...actor }, env, ledger, nowMs);
    return json({ result });
  }
  if (operation === "createScheduledTask") {
    return json({ error: "scheduler_admission_not_ready" }, 503);
  }
  if (operation === "createHumanTask") {
    return json({ error: "tenant_directory_private_rpc_not_approved" }, 503);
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
