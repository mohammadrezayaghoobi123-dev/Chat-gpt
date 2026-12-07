import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

async function stableInputHash(principalId, idempotencyKey, task) {
  return digest(canonical({
    version: 1,
    principalId,
    idempotencyKey,
    task: {
      taskId: task.taskId,
      tenantId: task.tenantId,
      projectId: task.projectId,
      state: task.state,
      version: task.version,
      executorId: task.executorId,
      agentRound: task.agentRound,
      title: task.title,
      description: task.description,
    },
  }));
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)), c => c.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function makeQueueStub({ intent = null } = {}) {
  const state = { intent, calls: [], storedProof: null, storedGrant: null, completed: null, released: null };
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
  const inputHash = await stableInputHash(principalId, idempotencyKey, task);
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

test("default and Staging Service bindings resolve to declared Worker names", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const root = read("../wrangler.toml");
  const scheduler = read("../platform-admission-scheduler/wrangler.toml");
  const directory = read("../platform-admission-directory-signer/wrangler.toml");
  const admission = read("../platform-admission-signer/wrangler.toml");

  const defaultName = source => source.match(/^name = "([^"]+)"/m)?.[1];
  const stagingName = source => {
    const index = source.indexOf("[env.staging]");
    assert.notEqual(index, -1, "Staging environment must be declared.");
    return source.slice(index).match(/^name = "([^"]+)"/m)?.[1];
  };
  const blocksFor = (source, header) => {
    const blocks = [];
    let current = null;
    for (const line of source.split(/\r?\n/)) {
      if (line.startsWith("[")) {
        if (current) blocks.push(current);
        current = line === header ? [line] : null;
      } else if (current) {
        current.push(line);
      }
    }
    if (current) blocks.push(current);
    return blocks;
  };
  const blockValue = (block, key) => {
    const match = block.find(line => line.startsWith(key + " = "));
    return match ? match.slice((key + " = ").length).replace(/^"|"$/g, "") : null;
  };
  const bindingTarget = (source, section, binding) => {
    const block = blocksFor(source, section).find(lines => blockValue(lines, "binding") === binding);
    assert.ok(block, "Missing Service binding " + binding + " in " + section);
    const target = blockValue(block, "service");
    assert.ok(target, "Service binding " + binding + " has no target.");
    return target;
  };
  const durableObjectScript = (source, section, binding) => {
    const block = blocksFor(source, section).find(lines =>
      blockValue(lines, "name") === binding &&
      blockValue(lines, "class_name") === "OrchestratorLedger");
    assert.ok(block, "Missing OrchestratorLedger binding " + binding);
    const target = blockValue(block, "script_name");
    assert.ok(target, "OrchestratorLedger binding " + binding + " has no script_name.");
    return target;
  };

  const rootDefaultName = defaultName(root);
  const rootStagingName = rootDefaultName + "-staging";
  const schedulerDefaultName = defaultName(scheduler);
  const schedulerStagingName = stagingName(scheduler);
  const directoryDefaultName = defaultName(directory);
  const directoryStagingName = stagingName(directory);
  const admissionDefaultName = defaultName(admission);
  const admissionStagingName = stagingName(admission);

  assert.equal(bindingTarget(root, "[[services]]", "PLATFORM_ADMISSION_SCHEDULER"), schedulerDefaultName);
  assert.equal(bindingTarget(root, "[[env.staging.services]]", "PLATFORM_ADMISSION_SCHEDULER"), schedulerStagingName);
  assert.equal(bindingTarget(scheduler, "[[services]]", "DIRECTORY_POLICY_SIGNER"), directoryDefaultName);
  assert.equal(bindingTarget(scheduler, "[[env.staging.services]]", "DIRECTORY_POLICY_SIGNER"), directoryStagingName);
  assert.equal(bindingTarget(scheduler, "[[services]]", "PLATFORM_ADMISSION_SIGNER"), admissionDefaultName);
  assert.equal(bindingTarget(scheduler, "[[env.staging.services]]", "PLATFORM_ADMISSION_SIGNER"), admissionStagingName);
  assert.equal(durableObjectScript(scheduler, "[[durable_objects.bindings]]", "ORCHESTRATOR_LEDGER"), rootDefaultName);
  assert.equal(durableObjectScript(scheduler, "[[env.staging.durable_objects.bindings]]", "ORCHESTRATOR_LEDGER"), rootStagingName);
});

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

test("Scheduler rejects a non-shared intake principal before enqueueing", async () => {
  const secret = "platform-admission-intake-test-secret-0001";
  const queue = makeQueueStub();
  const task = testTask();
  const principalId = "service:unapproved-intake";
  const replayTag = "non-shared-principal-replay-001";
  const inputHash = await digest("non-shared-principal-test");
  const intent = {
    principalId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    task,
    idempotencyKey: replayTag,
    inputHash,
  };
  const request = await signedIntake(secret, intent);
  const response = await scheduler.fetch(request, {
    PLATFORM_ADMISSION_INTAKE_SECRET: secret,
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "INVALID_ADMISSION_INTENT");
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
  const reconciliationCalls = [];
  let schedulerProof;
  let directoryExpected;
  let signerRequest;
  const ledger = {
    async reconcileTaskAdmission(input) {
      reconciliationCalls.push(input);
      return { found: false };
    },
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
  assert.equal(reconciliationCalls.length, 1);
  assert.equal(typeof reconciliationCalls[0].workerAssertion, "string");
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

async function assertDirectoryConflictRelease(responseCode, expectedRelease) {
  const fixture = await schedulerSigningFixture();
  const queue = makeQueueStub({ intent: fixture.admissionIntent });
  const env = {
    ADMISSION_INTENT_QUEUE: queueBinding(queue),
    PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS: JSON.stringify({ "scheduler-key-test": fixture.schedulerPrivate }),
    PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID: "scheduler-key-test",
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-test": { status: "active" } }),
    DIRECTORY_POLICY_SIGNER: {
      async fetch() {
        return Response.json({ error: { code: responseCode } }, { status: 409 });
      },
    },
    LEDGER_WORKER_ASSERTION_KEYS: JSON.stringify({ "ledger-worker-test": fixture.ledgerHmacKey }),
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "ledger-worker-test",
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ({ async reconcileTaskAdmission() { return { found: false }; } }),
    },
  };

  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now(), cron: "* * * * *" }, env);
  assert.deepEqual(queue.state.released, expectedRelease);
}

test("retries a stale Tenant membership 409 with proofs cleared", async () => {
  await assertDirectoryConflictRelease("TENANT_MEMBERSHIP_STALE", {
    retryable: true,
    code: "TENANT_MEMBERSHIP_STALE",
    clearProofs: true,
  });
});

test("keeps unrelated Directory 409 responses terminal", async () => {
  await assertDirectoryConflictRelease("DIRECTORY_POLICY_CONFLICT", {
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
    ORCHESTRATOR_LEDGER: { idFromName: name => name, get: name => ({
      async reconcileTaskAdmission() { return { found: false }; },
      async createTask() { ledgerCalls += 1; },
    }) },
  };
  await scheduler.scheduled({ type: "scheduled", scheduledTime: Date.now() }, env);
  assert.equal(directoryCalls, 1);
  assert.equal(queue.state.storedProof.directoryReceipt, "pdr1.directory-key-test.payload.signature");
  assert.equal(queue.state.storedGrant, null);
  assert.equal(ledgerCalls, 0);
  assert.equal(queue.state.released.retryable, true);
  assert.equal(queue.state.released.code, "SCHEDULER_DEPENDENCY_UNAVAILABLE");
});
