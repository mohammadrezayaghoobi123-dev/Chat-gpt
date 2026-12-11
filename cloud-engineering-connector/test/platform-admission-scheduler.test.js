import test from "node:test";
import assert from "node:assert/strict";
import scheduler, { AdmissionIntentQueue } from "../platform-admission-scheduler/worker.js";
import {
  taskAdmissionDigest, taskRegistryLinkageDigest, verifyPlatformSchedulerAssertion,
} from "../orchestrator-admission.js";
import { canonicalJson } from "../orchestrator-protocol.js";

async function digest(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)), c => c.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function makeQueueStub({ intent = null, completeError = null } = {}) {
  const state = { intent, completeError, calls: [], storedProof: null, storedGrant: null, completed: null, released: null };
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
      return true;
    },
    async storeGrant(id, lease, grant, exp) {
      state.calls.push(["grant", id, lease, exp]);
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

function noRegistryClaimResult() {
  return {
    found: true, environment: "staging", claimed: 0, rejected: 0,
    admissions: [], rejectedAdmissions: [], nextCursor: null,
  };
}

async function registryAdmissionFor(task, nowMs = Date.now(), expiredLease = false) {
  const linkage = {
    admissionId: "pa-" + "a".repeat(64),
    attemptNumber: 1,
    claimAssertionJti: "claim-jti-scheduler-registry",
    claimGeneration: 1,
    claimLeaseUntil: expiredLease ? nowMs - 1_000 : nowMs + 60_000,
    claimPrincipal: "orchestrator-ledger",
    claimRequestId: "claim-request-scheduler-registry",
    environment: "staging",
    linkageVersion: 1,
    operationId: "op-" + "a".repeat(64),
    outboxId: "td-registry-outbox-scheduler",
    projectId: task.projectId,
    registryAcceptanceReceiptDigest: "c".repeat(64),
    registryOperationDigest: "b".repeat(64),
    taskId: task.taskId,
    tenantId: task.tenantId,
  };
  return { ...linkage, registryLinkageDigest: await taskRegistryLinkageDigest(linkage) };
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
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ({ async claimPendingRegistryAdmissions() { return noRegistryClaimResult(); } }),
    },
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

test("only scheduled handler mints PSA1, obtains Directory Receipt, issues Grant, and calls the Ledger", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const ledgerCalls = [];
  const claimCalls = [];
  let expectedReceiptDigest;
  let expectedOutboxDigest;
  let schedulerProof;
  let directoryExpected;
  let signerRequest;
  const ledger = {
    async claimPendingRegistryAdmissions(input) {
      claimCalls.push(input);
      return noRegistryClaimResult();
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
          directoryReceipt: "pdr1.directory-key-test.payload.signature",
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
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: "platform-admission-signer", iat: now, exp: now + 90,
          jti: "admission-jti-scheduler-test",
        };
        const token = "ad1.platform-key-test." + encodeBase64Url(Buffer.from(JSON.stringify(claims))) + ".signature";
        return Response.json({ grant: token, grantDigest: "2".repeat(64) }, { status: 201 });
      },
    },
    LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
    ORCHESTRATOR_LEDGER: { idFromName: name => name, get: name => ledger },
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.equal(typeof schedulerProof, "string");
  assert.equal(schedulerProof.startsWith("psa1.scheduler-key-test."), true);
  assert.equal(claimCalls.length, 1);
  assert.deepEqual(claimCalls[0].taskScope, {
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
  });
  assert.equal(directoryExpected.expected.membershipId, undefined);
  assert.equal(signerRequest.directoryReceipt, "pdr1.directory-key-test.payload.signature");
  assert.equal(signerRequest.expected.membershipId, "membership-scheduler-test");
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].workerId, "orchestrator-scheduler");
  assert.equal(typeof ledgerCalls[0].workerAssertion, "string");
  assert.equal(ledgerCalls[0].workerAssertion.startsWith("v1."), true);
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


test("claims the exact Registry admission, reserves it with Ed25519, then binds the same digest through Task Admission", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const registryAdmission = await registryAdmissionFor(fixture.task, Date.now(), true);
  const { registryLinkageDigest, ...linkage } = registryAdmission;
  const order = [];
  let claimRequest;
  let reservationRequest;
  let directoryExpected;
  let signerRequest;
  let completionReceiptDigest;
  let completionOutboxDigest;
  const ledgerCalls = [];
  const ledger = {
    async claimPendingRegistryAdmissions(input) {
      order.push("claim");
      claimRequest = input;
      return {
        found: true, environment: "staging", claimed: 1, rejected: 0,
        admissions: [registryAdmission], rejectedAdmissions: [], nextCursor: null,
      };
    },
    async createTask(input) {
      order.push("create");
      ledgerCalls.push(input);
      const grantDigest = await digest(input.admissionGrant);
      const taskDigest = await taskAdmissionDigest(input.task);
      const idempotencyKeyDigest = await digest(input.idempotencyKey);
      const expected = signerRequest.expected;
      const grantClaims = JSON.parse(Buffer.from(input.admissionGrant.split(".")[2], "base64url").toString("utf8"));
      const admissionReceipt = {
        admissionId: expected.admissionId, jti: grantClaims.jti,
        taskId: input.task.taskId, tenantId: input.task.tenantId, projectId: input.task.projectId,
        principalId: expected.principalId, action: expected.action, resourceDigest: expected.resourceDigest,
        taskDigest, idempotencyKeyDigest, inputHash: input.inputHash,
        membershipId: expected.membershipId, membershipVersion: expected.membershipVersion,
        policyScopeEpoch: expected.policyScopeEpoch, policyRuleVersion: expected.policyRuleVersion,
        policyRuleResourceDigest: expected.policyRuleResourceDigest,
        policyDecisionId: expected.policyDecisionId, issuedAt: grantClaims.iat, expiresAt: grantClaims.exp,
        keyId: "platform-key-test", grantDigest, registryLinkageDigest, createdAt: Date.now(),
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
        registryLinkageDigest,
        operationId: linkage.operationId,
        outboxId: linkage.outboxId,
        attemptNumber: linkage.attemptNumber,
        claimGeneration: linkage.claimGeneration,
      };
      const key = "task.admitted:" + grantDigest;
      const outboxKey = "tp1:" + input.task.tenantId.length + ":" + input.task.tenantId +
        ":" + input.task.projectId.length + ":" + input.task.projectId + ":" + key.length + ":" + key;
      const event = {
        eventId: "task-admitted-" + grantDigest.slice(0, 40), idempotencyKey: outboxKey,
        taskId: input.task.taskId, tenantId: input.task.tenantId, projectId: input.task.projectId,
        eventType: "task.admitted", payload: outboxPayload, status: "PENDING", attempts: 0,
        leaseWorkerId: null, leaseGeneration: 0, leaseUntil: 0, createdAt: Date.now(),
        updatedAt: Date.now(), retryState: "READY", nextAttemptAt: 0, lastErrorCode: null, deadLetteredAt: null,
      };
      completionReceiptDigest = await digest(canonicalJson(admissionReceipt));
      completionOutboxDigest = await digest(canonicalJson(event));
      return {
        created: true, replay: false, task: fixture.task, admissionReceipt,
        registryLinkage: linkage, outbox: { enqueued: true, event },
      };
    },
  };
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch(request) {
        const url = new URL(request.url);
        const body = await request.json();
        if (url.pathname.endsWith("/reserve-registry-admission")) {
          order.push("reserve");
          reservationRequest = body;
          assert.deepEqual(body.registryAdmission, {
            operationId: linkage.operationId,
            outboxId: linkage.outboxId,
            attemptNumber: linkage.attemptNumber,
            requestDigest: linkage.registryOperationDigest,
          });
          const verified = await verifyPlatformSchedulerAssertion(
            body.schedulerAssertion, body.expected,
            JSON.stringify({ "scheduler-key-test": fixture.schedulerPublic }),
            Date.now(), { keyStatusSet: { "scheduler-key-test": { status: "active" } } },
          );
          assert.equal(verified.claims.operation, "issueTaskAdmission");
          return Response.json({
            reserved: true, replay: true, admissionId: body.expected.admissionId,
            tenantId: fixture.task.tenantId, operationId: linkage.operationId,
            outboxId: linkage.outboxId, attemptNumber: linkage.attemptNumber,
            registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
            registryLinkageDigest, claimGeneration: linkage.claimGeneration,
          }, { status: 201 });
        }
        assert.equal(url.pathname, "/internal/v1/authorize");
        order.push("authorize");
        directoryExpected = body;
        const verified = await verifyPlatformSchedulerAssertion(
          body.schedulerAssertion, body.expected,
          JSON.stringify({ "scheduler-key-test": fixture.schedulerPublic }),
          Date.now(), { keyStatusSet: { "scheduler-key-test": { status: "active" } } },
        );
        assert.equal(verified.claims.operation, "issueTaskAdmission");
        return Response.json({
          directoryReceipt: "pdr1.directory-key-test.payload.signature",
          directoryReceiptDigest: "1".repeat(64),
          registryLinkageDigest,
          membershipId: "membership-registry-scheduler",
          membershipVersion: 1, policyScopeEpoch: 1, policyRuleVersion: 1,
          policyRuleResourceDigest: "*", policyDecisionId: "policy-registry-scheduler",
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        }, { status: 201 });
      },
    },
    PLATFORM_ADMISSION_SIGNER: {
      async fetch(request) {
        order.push("sign");
        signerRequest = await request.json();
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: "platform-admission-signer", iat: now, exp: now + 90,
          jti: "admission-jti-registry-scheduler", registryLinkageDigest,
        };
        const token = "ad1.platform-key-test." + encodeBase64Url(Buffer.from(JSON.stringify(claims))) + ".signature";
        return Response.json({ grant: token, grantDigest: await digest(token) }, { status: 201 });
      },
    },
    LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
    ORCHESTRATOR_LEDGER: { idFromName: name => name, get: name => ledger },
  };

  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);

  assert.deepEqual(order, ["claim", "reserve", "authorize", "sign", "create"]);
  assert.deepEqual(claimRequest.taskScope, {
    tenantId: fixture.task.tenantId, projectId: fixture.task.projectId, taskId: fixture.task.taskId,
  });
  assert.equal(reservationRequest.expected.admissionId, registryAdmission.admissionId);
  assert.equal(reservationRequest.expected.registryLinkageDigest, registryLinkageDigest);
  assert.ok(registryAdmission.claimLeaseUntil < Date.now());
  assert.equal(directoryExpected.expected.registryLinkageDigest, registryLinkageDigest);
  assert.equal(signerRequest.expected.registryLinkageDigest, registryLinkageDigest);
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].admissionGrant.startsWith("ad1."), true);
  assert.deepEqual(queue.state.completed, {
    taskId: fixture.task.taskId, tenantId: fixture.task.tenantId, projectId: fixture.task.projectId,
    created: true, replay: false, admissionId: registryAdmission.admissionId,
    evidenceVersion: 1, admissionReceiptDigest: completionReceiptDigest,
    outboxEventDigest: completionOutboxDigest, registryLinkageDigest,
  });
  assert.equal(queue.state.released, null);
});

test("fails closed when the Ledger Registry claim result is ambiguous", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  let directoryCalls = 0;
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: { async fetch() { directoryCalls += 1; return Response.json({}, { status: 500 }); } },
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ({
        async claimPendingRegistryAdmissions() {
          return { found: false, reason: "REGISTRY_TASK_SCOPE_AMBIGUOUS" };
        },
      }),
    },
  };
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.equal(directoryCalls, 0);
  assert.deepEqual(queue.state.released, {
    retryable: false, code: "REGISTRY_TASK_SCOPE_AMBIGUOUS", clearProofs: true,
  });
});

test("Scheduler blocks a successful Ledger response when its immutable Admission Receipt is absent", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const nowSeconds = Math.floor(Date.now() / 1000);
  const proof = prefix => prefix + ".key." + encodeBase64Url(Buffer.from(JSON.stringify({ exp: nowSeconds + 120 }))) + ".signature";
  fixture.admissionIntent.expected = {
    principalId: fixture.admissionIntent.principalId, tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId, taskId: fixture.task.taskId,
    taskDigest: await taskAdmissionDigest(fixture.task), action: "task.create",
    resourceDigest: "1".repeat(64), idempotencyKeyDigest: await digest(fixture.admissionIntent.idempotencyKey),
    inputHash: fixture.inputHash, admissionId: "admission-scheduler-test",
    membershipId: "membership-scheduler-test", membershipVersion: 1,
    policyScopeEpoch: 1, policyRuleVersion: 1, policyRuleResourceDigest: "*",
    policyDecisionId: "policy-scheduler-test",
  };
  fixture.admissionIntent.schedulerAssertion = proof("psa1");
  fixture.admissionIntent.directoryReceipt = proof("pdr1");
  fixture.admissionIntent.grant = "ad1.platform-key-test.e30.signature";
  fixture.admissionIntent.grantExpiresAt = nowSeconds + 90;
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
    ORCHESTRATOR_LEDGER: { idFromName: name => name, get: name => ({
      async createTask() { return { created: true, replay: false, task: fixture.task }; },
    }) },
  };
  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.equal(queue.state.completed, null);
  assert.deepEqual(queue.state.released, {
    retryable: false, code: "TASK_ADMISSION_EVIDENCE_INVALID", clearProofs: true,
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

test("scheduler persists a valid Directory proof before Signer and Ledger failures, then releases the lease", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  let directoryCalls = 0;
  let ledgerCalls = 0;
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch() {
        directoryCalls += 1;
        return Response.json({
          directoryReceipt: "pdr1.directory-key-test.payload.signature",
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
    PLATFORM_ADMISSION_SIGNER: { async fetch() { throw new Error("Signer transient failure"); } },
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ({ async claimPendingRegistryAdmissions() { return noRegistryClaimResult(); } }),
    },
    LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
    ORCHESTRATOR_LEDGER: { idFromName: name => name, get: name => ({ async createTask() { ledgerCalls += 1; } }) },
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now() }, env);
  assert.equal(directoryCalls, 1);
  assert.equal(queue.state.storedProof.directoryReceipt, "pdr1.directory-key-test.payload.signature");
  assert.equal(queue.state.storedGrant, null);
  assert.equal(ledgerCalls, 0);
  assert.equal(queue.state.released.retryable, true);
  assert.equal(queue.state.released.code, "SCHEDULER_DEPENDENCY_UNAVAILABLE");
});


test("fails closed on malformed Scheduler verify-only and revoked key metadata", async () => {
  for (const invalidStatus of [
    { status: "verify_only", verifyOnlyUntil: "not-a-timestamp" },
    { status: "revoked", revokedAt: "not-a-timestamp" },
  ]) {
    const fixture = await schedulerSigningFixture();
    const queue = makeQueueStub({ intent: fixture.admissionIntent });
    let directoryCalls = 0;
    const env = {
      ADMISSION_INTENT_QUEUE: queueBinding(queue),
      PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
      PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
      PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({
        "scheduler-key-test": { status: "active" },
        "scheduler-key-retired": invalidStatus,
      }),
      ORCHESTRATOR_LEDGER: {
        idFromName: name => name,
        get: () => ({ async claimPendingRegistryAdmissions() { return noRegistryClaimResult(); } }),
      },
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
