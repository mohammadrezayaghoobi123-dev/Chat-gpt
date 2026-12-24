import test from "node:test";
import assert from "node:assert/strict";
import scheduler, { AdmissionIntentQueue } from "../platform-admission-scheduler/worker.js";
import {
  taskAdmissionDigest,
  taskAdmissionProofDigest,
  taskAdmissionRequestDigest,
  verifyPlatformSchedulerAssertion,
} from "../orchestrator-admission.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
  createScheduledWorkerAssertion,
  verifyOrchestratorWorkerAssertion,
  verifyWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import {
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "../orchestrator-runtime/caller-identity.js";

const RUNTIME_CALLER_KEY_SET = JSON.stringify({ scheduler: "cd".repeat(32) });
const RUNTIME_SIGNING_PAIR = await crypto.subtle.generateKey(
  { name: "Ed25519" }, true, ["sign", "verify"],
);
const RUNTIME_SIGNING_PRIVATE_JWK = await crypto.subtle.exportKey("jwk", RUNTIME_SIGNING_PAIR.privateKey);
const RUNTIME_SIGNING_PRIVATE_KEYS = JSON.stringify({ runtime: RUNTIME_SIGNING_PRIVATE_JWK });
const RUNTIME_SIGNING_PUBLIC_JWK = await crypto.subtle.exportKey("jwk", RUNTIME_SIGNING_PAIR.publicKey);
delete RUNTIME_SIGNING_PUBLIC_JWK.d;
const RUNTIME_SIGNING_PUBLIC_KEYS = JSON.stringify({ runtime: RUNTIME_SIGNING_PUBLIC_JWK });

async function digest(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)), c => c.charCodeAt(0));
}

function testProofAtExpiry(prefix, exp, keyId = "directory-key-test") {
  const payload = encodeBase64Url(Buffer.from(canonicalJson({ exp })));
  return prefix + "." + keyId + "." + payload + ".signature";
}

function testProof(prefix, keyId = "directory-key-test") {
  return testProofAtExpiry(prefix, Math.floor(Date.now() / 1000) + 120, keyId);
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function makeQueueStub({ intent = null, completeError = null } = {}) {
  const state = {
    intent, completeError, calls: [], storedProof: null, storedGrant: null,
    grantIssueRequestDigest: intent?.grantIssueRequestDigest ?? null,
    completed: null, released: null,
  };
  return {
    state,
    async enqueueIntent(value) {
      state.calls.push(["enqueue", value]);
      return { accepted: true, replayed: false, intentId: "intent-queue-0001", status: "PENDING" };
    },
    async claimBatch(nowMs, limit, leaseMs) {
      state.calls.push(["claim", nowMs, limit, leaseMs]);
      return state.intent ? [state.intent] : [];
    },
    async storeDirectoryProof(id, lease, proof) {
      state.calls.push(["directory-proof", id, lease]);
      state.storedProof = proof;
      state.grantIssueRequestDigest = "NOT_STARTED";
      return true;
    },
    async markGrantIssueStarted(id, lease, requestDigest) {
      state.calls.push(["grant-issue-started", id, lease, requestDigest]);
      if (state.grantIssueRequestDigest !== "NOT_STARTED" &&
          state.grantIssueRequestDigest !== requestDigest) return false;
      state.grantIssueRequestDigest = requestDigest;
      return true;
    },
    async storeGrant(id, lease, grant, exp, requestDigest) {
      state.calls.push(["grant", id, lease, exp, requestDigest]);
      if (state.grantIssueRequestDigest !== requestDigest) return false;
      state.storedGrant = { grant, exp };
      return true;
    },
    async complete(id, lease, result) {
      state.calls.push(["complete", id, lease, result]);
      if (state.completeError) throw state.completeError;
      state.completed = result;
      return true;
    },
    async release(id, lease, options) {
      state.calls.push(["release", id, lease, options]);
      state.released = options;
      return true;
    },
  };
}

function queueBinding(queue) {
  return { idFromName: name => name, get: name => queue };
}

function runtimeBindings(ledger, ledgerHmacKey) {
  const ledgerAssertionKeys = JSON.stringify({ "ledger-worker-test": ledgerHmacKey });
  return {
    ORCHESTRATOR_CALLER_ASSERTION_KEYS: RUNTIME_CALLER_KEY_SET,
    ORCHESTRATOR_CALLER_ASSERTION_ACTIVE_KID: "scheduler",
    ORCHESTRATOR_RUNTIME: {
      async fetch(request) {
        const body = await request.json();
        const requestSha256 = await runtimeRequestDigest(body);
        const caller = await verifyRuntimeCallerAssertion(
          RUNTIME_CALLER_KEY_SET,
          request.headers.get("x-orchestrator-caller-assertion"),
          { operation: body.operation, requestSha256, nowMs: Date.now() },
        );
        assert.equal(caller.principalId, "orchestrator-scheduler");
        assert.equal(caller.role, "scheduler");
        if (body.operation === "prepareRegistryClaimForAdmission") {
          const runtimeAssertion = await createAgentWorkerAssertion(
            ledgerAssertionKeys,
            "ledger-worker-test",
            {
              subject: "orchestrator-runtime",
              operation: "prepareRegistryClaimForAdmission",
              tenantId: body.input.tenantId,
              projectId: body.input.projectId,
              taskId: body.input.taskId,
              nowMs: Date.now(),
            },
          );
          const orchestratorAssertion = await createOrchestratorWorkerAssertion(
            RUNTIME_SIGNING_PRIVATE_KEYS,
            "runtime",
            {
              subject: "orchestrator-runtime",
              operation: "prepareRegistryClaimForAdmission",
              actorId: caller.principalId,
              actorRole: caller.role,
              jti: caller.jti,
              tenantId: body.input.tenantId,
              projectId: body.input.projectId,
              taskId: body.input.taskId,
              nowMs: Date.now(),
            },
          );
          const result = await ledger.prepareRegistryClaimForAdmission({
            ...body.input,
            runtimeAssertion,
            orchestratorAssertion,
          });
          return Response.json({ result });
        }
        if (body.operation === "createScheduledTask") {
          const workerAssertion = await createScheduledWorkerAssertion(
            ledgerAssertionKeys,
            "ledger-worker-test",
            {
              subject: "orchestrator-runtime",
              role: "system",
              operation: "createTask",
              nowMs: Date.now(),
            },
          );
          const orchestratorAssertion = await createOrchestratorWorkerAssertion(
            RUNTIME_SIGNING_PRIVATE_KEYS,
            "runtime",
            {
              subject: "orchestrator-runtime",
              operation: "createScheduledTask",
              actorId: caller.principalId,
              actorRole: caller.role,
              jti: caller.jti,
              tenantId: body.input.task.tenantId,
              projectId: body.input.task.projectId,
              taskId: body.input.task.taskId,
              nowMs: Date.now(),
            },
          );
          const result = await ledger.createTask({
            ...body.input,
            now: Date.now(),
            workerId: "orchestrator-runtime",
            workerAssertion,
            orchestratorAssertion,
          });
          return Response.json({ result });
        }
        return Response.json({ error: "operation_not_allowed" }, { status: 400 });
      },
    },
  };
}

async function makeTestSchedulerAssertion(
  expected, privateJwk, keyId = "scheduler-key-test",
  exp = Math.floor(Date.now() / 1000) + 120,
) {
  const claims = {
    v: 1,
    iss: "platform-scheduler",
    aud: "platform-admission-signer",
    sub: "orchestrator-scheduler",
    operation: "issueTaskAdmission",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    admissionId: expected.admissionId,
    requestDigest: await taskAdmissionRequestDigest(expected),
    jti: "scheduler-proof-test-" + expected.admissionId,
    iat: exp - 120,
    exp,
  };
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const payload = encodeBase64Url(Buffer.from(canonicalJson(claims)));
  const input = "psa1." + keyId + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(input),
  ));
  return input + "." + encodeBase64Url(signature);
}

async function makeTestDirectoryReceipt(expected, expiresAt, keyId = "directory-key-test") {
  const claims = {
    v: 1,
    iss: "tenant-directory",
    aud: "platform-admission-signer",
    decision: "allow",
    principalId: expected.principalId,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    action: expected.action,
    resourceDigest: expected.resourceDigest,
    taskDigest: expected.taskDigest,
    requestDigest: await taskAdmissionRequestDigest(expected),
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    jti: "directory-proof-test-" + expected.admissionId,
    iat: expiresAt - 120,
    exp: expiresAt,
  };
  return "pdr1." + keyId + "." +
    encodeBase64Url(Buffer.from(canonicalJson(claims))) + ".signature";
}

async function makeDirectoryAuthorizationResponse(body) {
  const schedulerClaims = JSON.parse(Buffer.from(
    body.schedulerAssertion.split(".")[2], "base64url",
  ).toString("utf8"));
  const expiresAt = Math.min(schedulerClaims.exp, Math.floor(Date.now() / 1000) + 120);
  const directoryExpected = {
    ...body.expected,
    membershipId: "membership-scheduler-test",
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-scheduler-test",
    expiresAt,
  };
  const directoryReceipt = await makeTestDirectoryReceipt(directoryExpected, expiresAt);
  return Response.json({
    directoryReceipt,
    directoryReceiptDigest: await digest(directoryReceipt),
    membershipId: directoryExpected.membershipId,
    membershipVersion: directoryExpected.membershipVersion,
    policyScopeEpoch: directoryExpected.policyScopeEpoch,
    policyRuleVersion: directoryExpected.policyRuleVersion,
    policyRuleResourceDigest: directoryExpected.policyRuleResourceDigest,
    policyDecisionId: directoryExpected.policyDecisionId,
    expiresAt,
  }, { status: 201 });
}

async function makeExpectedAdmission(fixture, admissionId, expiresAt) {
  const taskDigest = await taskAdmissionDigest(fixture.task);
  return {
    principalId: fixture.admissionIntent.principalId,
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
    taskDigest,
    action: "task.create",
    resourceDigest: await digest(canonicalJson({
      taskId: fixture.task.taskId,
      taskDigest,
      inputHash: fixture.inputHash,
    })),
    idempotencyKeyDigest: await digest(fixture.admissionIntent.idempotencyKey),
    inputHash: fixture.inputHash,
    admissionId,
    membershipId: "membership-scheduler-test",
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-scheduler-test",
    expiresAt,
  };
}

async function makeTestGrant(expected, schedulerAssertion, directoryReceipt) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    v: 1,
    iss: "platform-admission-signer",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    action: expected.action,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    resourceDigest: expected.resourceDigest,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    idempotencyKeyDigest: expected.idempotencyKeyDigest,
    inputHash: expected.inputHash,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    admissionId: expected.admissionId,
    requestDigest: await taskAdmissionRequestDigest(expected),
    schedulerAssertionDigest: await taskAdmissionProofDigest(schedulerAssertion),
    signerKeysetVersion: 1,
    directoryReceiptDigest: await taskAdmissionProofDigest(directoryReceipt),
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    jti: "admission-jti-test-" + expected.admissionId,
    iat: now,
    exp: now + 90,
  };
  const token = "ad1.platform-key-test." +
    encodeBase64Url(Buffer.from(canonicalJson(claims))) + ".signature";
  return { grant: token, grantDigest: await digest(token), claims };
}

async function runDirectoryConflict(fixture, queue, errorCode) {
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch() {
        return Response.json({ error: { code: errorCode } }, { status: 409 });
      },
    },
    ...runtimeBindings({
      async prepareRegistryClaimForAdmission() {
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    }, fixture.ledgerHmacKey),
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);
}

function testTask() {
  const now = Date.now();
  return {
    taskId: "task-scheduler-test-001",
    tenantId: "tenant-scheduler-test",
    projectId: "project-scheduler-test",
    state: "RECEIVED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "unassigned",
    agentRound: 0,
    title: "Scheduler event task",
    description: "Only a Scheduled Event may mint a Scheduler Assertion",
  };
}

async function signedIntake(secret, intent) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  const intentDigest = await digest(canonicalJson(intent));
  const message = "POST\n/internal/v1/intents\n" + timestamp + "\n" + nonce + "\n" + intentDigest;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {
    name: "HMAC", hash: "SHA-256",
  }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return new Request("https://scheduler.internal/internal/v1/intents", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-platform-admission-intake-timestamp": timestamp,
      "x-platform-admission-intake-nonce": nonce,
      "x-platform-admission-intake-signature": encodeBase64Url(signature),
    },
    body: JSON.stringify({ intent }),
  });
}

async function schedulerSigningFixture() {
  const schedulerPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const schedulerPrivate = await crypto.subtle.exportKey("jwk", schedulerPair.privateKey);
  const schedulerPublic = await crypto.subtle.exportKey("jwk", schedulerPair.publicKey);
  delete schedulerPublic.alg;
  delete schedulerPublic.d;
  const ledgerHmacKey = "ab".repeat(32);
  const now = Date.now();
  const task = testTask();
  const principalId = "service:shared-mcp-bearer";
  const idempotencyKey = "sched-idem-1";
  const inputHash = await digest(canonicalJson({
    version: 1,
    principalId,
    idempotencyKey,
    task,
  }));
  const admissionIntent = {
    intentId: "intent-scheduler-0001",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    principalId,
    idempotencyKey,
    inputHash,
    task,
    attempt: 1,
    leaseToken: "scheduler-lease-0001",
    admissionId: null,
    expected: null,
    schedulerAssertion: null,
    directoryReceipt: null,
    grant: null,
    grantExpiresAt: null,
  };
  return {
    schedulerPair,
    schedulerPublic,
    schedulerPrivate,
    ledgerHmacKey,
    now,
    task,
    admissionIntent,
    inputHash,
  };
}

test("Scheduler fetch accepts only a timestamped HMAC-authenticated intent and never issues proofs", async () => {
  const secret = "platform-admission-intake-test-secret-0001";
  const queue = makeQueueStub();
  const task = testTask();
  const principalId = "service:shared-mcp-bearer";
  const idempotencyKey = "sched-fetch-1";
  const inputHash = await digest(canonicalJson({ version: 1, principalId, idempotencyKey, task }));
  const intent = { principalId, tenantId: task.tenantId, projectId: task.projectId, task, idempotencyKey, inputHash };
  const request = await signedIntake(secret, intent);
  const response = await scheduler.fetch(request, {
    PLATFORM_ADMISSION_INTAKE_SECRET: secret,
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
  });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true, replayed: false, intentId: "intent-queue-0001", status: "PENDING",
  });
  assert.equal(queue.state.calls.filter(call => call[0] === "enqueue").length, 1);
  assert.equal(queue.state.calls.some(call => call[0] === "directory-proof" || call[0] === "grant"), false);
});

test("Scheduler rejects a forged intake signature before enqueueing any state", async () => {
  const secret = "platform-admission-intake-test-secret-0001";
  const queue = makeQueueStub();
  const task = testTask();
  const principalId = "service:shared-mcp-bearer";
  const idempotencyKey = "sched-forged-1";
  const inputHash = await digest(canonicalJson({ version: 1, principalId, idempotencyKey, task }));
  const intent = { principalId, tenantId: task.tenantId, projectId: task.projectId, task, idempotencyKey, inputHash };
  const valid = await signedIntake(secret, intent);
  const headers = new Headers(valid.headers);
  headers.set("x-platform-admission-intake-signature", encodeBase64Url(new Uint8Array(32)));
  const forged = new Request(valid, { headers });
  const response = await scheduler.fetch(forged, {
    PLATFORM_ADMISSION_INTAKE_SECRET: secret,
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
  });
  assert.equal(response.status, 401);
  assert.equal(queue.state.calls.length, 0);
});

test("Scheduler exposes no public arbitrary route and does not sign from fetch", async () => {
  const queue = makeQueueStub();
  const response = await scheduler.fetch(new Request("https://scheduler.example/public/sign", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claims: { sub: "orchestrator-scheduler" } }),
  }), {
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: "{}",
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
  });
  assert.equal(response.status, 404);
  assert.equal(queue.state.calls.length, 0);
});

test("scheduled handler rejects an invalid ScheduledController shape", async () => {
  await assert.rejects(() => scheduler.scheduled({ cron: "* * * * *" }, {}), /ScheduledController/);
});

test("Registry claim, Directory reservation, authorization, Grant and Ledger admission share one linkage digest", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const order = [];
  const registryLinkageDigest = "d".repeat(64);
  const registryAcceptanceReceiptDigest = "e".repeat(64);
  const claimLeaseUntil = Date.now() + 120_000;
  const registryOperation = {
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
    environment: "staging",
    operationType: "execution_start",
    schedulerNamespace: "scheduler-namespace-001",
    operationId: "registry-operation-001",
    outboxId: "registry-outbox-001",
    attemptNumber: 1,
    requestDigest: "b".repeat(64),
  };
  let preparedBody;
  let reservedBody;
  let authorizedBody;
  let signerBody;
  let issuedGrant;
  let createTaskInput;
  const ledger = {
    async prepareRegistryClaimForAdmission(input) {
      order.push("ledger-claim");
      const verified = await verifyWorkerAssertion(
        JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
        input.runtimeAssertion,
        {
          subject: "orchestrator-runtime",
          role: "agent",
          operation: "prepareRegistryClaimForAdmission",
          tenantId: fixture.task.tenantId,
          projectId: fixture.task.projectId,
          taskId: fixture.task.taskId,
          nowMs: Date.now(),
        },
      );
      assert.equal(verified.operation, "prepareRegistryClaimForAdmission");
      const runtime = await verifyOrchestratorWorkerAssertion(
        RUNTIME_SIGNING_PUBLIC_KEYS,
        input.orchestratorAssertion,
        {
          subject: "orchestrator-runtime",
          role: "orchestrator",
          operation: "prepareRegistryClaimForAdmission",
          actorId: "orchestrator-scheduler",
          actorRole: "scheduler",
          tenantId: fixture.task.tenantId,
          projectId: fixture.task.projectId,
          taskId: fixture.task.taskId,
          nowMs: Date.now(),
        },
      );
      assert.equal(runtime.actorId, "orchestrator-scheduler");
      return {
        registryRequired: true,
        claimed: true,
        status: "CLAIMED",
        registryOperation,
        claimRequestId: "registry-claim-request-001",
        claimAssertionJti: "registry-claim-jti-001",
        claimGeneration: 3,
        claimEventId: "registry-claim-event-001",
        leaseUntil: claimLeaseUntil,
      };
    },
    async createTask(input) {
      order.push("ledger-create");
      createTaskInput = input;
      return { created: false, reason: "TEST_STOP" };
    },
  };
  const directorySigner = {
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.json();
      if (url.pathname.endsWith("/prepare-registry-admission")) {
        order.push("directory-prepare");
        preparedBody = body;
        assert.equal(body.expected.registryLinkageDigest, undefined);
        const verified = await verifyPlatformSchedulerAssertion(
          body.schedulerAssertion,
          body.expected,
          JSON.stringify({ "scheduler-key-test": fixture.schedulerPublic }),
          Date.now(),
          { keyStatusSet: { "scheduler-key-test": { status: "active" } } },
        );
        assert.equal(verified.claims.operation, "issueTaskAdmission");
        return Response.json({
          prepared: true,
          admissionId: body.expected.admissionId,
          tenantId: registryOperation.tenantId,
          operationId: registryOperation.operationId,
          outboxId: registryOperation.outboxId,
          attemptNumber: registryOperation.attemptNumber,
          registryAcceptanceReceiptDigest,
          registryLinkageDigest,
          claimGeneration: 3,
          claimLeaseUntil: claimLeaseUntil,
        }, { status: 200 });
      }
      if (url.pathname.endsWith("/reserve-registry-admission")) {
        order.push("directory-reserve");
        reservedBody = body;
        assert.equal(body.expected.registryLinkageDigest, registryLinkageDigest);
        if (body.expected.expiresAt !== undefined) {
          assert.equal(body.expected.membershipId, "membership-scheduler-test");
        }
        return Response.json({
          reserved: true,
          replay: false,
          admissionId: body.expected.admissionId,
          tenantId: registryOperation.tenantId,
          operationId: registryOperation.operationId,
          outboxId: registryOperation.outboxId,
          attemptNumber: registryOperation.attemptNumber,
          registryAcceptanceReceiptDigest,
          registryLinkageDigest,
          claimGeneration: 3,
          keyId: "reservation-key-01",
          keysetVersion: 1,
        }, { status: 201 });
      }
      if (url.pathname.endsWith("/authorize-registry")) {
        order.push("directory-authorize-registry");
        authorizedBody = body;
        assert.equal(body.expected.registryLinkageDigest, registryLinkageDigest);
        return makeDirectoryAuthorizationResponse(body);
      }
      throw new Error("Unexpected Directory route: " + url.pathname);
    },
  };
  const platformSigner = {
    async fetch(request) {
      order.push("platform-grant");
      signerBody = await request.json();
      const signed = await makeTestGrant(
        signerBody.expected, signerBody.schedulerAssertion, signerBody.directoryReceipt,
      );
      issuedGrant = signed.grant;
      return Response.json({
        grant: signed.grant,
        grantDigest: signed.grantDigest,
      }, { status: 201 });
    },
  };
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: directorySigner,
    PLATFORM_ADMISSION_SIGNER: platformSigner,
    ...runtimeBindings(ledger, fixture.ledgerHmacKey),
  };
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.deepEqual(order, [
    "ledger-claim",
    "directory-prepare",
    "directory-reserve",
    "directory-authorize-registry",
    "platform-grant",
    "ledger-create",
  ]);
  assert.equal(preparedBody.registryAdmission.operationId, registryOperation.operationId);
  assert.equal(preparedBody.expected.registryLinkageDigest, undefined);
  assert.equal(reservedBody.expected.registryLinkageDigest, registryLinkageDigest);
  assert.equal(authorizedBody.expected.registryLinkageDigest, registryLinkageDigest);
  assert.equal(signerBody.expected.registryLinkageDigest, registryLinkageDigest);
  assert.equal(createTaskInput.directoryReceipt, signerBody.directoryReceipt);
  assert.equal(JSON.parse(Buffer.from(createTaskInput.admissionGrant.split(".")[2], "base64url").toString("utf8"))
    .registryLinkageDigest, registryLinkageDigest);
  assert.equal(queue.state.released.retryable, false);
  assert.equal(queue.state.released.code, "TEST_STOP");

  const verifiedRetryProof = await verifyPlatformSchedulerAssertion(
    signerBody.schedulerAssertion,
    signerBody.expected,
    JSON.stringify({ "scheduler-key-test": fixture.schedulerPublic }),
    Date.now(),
    { keyStatusSet: { "scheduler-key-test": { status: "active" } } },
  );
  assert.equal(verifiedRetryProof.claims.operation, "issueTaskAdmission");
  const grantClaims = JSON.parse(Buffer.from(issuedGrant.split(".")[2], "base64url").toString("utf8"));
  const retryIntent = {
    ...fixture.admissionIntent,
    expected: signerBody.expected,
    schedulerAssertion: signerBody.schedulerAssertion,
    directoryReceipt: signerBody.directoryReceipt,
    grant: issuedGrant,
    grantExpiresAt: grantClaims.exp,
    grantIssueRequestDigest: queue.state.grantIssueRequestDigest,
  };
  const retryQueue = makeQueueStub({ intent: retryIntent });
  order.length = 0;
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, {
    ...env,
    ADMISSION_INTENT_QUEUE: queueBinding(retryQueue),
  });
  assert.deepEqual(order, [
    "ledger-claim",
    "directory-prepare",
    "directory-reserve",
    "ledger-create",
  ]);
  assert.equal(retryQueue.state.released.retryable, false);
  assert.equal(retryQueue.state.released.code, "TEST_STOP");

  const downgradeQueue = makeQueueStub({ intent: retryIntent });
  order.length = 0;
  const noRegistryLedger = {
    async prepareRegistryClaimForAdmission() {
      order.push("ledger-no-registry");
      return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
    },
    async createTask() {
      throw new Error("A Registry-linked Grant must never downgrade to ordinary admission.");
    },
  };
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, {
    ...env,
    ADMISSION_INTENT_QUEUE: queueBinding(downgradeQueue),
    ...runtimeBindings(noRegistryLedger, fixture.ledgerHmacKey),
  });
  assert.deepEqual(order, ["ledger-no-registry"]);
  assert.deepEqual(downgradeQueue.state.released, {
    retryable: false,
    code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
  });
});

test("only scheduled handler mints PSA1, obtains Directory Receipt, issues Grant, and calls the Ledger", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const ledgerCalls = [];
  let expectedReceiptDigest;
  let expectedOutboxDigest;
  let schedulerProof;
  let directoryExpected;
  let signerRequest;
  const ledger = {
    async prepareRegistryClaimForAdmission() {
      return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
    },
    async createTask(input) {
      ledgerCalls.push(input);
      const grantDigest = await digest(input.admissionGrant);
      const taskDigest = await taskAdmissionDigest(input.task);
      const idempotencyKeyDigest = await digest(input.idempotencyKey);
      const expected = signerRequest.expected;
      const grantClaims = JSON.parse(Buffer.from(input.admissionGrant.split(".")[2], "base64url").toString("utf8"));
      const issuedAt = grantClaims.iat;
      const admissionReceipt = {
        admissionId: expected.admissionId, jti: grantClaims.jti,
        taskId: input.task.taskId, tenantId: input.task.tenantId, projectId: input.task.projectId,
        principalId: expected.principalId, action: expected.action, resourceDigest: expected.resourceDigest,
        taskDigest, idempotencyKeyDigest, inputHash: input.inputHash,
        membershipId: expected.membershipId, membershipVersion: expected.membershipVersion,
        policyScopeEpoch: expected.policyScopeEpoch, policyRuleVersion: expected.policyRuleVersion,
        policyRuleResourceDigest: expected.policyRuleResourceDigest,
        policyDecisionId: expected.policyDecisionId, issuedAt, expiresAt: grantClaims.exp,
        keyId: "platform-key-test", grantDigest, createdAt: Date.now(),
      };
      const outboxPayload = {
        admissionId: expected.admissionId, tenantId: input.task.tenantId,
        projectId: input.task.projectId, taskId: input.task.taskId,
        principalId: expected.principalId, taskDigest, action: expected.action,
        resourceDigest: expected.resourceDigest, idempotencyKeyDigest, inputHash: input.inputHash,
        membershipId: expected.membershipId, membershipVersion: expected.membershipVersion,
        policyScopeEpoch: expected.policyScopeEpoch, policyRuleVersion: expected.policyRuleVersion,
        policyRuleResourceDigest: expected.policyRuleResourceDigest,
        policyDecisionId: expected.policyDecisionId, grantDigest,
      };
      const key = "task.admitted:" + grantDigest;
      const outboxKey = "tp1:" + input.task.tenantId.length + ":" + input.task.tenantId +
        ":" + input.task.projectId.length + ":" + input.task.projectId + ":" + key.length + ":" + key;
      const event = {
        eventId: "task-admitted-" + grantDigest.slice(0, 40), idempotencyKey: outboxKey,
        taskId: input.task.taskId, tenantId: input.task.tenantId, projectId: input.task.projectId,
        eventType: "task.admitted", payload: outboxPayload, status: "PENDING", attempts: 0,
        leaseWorkerId: null, leaseGeneration: 0, leaseUntil: 0, createdAt: Date.now(),
        updatedAt: Date.now(), retryState: "READY", nextAttemptAt: 0,
        lastErrorCode: null, deadLetteredAt: null,
      };
      expectedReceiptDigest = await digest(canonicalJson(admissionReceipt));
      expectedOutboxDigest = await digest(canonicalJson(event));
      return { created: true, replay: false, task: fixture.task, admissionReceipt,
        outbox: { enqueued: true, event } };
    },
  };
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch(request) {
        directoryExpected = await request.json();
        schedulerProof = directoryExpected.schedulerAssertion;
        const verified = await verifyPlatformSchedulerAssertion(
          schedulerProof,
          directoryExpected.expected,
          JSON.stringify({ "scheduler-key-test": fixture.schedulerPublic }),
          Date.now(),
          { keyStatusSet: { "scheduler-key-test": { status: "active" } } },
        );
        assert.equal(verified.claims.operation, "issueTaskAdmission");
        return Response.json({
          directoryReceipt: testProof("pdr1"),
          directoryReceiptDigest: "1".repeat(64),
          membershipId: "membership-scheduler-test",
          membershipVersion: 1,
          policyScopeEpoch: 1,
          policyRuleVersion: 1,
          policyRuleResourceDigest: "*",
          policyDecisionId: "policy-scheduler-test",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        }, { status: 201 });
      },
    },
    PLATFORM_ADMISSION_SIGNER: {
      async fetch(request) {
        signerRequest = await request.json();
        const signed = await makeTestGrant(
          signerRequest.expected, signerRequest.schedulerAssertion, signerRequest.directoryReceipt,
        );
        return Response.json({
          grant: signed.grant,
          grantDigest: signed.grantDigest,
        }, { status: 201 });
      },
    },
    ...runtimeBindings(ledger, fixture.ledgerHmacKey),
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.equal(typeof schedulerProof, "string");
  assert.equal(schedulerProof.startsWith("psa1.scheduler-key-test."), true);
  assert.equal(directoryExpected.expected.membershipId, undefined);
  assert.equal(typeof signerRequest.directoryReceipt, "string");
  assert.equal(signerRequest.expected.membershipId, "membership-scheduler-test");
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].workerId, "orchestrator-runtime");
  assert.equal(typeof ledgerCalls[0].workerAssertion, "string");
  assert.equal(ledgerCalls[0].workerAssertion.startsWith("v1."), true);
  await verifyOrchestratorWorkerAssertion(
    RUNTIME_SIGNING_PUBLIC_KEYS,
    ledgerCalls[0].orchestratorAssertion,
    {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "createScheduledTask",
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: ledgerCalls[0].orchestratorAssertion ? undefined : "invalid",
      tenantId: fixture.task.tenantId,
      projectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      nowMs: Date.now(),
    },
  );
  assert.equal(ledgerCalls[0].task.taskId, fixture.task.taskId);
  assert.equal(ledgerCalls[0].schedulerAssertion, schedulerProof);
  assert.equal(ledgerCalls[0].directoryReceipt, signerRequest.directoryReceipt);
  assert.equal(ledgerCalls[0].admissionGrant.startsWith("ad1."), true);
  assert.deepEqual(queue.state.completed, {
    taskId: fixture.task.taskId, tenantId: fixture.task.tenantId, projectId: fixture.task.projectId,
    created: true, replay: false, admissionId: signerRequest.expected.admissionId,
    evidenceVersion: 1, admissionReceiptDigest: expectedReceiptDigest,
    outboxEventDigest: expectedOutboxDigest,
  });
  assert.equal(queue.state.released, null);

  const transientQueue = makeQueueStub({
    intent: fixture.admissionIntent,
    completeError: new Error("Transient Durable Object completion RPC failure"),
  });
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, {
    ...env,
    ADMISSION_INTENT_QUEUE: queueBinding(transientQueue),
  });
  assert.equal(transientQueue.state.completed, null);
  assert.equal(transientQueue.state.released.retryable, true);
  assert.equal(transientQueue.state.released.code, "SCHEDULER_DEPENDENCY_UNAVAILABLE");
});


test("Scheduler blocks a successful Ledger response when its immutable Admission Receipt is absent", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const directoryExpiry = Math.floor(Date.now() / 1000) + 120;
  fixture.admissionIntent.expected = await makeExpectedAdmission(
    fixture, "admission-scheduler-test", directoryExpiry,
  );
  fixture.admissionIntent.schedulerAssertion = await makeTestSchedulerAssertion(
    fixture.admissionIntent.expected, fixture.schedulerPrivate,
  );
  const schedulerExpiry = JSON.parse(Buffer.from(
    fixture.admissionIntent.schedulerAssertion.split(".")[2], "base64url",
  ).toString("utf8")).exp;
  fixture.admissionIntent.expected.expiresAt = Math.min(directoryExpiry, schedulerExpiry);
  fixture.admissionIntent.directoryReceipt = await makeTestDirectoryReceipt(
    fixture.admissionIntent.expected, fixture.admissionIntent.expected.expiresAt,
  );
  const existingGrant = await makeTestGrant(
    fixture.admissionIntent.expected,
    fixture.admissionIntent.schedulerAssertion,
    fixture.admissionIntent.directoryReceipt,
  );
  fixture.admissionIntent.grant = existingGrant.grant;
  fixture.admissionIntent.grantExpiresAt = existingGrant.claims.exp;
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    ...runtimeBindings({
      async prepareRegistryClaimForAdmission() {
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
      async createTask() { return { created: true, replay: false, task: fixture.task }; },
    }, fixture.ledgerHmacKey),
  };
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.equal(queue.state.completed, null);
  assert.deepEqual(queue.state.released, {
    retryable: false, code: "TASK_ADMISSION_EVIDENCE_INVALID",
  });
});

test("retries a stale Tenant membership 409 with proofs cleared", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  await runDirectoryConflict(fixture, queue, "TENANT_MEMBERSHIP_STALE");
  assert.deepEqual(queue.state.released, {
    retryable: true,
    code: "TENANT_MEMBERSHIP_STALE",
    clearProofs: true,
  });
});

test("keeps unrelated Directory 409 responses terminal", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  await runDirectoryConflict(fixture, queue, "DIRECTORY_POLICY_CONFLICT");
  assert.deepEqual(queue.state.released, {
    retryable: false,
    code: "DIRECTORY_POLICY_CONFLICT",
    clearProofs: true,
  });
});

test("reuses the exact stored Directory proof when Signer commits a Grant but its response is lost", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  let directoryCalls = 0;
  let signerCalls = 0;
  let ledgerCalls = 0;
  let persistedGrant = null;
  let firstSignerBody = null;
  const ledger = {
    async prepareRegistryClaimForAdmission() {
      return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
    },
    async createTask() {
      ledgerCalls += 1;
      return { created: false, reason: "TEST_STOP" };
    },
  };
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch(request) {
        directoryCalls += 1;
        const body = await request.json();
        return makeDirectoryAuthorizationResponse(body);
      },
    },
    PLATFORM_ADMISSION_SIGNER: {
      async fetch(request) {
        signerCalls += 1;
        const body = await request.json();
        if (!persistedGrant) {
          firstSignerBody = body;
          persistedGrant = await makeTestGrant(
            body.expected, body.schedulerAssertion, body.directoryReceipt,
          );
          throw new Error("Signer response lost after durable Grant commit.");
        }
        assert.equal(body.schedulerAssertion, firstSignerBody.schedulerAssertion);
        assert.equal(body.directoryReceipt, firstSignerBody.directoryReceipt);
        assert.deepEqual(body.expected, firstSignerBody.expected);
        return Response.json({
          grant: persistedGrant.grant,
          grantDigest: persistedGrant.grantDigest,
        }, { status: 200 });
      },
    },
    ...runtimeBindings(ledger, fixture.ledgerHmacKey),
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now() }, env);
  assert.equal(directoryCalls, 1);
  assert.equal(signerCalls, 1);
  assert.equal(queue.state.storedProof.directoryReceipt, firstSignerBody.directoryReceipt);
  assert.equal(queue.state.storedGrant, null);
  assert.equal(ledgerCalls, 0);
  assert.equal(queue.state.released.retryable, true);
  assert.equal(queue.state.released.code, "SCHEDULER_DEPENDENCY_UNAVAILABLE");

  const retryIntent = {
    ...fixture.admissionIntent,
    ...queue.state.storedProof,
    attempt: 2,
    leaseToken: "scheduler-lease-0002",
    grant: null,
    grantExpiresAt: null,
    grantIssueRequestDigest: queue.state.grantIssueRequestDigest,
  };
  const retryQueue = makeQueueStub({ intent: retryIntent });
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now() }, {
    ...env,
    ADMISSION_INTENT_QUEUE: queueBinding(retryQueue),
  });
  assert.equal(directoryCalls, 1);
  assert.equal(signerCalls, 2);
  assert.equal(ledgerCalls, 1);
  assert.equal(retryQueue.state.storedProof, null);
  assert.equal(retryQueue.state.storedGrant.grant, persistedGrant.grant);
  assert.equal(retryQueue.state.released.retryable, false);
  assert.equal(retryQueue.state.released.code, "TEST_STOP");
});


test("retries expired stored proofs only when no Signer issue attempt was durably marked", async () => {
  const fixture = await schedulerSigningFixture();
  const expiredAt = Math.floor(Date.now() / 1000) - 30;
  const expected = await makeExpectedAdmission(
    fixture, "admission-expired-proof-test", expiredAt,
  );
  const schedulerAssertion = await makeTestSchedulerAssertion(
    expected, fixture.schedulerPrivate, "scheduler-key-test", expiredAt,
  );
  const directoryReceipt = await makeTestDirectoryReceipt(expected, expiredAt);
  const ledger = {
    async prepareRegistryClaimForAdmission() {
      return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
    },
    async createTask() {
      throw new Error("Expired stored proofs must never reach Ledger createTask.");
    },
  };
  const run = async marker => {
    const intent = {
      ...fixture.admissionIntent,
      admissionId: expected.admissionId,
      expected,
      schedulerAssertion,
      directoryReceipt,
      grant: null,
      grantExpiresAt: null,
      grantIssueRequestDigest: marker,
    };
    const queue = makeQueueStub({ intent });
    const env = {
      ADMISSION_INTENT_QUEUE: queueBinding(queue),
      ...runtimeBindings(ledger, fixture.ledgerHmacKey),
    };
    await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now() }, env);
    return queue.state.released;
  };

  assert.deepEqual(await run("NOT_STARTED"), {
    retryable: true,
    code: "TASK_ADMISSION_PROOFS_EXPIRED",
    clearProofs: true,
  });
  assert.deepEqual(await run("f".repeat(64)), {
    retryable: false,
    code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
  });
});

test("fails closed on malformed Scheduler verify-only and revoked key metadata", async () => {
  for (const invalidStatus of [
    { status: "verify_only", verifyOnlyUntil: "not-a-timestamp" },
    { status: "revoked", revokedAt: "not-a-timestamp" },
  ]) {
    const fixture = await schedulerSigningFixture();
    const queue = makeQueueStub({ intent: fixture.admissionIntent });
    let directoryCalls = 0;
    const ledger = {
      async prepareRegistryClaimForAdmission() {
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const env = {
      ADMISSION_INTENT_QUEUE: queueBinding(queue),
      ...runtimeBindings(ledger, fixture.ledgerHmacKey),
      PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
      PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
      PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({
        "scheduler-key-test": { status: "active" },
        "scheduler-key-retired": invalidStatus,
      }),
      DIRECTORY_POLICY_SIGNER: {
        async fetch() {
          directoryCalls += 1;
          return Response.json({ error: { code: "SHOULD_NOT_BE_CALLED" } }, { status: 500 });
        },
      },
    };
    await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
    assert.equal(directoryCalls, 0);
    assert.equal(queue.state.released?.retryable, true);
    assert.equal(queue.state.released?.code, "SCHEDULER_DEPENDENCY_UNAVAILABLE");
  }
});
