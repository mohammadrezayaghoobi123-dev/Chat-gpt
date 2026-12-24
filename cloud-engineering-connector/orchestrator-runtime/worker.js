import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import { verifyRuntimeCallerAssertion, runtimeRequestDigest } from "./caller-identity.js";
import {
  admissionTextDigest,
  decodeTaskAdmissionGrantClaims,
  normalizeTaskForAdmission,
  taskAdmissionDigest,
  taskAdmissionGrantDigest,
  verifyTaskAdmissionGrant,
} from "../orchestrator-admission.js";

const ROUTE = "/internal/v1/ledger";
const LEDGER_OBJECT_NAME = "orchestrator-ledger-v1";
const MAX_REQUEST_BYTES = 64 * 1024;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const OPERATIONS = new Set([
  "claimGitHubDelivery",
  "createTask",
  "claimTask",
  "transitionTask",
  "recordMessage",
  "advanceAgentRound",
  "renewLease",
  "releaseLease",
  "enqueueOutbox",
  "appendAuditEvent",
  "claimOutbox",
  "failOutbox",
  "completeOutbox",
  "recordOutboxReceipt",
  "recordOutboxDeadLetter",
  "executeOwnerCommand",
]);

const SYSTEM_ACTORS = Object.freeze({
  claimGitHubDelivery: "github-webhook-ingress",
  createTask: "orchestrator-scheduler",
  claimOutbox: "orchestrator-outbox-publisher",
  failOutbox: "orchestrator-outbox-publisher",
  completeOutbox: "orchestrator-outbox-publisher",
  recordOutboxReceipt: "orchestrator-outbox-consumer",
  recordOutboxDeadLetter: "orchestrator-outbox-dlq-archiver",
});

const CALLER_POLICY = Object.freeze({
  claimGitHubDelivery: Object.freeze({ role: "webhook_ingress", principalId: "github-webhook-ingress", keyId: "webhook" }),
  createTask: Object.freeze({ role: "scheduler", principalId: "orchestrator-scheduler", keyId: "scheduler" }),
  claimOutbox: Object.freeze({ role: "outbox_publisher", principalId: "orchestrator-outbox-publisher", keyId: "publisher" }),
  failOutbox: Object.freeze({ role: "outbox_publisher", principalId: "orchestrator-outbox-publisher", keyId: "publisher" }),
  completeOutbox: Object.freeze({ role: "outbox_publisher", principalId: "orchestrator-outbox-publisher", keyId: "publisher" }),
  recordOutboxReceipt: Object.freeze({ role: "outbox_consumer", principalId: "orchestrator-outbox-consumer", keyId: "consumer" }),
  recordOutboxDeadLetter: Object.freeze({ role: "outbox_dlq_archiver", principalId: "orchestrator-outbox-dlq-archiver", keyId: "archiver" }),
  executeOwnerCommand: Object.freeze({ role: "owner_webhook", principalId: "github-owner-webhook", keyId: "owner" }),
});
const AGENT_CALLER_KEY_ID = "agent";
const AGENT_OPERATIONS = new Set([
  "claimTask", "transitionTask", "recordMessage", "advanceAgentRound",
  "renewLease", "releaseLease", "enqueueOutbox", "appendAuditEvent",
]);

function authorizeCaller(operation, input, caller) {
  if (AGENT_OPERATIONS.has(operation)) {
    if (caller.role !== "agent" || caller.keyId !== AGENT_CALLER_KEY_ID || input.workerId !== caller.principalId) {
      throw Object.assign(new Error("Authenticated Agent identity does not match the requested worker."), { status: 403 });
    }
    return caller.principalId;
  }
  const policy = CALLER_POLICY[operation];
  if (!policy || caller.role !== policy.role || caller.principalId !== policy.principalId || caller.keyId !== policy.keyId) {
    throw Object.assign(new Error("Authenticated Runtime caller is not authorized for this operation."), { status: 403 });
  }
  return policy.principalId;
}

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

function assertNoCallerMintedCapability(input) {
  if (Object.prototype.hasOwnProperty.call(input, "workerAssertion") ||
      Object.prototype.hasOwnProperty.call(input, "now")) {
    throw Object.assign(new TypeError("Caller-supplied workerAssertion and now are forbidden."), { status: 400 });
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

async function validateTaskAdmission(input, env, nowMs) {
  const grant = input.admissionGrant;
  if (typeof grant !== "string" || grant.length < 1) {
    throw Object.assign(new Error("Task Admission grant is required."), { status: 403 });
  }
  const publicKeySet = env.TASK_ADMISSION_PUBLIC_KEYS;
  if (typeof publicKeySet !== "string" || publicKeySet.length < 1) {
    throw Object.assign(new Error("Task Admission verification keys are not configured."), { status: 503 });
  }
  try {
    const principalId = requireIdentifier(input.principalId, "input.principalId");
    const task = normalizeTaskForAdmission(input.task);
    const taskDigest = await taskAdmissionDigest(task);
    const idempotencyKeyDigest = await admissionTextDigest(input.idempotencyKey);
    if (typeof input.inputHash !== "string" || !SHA256.test(input.inputHash)) {
      throw new TypeError("Task input hash is invalid.");
    }
    const decoded = decodeTaskAdmissionGrantClaims(grant);
    const claims = decoded.claims;
    if (claims.sub !== principalId ||
        claims.tenantId !== task.tenantId ||
        claims.projectId !== task.projectId ||
        claims.taskId !== task.taskId ||
        claims.taskDigest !== taskDigest ||
        claims.idempotencyKeyDigest !== idempotencyKeyDigest ||
        claims.inputHash !== input.inputHash) {
      throw new TypeError("Task Admission grant does not match the submitted Task.");
    }
    const verifiedClaims = await verifyTaskAdmissionGrant(publicKeySet, grant, {
      principalId,
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      taskDigest,
      idempotencyKeyDigest,
      inputHash: input.inputHash,
      membershipId: claims.membershipId,
      membershipVersion: claims.membershipVersion,
      policyScopeEpoch: claims.policyScopeEpoch,
      policyRuleVersion: claims.policyRuleVersion,
      policyRuleResourceDigest: claims.policyRuleResourceDigest,
      policyDecisionId: claims.policyDecisionId,
      admissionId: claims.admissionId,
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      nowMs,
    });

    // A valid signed grant is not a substitute for current membership/policy
    // state. Recheck the exact task.create decision immediately before Ledger
    // admission; cross-DO atomicity is not claimed.
    const directoryNamespace = env.TENANT_DIRECTORY;
    if (!directoryNamespace || typeof directoryNamespace.idFromName !== "function" ||
        typeof directoryNamespace.get !== "function") {
      throw Object.assign(new Error("Tenant Directory authorization is unavailable."), { status: 503 });
    }
    let decision;
    try {
      const directoryId = directoryNamespace.idFromName(task.tenantId);
      const directory = directoryNamespace.get(directoryId);
      if (!directory || typeof directory.authorizeProjectAction !== "function") {
        throw new Error("Tenant Directory authorization method is unavailable.");
      }
      decision = await directory.authorizeProjectAction({
        tenantId: task.tenantId,
        principalId,
        projectId: task.projectId,
        action: "task.create",
        resourceDigest: taskDigest,
        expectedMembershipVersion: claims.membershipVersion,
      });
    } catch (error) {
      if (error?.code === "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE") {
        throw Object.assign(new Error("Task Admission membership version is stale."), { status: 403 });
      }
      throw Object.assign(new Error("Tenant Directory authorization is unavailable."), { status: 503 });
    }
    if (!isRecord(decision) ||
        decision.effect !== "allow" ||
        decision.principalId !== principalId ||
        decision.tenantId !== task.tenantId ||
        decision.projectId !== task.projectId ||
        decision.action !== "task.create" ||
        decision.resourceDigest !== taskDigest ||
        decision.membershipId !== claims.membershipId ||
        decision.membershipVersion !== claims.membershipVersion ||
        decision.policyScopeEpoch !== claims.policyScopeEpoch ||
        decision.policyRuleVersion !== claims.policyRuleVersion ||
        decision.policyRuleResourceDigest !== claims.policyRuleResourceDigest ||
        decision.decisionId !== claims.policyDecisionId) {
      throw Object.assign(new Error("Current Tenant Directory policy does not authorize this Task."), { status: 403 });
    }

    const admissionEvidence = Object.freeze({
      issuer: verifiedClaims.iss,
      keyId: decoded.keyId,
      jti: verifiedClaims.jti,
      admissionId: verifiedClaims.admissionId,
      grantSha256: await taskAdmissionGrantDigest(grant),
      principalId: verifiedClaims.sub,
      tenantId: verifiedClaims.tenantId,
      projectId: verifiedClaims.projectId,
      taskId: verifiedClaims.taskId,
      taskDigest: verifiedClaims.taskDigest,
      idempotencyKeyDigest: verifiedClaims.idempotencyKeyDigest,
      inputHash: verifiedClaims.inputHash,
      membershipId: verifiedClaims.membershipId,
      membershipVersion: verifiedClaims.membershipVersion,
      policyScopeEpoch: verifiedClaims.policyScopeEpoch,
      policyRuleVersion: verifiedClaims.policyRuleVersion,
      policyRuleResourceDigest: verifiedClaims.policyRuleResourceDigest,
      policyDecisionId: verifiedClaims.policyDecisionId,
      recheckedAt: Date.now(),
      recheckDecisionId: decision.decisionId,
      issuedAt: verifiedClaims.iat,
      expiresAt: verifiedClaims.exp,
    });
    const { principalId: _principalId, ...ledgerInput } = input;
    return { ...ledgerInput, task, admissionEvidence, admissionGrant: grant };
  } catch (error) {
    if (error?.status === 403 || error?.status === 503) throw error;
    throw Object.assign(new Error("Task Admission grant is invalid or does not match the Task."), { status: 403 });
  }
}

function buildCapability(operation, input, scope) {
  const fixedActor = SYSTEM_ACTORS[operation];
  let actorId;
  let tenantId;
  let projectId;
  let taskId;
  let eventScope = {};

  if (operation === "executeOwnerCommand") {
    const ownerContext = requireRecord(input.assertionContext, "input.assertionContext");
    const command = requireRecord(input.command, "input.command");
    actorId = requireIdentifier(ownerContext.actorId, "assertionContext.actorId");
    tenantId = requireIdentifier(scope?.tenantId, "scope.tenantId");
    projectId = requireIdentifier(scope?.projectId, "scope.projectId");
    taskId = requireIdentifier(scope?.taskId, "scope.taskId");
    if (command.taskId !== taskId) {
      throw Object.assign(new TypeError("Owner command Task does not match the authorized scope."), { status: 400 });
    }
  } else if (operation === "claimGitHubDelivery") {
    actorId = fixedActor;
    tenantId = "platform";
    projectId = "github-webhook-ingress";
    taskId = null;
  } else if (operation === "createTask") {
    const task = requireRecord(input.task, "input.task");
    actorId = fixedActor;
    tenantId = requireIdentifier(task.tenantId, "task.tenantId");
    projectId = requireIdentifier(task.projectId, "task.projectId");
    taskId = requireIdentifier(task.taskId, "task.taskId");
  } else if (["claimOutbox", "failOutbox", "completeOutbox"].includes(operation)) {
    actorId = fixedActor;
    tenantId = "platform";
    projectId = "outbox-publisher";
    taskId = null;
    if (input.workerId !== undefined && input.workerId !== fixedActor) {
      throw Object.assign(new TypeError("Outbox Publisher identity is fixed by the Runtime."), { status: 400 });
    }
  } else if (operation === "recordOutboxReceipt") {
    actorId = fixedActor;
    tenantId = requireIdentifier(input.tenantId, "input.tenantId");
    projectId = requireIdentifier(input.projectId, "input.projectId");
    taskId = requireIdentifier(input.taskId, "input.taskId");
    if (input.consumerId !== undefined && input.consumerId !== fixedActor) {
      throw Object.assign(new TypeError("Outbox Consumer identity is fixed by the Runtime."), { status: 400 });
    }
    eventScope = {
      eventId: requireIdentifier(input.eventId, "input.eventId"),
      eventType: requireIdentifier(input.eventType, "input.eventType"),
      idempotencyKey: requireIdentifier(input.idempotencyKey, "input.idempotencyKey"),
      leaseGeneration: input.leaseGeneration,
      createdAt: input.createdAt,
      schemaVersion: input.schemaVersion,
      envelopeSha256: input.envelopeSha256,
    };
    if (!Number.isSafeInteger(eventScope.leaseGeneration) || eventScope.leaseGeneration < 1 ||
        !Number.isSafeInteger(eventScope.createdAt) || eventScope.createdAt < 1 ||
        eventScope.schemaVersion !== 1 || !SHA256.test(eventScope.envelopeSha256 ?? "")) {
      throw Object.assign(new TypeError("Outbox receipt capability scope is invalid."), { status: 400 });
    }
  } else if (operation === "recordOutboxDeadLetter") {
    actorId = fixedActor;
    tenantId = "platform";
    projectId = "outbox-dlq-archiver";
    taskId = null;
    if (input.archiverId !== undefined && input.archiverId !== fixedActor) {
      throw Object.assign(new TypeError("DLQ archiver identity is fixed by the Runtime."), { status: 400 });
    }
  } else {
    actorId = requireIdentifier(input.workerId, "input.workerId");
    tenantId = requireIdentifier(input.tenantId, "input.tenantId");
    projectId = requireIdentifier(input.projectId, "input.projectId");
    taskId = operation === "claimTask" ? null : requireIdentifier(input.taskId, "input.taskId");
  }

  return { actorId, tenantId, projectId, taskId, eventScope };
}

function ledgerInputFor(operation, input, actorId, workerAssertion, now) {
  const { admissionGrant: _admissionGrant, ...nonAdmissionInput } = input;
  const common = { ...nonAdmissionInput, workerAssertion, now };
  if (operation === "createTask") {
    const { principalId: _principalId, ...taskInput } = input;
    return { ...taskInput, workerId: actorId, workerAssertion, now };
  }
  if (operation === "claimGitHubDelivery") return common;
  if (["claimOutbox", "failOutbox", "completeOutbox"].includes(operation)) {
    return { ...common, workerId: actorId };
  }
  if (operation === "recordOutboxReceipt") return { ...common, consumerId: actorId };
  if (operation === "recordOutboxDeadLetter") return { ...common, archiverId: actorId };
  if (operation === "executeOwnerCommand") return common;
  return { ...common, workerId: actorId };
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
  assertNoCallerMintedCapability(input);
  const now = Date.now();
  const callerKeySet = env.ORCHESTRATOR_CALLER_ASSERTION_KEYS;
  if (typeof callerKeySet !== "string" || callerKeySet.length < 1) {
    return json({ error: "caller_authentication_not_configured" }, 503);
  }
  let caller;
  try {
    const requestSha256 = await runtimeRequestDigest(body);
    caller = await verifyRuntimeCallerAssertion(
      callerKeySet,
      request.headers.get("x-orchestrator-caller-assertion") ?? "",
      { operation, requestSha256, nowMs: now },
    );
  } catch {
    return json({ error: "caller_authentication_required" }, 401);
  }
  if (AGENT_OPERATIONS.has(operation)) {
    return json({ error: "agent_identity_provider_unavailable" }, 503);
  }
  if (operation === "executeOwnerCommand") {
    return json({ error: "owner_proof_provider_unavailable" }, 503);
  }
  let actorId;
  try {
    actorId = authorizeCaller(operation, input, caller);
  } catch {
    return json({ error: "caller_not_authorized" }, 403);
  }
  const keySet = env.ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS;
  const activeKid = env.ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID;
  if (typeof keySet !== "string" || keySet.length < 1 ||
      typeof activeKid !== "string" || !IDENTIFIER.test(activeKid)) {
    return json({ error: "runtime_signing_not_configured" }, 503);
  }
  if (!env.ORCHESTRATOR_LEDGER || typeof env.ORCHESTRATOR_LEDGER.idFromName !== "function" ||
      typeof env.ORCHESTRATOR_LEDGER.get !== "function") {
    return json({ error: "ledger_binding_unavailable" }, 503);
  }

  const objectName = typeof env.ORCHESTRATOR_LEDGER_ID === "string" &&
    IDENTIFIER.test(env.ORCHESTRATOR_LEDGER_ID)
    ? env.ORCHESTRATOR_LEDGER_ID
    : LEDGER_OBJECT_NAME;
  const ledgerId = env.ORCHESTRATOR_LEDGER.idFromName(objectName);
  const ledger = env.ORCHESTRATOR_LEDGER.get(ledgerId);
  if (!ledger || typeof ledger[operation] !== "function") {
    return json({ error: "ledger_operation_unavailable" }, 503);
  }

  const dispatchInput = operation === "createTask"
    ? await validateTaskAdmission(input, env, now)
    : input;
  let ownerScope;
  if (operation === "executeOwnerCommand") {
    const command = requireRecord(dispatchInput.command, "input.command");
    const taskId = requireIdentifier(command.taskId, "command.taskId");
    if (typeof ledger.getTaskScope !== "function") {
      return json({ error: "ledger_scope_resolver_unavailable" }, 503);
    }
    const resolved = ledger.getTaskScope({ taskId });
    ownerScope = resolved
      ? { ...resolved, taskId }
      : { tenantId: "platform", projectId: "owner-command", taskId };
  }
  if (AGENT_OPERATIONS.has(operation) && dispatchInput.workerId !== actorId) {
    return json({ error: "caller_actor_mismatch" }, 403);
  }
  const scope = buildCapability(operation, dispatchInput, ownerScope);
  const workerAssertion = await createOrchestratorWorkerAssertion(keySet, activeKid, {
    subject: "orchestrator-runtime",
    operation,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    taskId: scope.taskId,
    actorId: scope.actorId,
    jti: caller.jti,
    ...scope.eventScope,
    ...(operation === "createTask" ? { admissionEvidence: dispatchInput.admissionEvidence } : {}),
    nowMs: now,
  });

  const ledgerInput = ledgerInputFor(operation, dispatchInput, scope.actorId, workerAssertion, now);
  const result = await ledger[operation](ledgerInput);
  return json({ result });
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
        error: status === 400 ? "invalid_request" : "orchestrator_runtime_failed",
      }, status);
    }
  },
};
