import test from "node:test";
import assert from "node:assert/strict";
import scheduler, { AdmissionIntentQueue } from "../platform-admission-scheduler/worker.js";
import { taskAdmissionDigest, verifyPlatformSchedulerAssertion } from "../orchestrator-admission.js";

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + canonical(value[key]),
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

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

function makeQueueStub({ intent = null, unknownIntents = [] } = {}) {
  const state = { intent, unknownIntents, calls: [], storedProof: null, storedGrant: null, completed: null, released: null, unknown: null, unknownClaimed: false, releasedUnknown: null };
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
    async claimUnknownBatch(nowMs, limit, leaseMs) {
      state.calls.push(["claim-unknown", nowMs, limit, leaseMs]);
      if (state.unknownIntents.length > 0) return state.unknownIntents;
      if (!state.unknown || state.unknownClaimed) return [];
      state.unknownClaimed = true;
      return [{
        intentId: state.intent.intentId,
        tenantId: state.intent.tenantId,
        projectId: state.intent.projectId,
        taskId: state.intent.taskId,
        idempotencyKey: state.intent.idempotencyKey,
        inputHash: state.intent.inputHash,
        leaseToken: "scheduler-unknown-reconcile-lease-0001",
      }];
    },
    async resolveUnknownCommitted(id, lease, evidence) {
      state.calls.push(["resolve-unknown", id, lease, evidence]);
      state.resolvedUnknown = { id, lease, evidence };
      return true;
    },
    async releaseUnknownReconciliation(id, lease, code) {
      state.calls.push(["release-unknown", id, lease, code]);
      state.releasedUnknown = { id, lease, code };
      return true;
    },
    async markUnknown(id, lease, code) {
      state.calls.push(["mark-unknown", id, lease, code]);
      state.unknown = { intentId: id, leaseToken: lease, code };
      return true;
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
  const intentDigest = await digest(canonical(intent));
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
  const inputHash = await digest(canonical({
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
  const inputHash = await digest(canonical({ version: 1, principalId, idempotencyKey, task }));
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
  const inputHash = await digest(canonical({ version: 1, principalId, idempotencyKey, task }));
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
  let schedulerProof;
  let directoryExpected;
  let signerRequest;
  const ledger = {
    async createTask(input) {
      ledgerCalls.push(input);
      return { created: true, task: fixture.task };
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
        const claims = { iss: "platform-admission-signer", exp: now + 90 };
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
  assert.equal(directoryExpected.expected.membershipId, undefined);
  assert.equal(signerRequest.directoryReceipt, "pdr1.directory-key-test.payload.signature");
  assert.equal(signerRequest.expected.membershipId, "membership-scheduler-test");
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].workerId, "orchestrator-scheduler");
  assert.equal(typeof ledgerCalls[0].workerAssertion, "string");
  assert.equal(ledgerCalls[0].workerAssertion.startsWith("v1."), true);
  assert.equal(ledgerCalls[0].task.taskId, fixture.task.taskId);
  assert.equal(ledgerCalls[0].admissionGrant.startsWith("ad1."), true);
  assert.deepEqual(queue.state.completed, {
    taskId: fixture.task.taskId,
    tenantId: fixture.task.tenantId,
    projectId: fixture.task.projectId,
    created: true,
    replay: false,
    admissionId: signerRequest.expected.admissionId,
  });
  assert.equal(queue.state.released, null);
});


test("expired stored Grant enters UNKNOWN reconciliation instead of terminal BLOCKED", async () => {
  const fixture = await schedulerSigningFixture();
  const expiredIntent = {
    ...fixture.admissionIntent,
    grant: "ad1.platform-key-test.expired.signature",
    grantExpiresAt: Math.floor(Date.now() / 1000) - 1,
  };
  const queue = makeQueueStub({ intent: expiredIntent });
  const reconciliations = [];
  const ledger = {
    async reconcileTaskAdmission(input) {
      reconciliations.push(input);
      return { outcome: "NOT_FOUND" };
    },
  };
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ledger,
    },
  };

  await scheduler.scheduled({ scheduledTime: Date.now() }, env);

  assert.equal(queue.state.unknown?.code, "TASK_ADMISSION_GRANT_EXPIRED_OUTCOME_UNCERTAIN");
  assert.equal(queue.state.released, null);
  assert.deepEqual(reconciliations, [{
    taskId: fixture.admissionIntent.taskId,
    tenantId: fixture.admissionIntent.tenantId,
    projectId: fixture.admissionIntent.projectId,
    idempotencyKey: fixture.admissionIntent.idempotencyKey,
    inputHash: fixture.admissionIntent.inputHash,
  }]);
  assert.equal(queue.state.releasedUnknown?.code, "LEDGER_TASK_NOT_YET_OBSERVED");
});

test("retries a stale Tenant membership 409 with proofs cleared", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch() {
        return Response.json({ error: { code: "TENANT_MEMBERSHIP_STALE" } }, { status: 409 });
      },
    },
  };

  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);

  assert.deepEqual(queue.state.released, {
    retryable: true,
    code: "TENANT_MEMBERSHIP_STALE",
    clearProofs: true,
  });
});

test("keeps unrelated Directory 409 responses terminal", async () => {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch() {
        return Response.json({ error: { code: "DIRECTORY_POLICY_CONFLICT" } }, { status: 409 });
      },
    },
  };

  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);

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

test("Scheduler cancels oversized streamed intake bodies before buffering", async () => {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(8_193));
      if (pulls === 3) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const request = new Request("https://scheduler.internal/internal/v1/intents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  });

  const response = await scheduler.fetch(request, {});
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
});

function unknownAdmissionIntent() {
  return {
    intentId: "intent-unknown-0001",
    leaseToken: "lease-unknown-0001",
    taskId: "task-unknown-0001",
    tenantId: "tenant-unknown-0001",
    projectId: "project-unknown-0001",
    idempotencyKey: "unknown-idem-0001",
    inputHash: "a".repeat(64),
  };
}

test("scheduled reconciliation resolves UNKNOWN only on positive COMMITTED evidence", async () => {
  const intent = unknownAdmissionIntent();
  const evidence = { outcome: "COMMITTED", taskId: intent.taskId, version: 2 };
  const queue = makeQueueStub({ unknownIntents: [intent] });
  const ledgerCalls = [];
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: name => ({
        async reconcileTaskAdmission(input) {
          ledgerCalls.push(input);
          return evidence;
        },
      }),
    },
  };

  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);

  assert.deepEqual(ledgerCalls, [{
    taskId: intent.taskId,
    tenantId: intent.tenantId,
    projectId: intent.projectId,
    idempotencyKey: intent.idempotencyKey,
    inputHash: intent.inputHash,
  }]);
  assert.deepEqual(queue.state.calls.filter(call => call[0] === "resolve-unknown"), [
    ["resolve-unknown", intent.intentId, intent.leaseToken, evidence],
  ]);
  assert.equal(queue.state.calls.some(call => call[0] === "release-unknown"), false);
});

for (const [outcome, code] of [
  ["NOT_FOUND", "LEDGER_TASK_NOT_YET_OBSERVED"],
  ["CONFLICT", "LEDGER_RECONCILIATION_CONFLICT"],
  ["INTEGRITY_ERROR", "LEDGER_RECONCILIATION_INTEGRITY_ERROR"],
]) {
  test("scheduled reconciliation maps " + outcome + " to its fail-closed release code", async () => {
    const intent = unknownAdmissionIntent();
    const queue = makeQueueStub({ unknownIntents: [intent] });
    const env = {
      ADMISSION_INTENT_QUEUE: queueBinding(queue),
      ORCHESTRATOR_LEDGER: {
        idFromName: name => name,
        get: name => ({ async reconcileTaskAdmission() { return { outcome }; } }),
      },
    };

    await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);

    assert.deepEqual(queue.state.calls.filter(call => call[0] === "release-unknown"), [
      ["release-unknown", intent.intentId, intent.leaseToken, code],
    ]);
    assert.equal(queue.state.calls.some(call => call[0] === "resolve-unknown"), false);
  });
}

test("scheduled reconciliation maps a thrown Ledger read to LEDGER_RECONCILIATION_UNAVAILABLE", async () => {
  const intent = unknownAdmissionIntent();
  const queue = makeQueueStub({ unknownIntents: [intent] });
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: name => ({
        async reconcileTaskAdmission() { throw new Error("transient Ledger outage"); },
      }),
    },
  };

  await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);

  assert.deepEqual(queue.state.calls.filter(call => call[0] === "release-unknown"), [
    ["release-unknown", intent.intentId, intent.leaseToken, "LEDGER_RECONCILIATION_UNAVAILABLE"],
  ]);
  assert.equal(queue.state.calls.some(call => call[0] === "resolve-unknown"), false);
});

for (const [label, createTask] of [
  ["throws after an ambiguous Ledger request", async () => { throw new Error("transport timeout after commit"); }],
  ["returns an unrecognized Ledger result", async () => ({ created: "yes" })],
]) {
  test("Scheduler marks an UNKNOWN outcome when createTask " + label, async () => {
    const fixture = await schedulerSigningFixture();
    const intent = {
      ...fixture.admissionIntent,
      grant: "ad1.platform-key-test.payload.signature",
      grantExpiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    const queue = makeQueueStub({ intent });
    const env = {
      ADMISSION_INTENT_QUEUE: queueBinding(queue),
      LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
      LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
      ORCHESTRATOR_LEDGER: {
        idFromName: name => name,
        get: name => ({ createTask }),
      },
    };

    await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);

    const expectedCode = label.startsWith("throws")
      ? "LEDGER_OUTCOME_UNCERTAIN"
      : "LEDGER_OUTCOME_UNRECOGNIZED";
    assert.deepEqual(queue.state.calls.filter(call => call[0] === "mark-unknown"), [
      ["mark-unknown", intent.intentId, intent.leaseToken, expectedCode],
    ]);
    assert.equal(queue.state.calls.some(call => call[0] === "release"), false);
    assert.equal(queue.state.calls.some(call => call[0] === "complete"), false);
  });
}
