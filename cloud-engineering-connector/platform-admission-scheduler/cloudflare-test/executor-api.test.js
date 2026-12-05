import { describe, expect, it } from "vitest";
import { verifyWorkerAssertion } from "../../orchestrator-worker-identity.js";
import { handleExecutorRequest } from "../executor-api.js";

const TOKEN = "E".repeat(43);
const KEY_ID = "executor-key-01";
const EXECUTOR = "openclaw-executor-01";
const TENANT = "tenant-01";
const PROJECT = "project-01";
const TASK_ID = "task-01";
const CLAIM_ID = "claim-operation-01";
const KEY_KID = "ledger-worker-test";
const KEY_BYTES = "ab".repeat(32);
const KEYSET = JSON.stringify({ [KEY_KID]: KEY_BYTES });

async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
}

function makeLedger(overrides = {}) {
  const calls = [];
  let task = {
    taskId: TASK_ID,
    tenantId: TENANT,
    projectId: PROJECT,
    executorId: EXECUTOR,
    state: "SCHEDULED",
    version: 3,
    title: "Test task",
    description: "Execute the bounded test task.",
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
  };
  const leaseGeneration = 7;
  const leaseUntil = () => Date.now() + 120_000;
  const ledger = {
    calls,
    getTask: () => task,
    async claimTask(input) {
      calls.push(["claimTask", input]);
      await verifyWorkerAssertion(KEYSET, input.workerAssertion, {
        subject: EXECUTOR, role: "agent", operation: "claimTask",
        tenantId: TENANT, projectId: PROJECT, taskId: null,
        claimOperationId: input.claimOperationId, nowMs: Date.now(),
      });
      return {
        claimed: true,
        replay: calls.filter(call => call[0] === "claimTask").length > 1,
        task,
        workerId: EXECUTOR,
        leaseGeneration,
        leaseUntil: leaseUntil(),
        reconciliationRequired: false,
        startReservationId: "start-reservation-01",
        executionPermitJti: "jti-01",
        claimOperationId: CLAIM_ID,
      };
    },
    async renewLease(input) {
      calls.push(["renewLease", input]);
      await verifyWorkerAssertion(KEYSET, input.workerAssertion, {
        subject: EXECUTOR, role: "agent", operation: "renewLease",
        tenantId: TENANT, projectId: PROJECT, taskId: TASK_ID, nowMs: Date.now(),
      });
      if (input.leaseGeneration !== leaseGeneration) {
        return { renewed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      return { renewed: true, leaseUntil: leaseUntil(), leaseGeneration };
    },
    async transitionTask(input) {
      calls.push(["transitionTask", input]);
      await verifyWorkerAssertion(KEYSET, input.workerAssertion, {
        subject: EXECUTOR, role: "agent", operation: "transitionTask",
        tenantId: TENANT, projectId: PROJECT, taskId: TASK_ID, nowMs: Date.now(),
      });
      if (input.expectedVersion !== task.version || input.expectedState !== task.state) {
        return { updated: false, reason: "VERSION_OR_STATE_CONFLICT", task };
      }
      task = {
        ...task,
        state: input.nextState,
        version: task.version + 1,
        updatedAt: input.now,
        lastTransition: {
          from: input.expectedState,
          to: input.nextState,
          actorId: input.actor.id,
          evidence: input.evidence,
          occurredAt: input.now,
        },
      };
      return { updated: true, task };
    },
    async releaseLease(input) {
      calls.push(["releaseLease", input]);
      await verifyWorkerAssertion(KEYSET, input.workerAssertion, {
        subject: EXECUTOR, role: "agent", operation: "releaseLease",
        tenantId: TENANT, projectId: PROJECT, taskId: TASK_ID, nowMs: Date.now(),
      });
      return { released: true };
    },
    setTask(value) { task = value; },
    ...overrides,
  };
  return ledger;
}

async function makeEnv(status = "active", ledger = makeLedger()) {
  const tokenSha256 = await digest(TOKEN);
  return {
    PLATFORM_EXECUTOR_CLIENTS: JSON.stringify([{
      keyId: KEY_ID,
      tokenSha256,
      executorId: EXECUTOR,
      tenantId: TENANT,
      projectId: PROJECT,
      status,
    }]),
    LEDGER_WORKER_ASSERTION_KEYS: KEYSET,
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: KEY_KID,
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ledger,
    },
  };
}

function request(path, body, token = TOKEN, extraHeaders = {}) {
  return new Request("https://scheduler.example.invalid/" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("tenant-scoped Executor API", () => {
  it("authenticates a dedicated credential and derives immutable scope server-side", async () => {
    const ledger = makeLedger();
    const env = await makeEnv("active", ledger);
    const response = await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }), env);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      claimed: true,
      workerId: EXECUTOR,
      task: { tenantId: TENANT, projectId: PROJECT, executorId: EXECUTOR },
      claimOperationId: CLAIM_ID,
    });
    expect(ledger.calls[0][1]).toMatchObject({
      workerId: EXECUTOR,
      tenantId: TENANT,
      projectId: PROJECT,
      claimOperationId: CLAIM_ID,
    });
  });

  it("rejects caller-supplied tenant, project, executor, or worker identity", async () => {
    const env = await makeEnv();
    const response = await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
      tenantId: "tenant-other",
      projectId: PROJECT,
      executorId: EXECUTOR,
    }), env);
    expect(response.status).toBe(400);
  });

  it("rejects missing, revoked, and verify-only credentials for new claims", async () => {
    const env = await makeEnv();
    expect((await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }, "Z".repeat(43)), env)).status).toBe(401);

    const revoked = await makeEnv("revoked");
    expect((await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }), revoked)).status).toBe(401);

    const verifyOnly = await makeEnv("verify_only");
    const response = await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }), verifyOnly);
    expect(response.status).toBe(403);
  });

  it("fails closed for malformed registry, browser Origin, wrong method, and wrong content type", async () => {
    const env = await makeEnv();
    expect((await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }, TOKEN, { origin: "https://evil.example" }), env)).status).toBe(403);
    const get = new Request("https://scheduler.example.invalid/executor/v1/claim", {
      method: "GET", headers: { authorization: "Bearer " + TOKEN },
    });
    expect((await handleExecutorRequest(get, env)).status).toBe(405);
    const wrongType = new Request("https://scheduler.example.invalid/executor/v1/claim", {
      method: "POST",
      headers: { authorization: "Bearer " + TOKEN, "content-type": "text/plain" },
      body: "{}",
    });
    expect((await handleExecutorRequest(wrongType, env)).status).toBe(415);
    expect((await handleExecutorRequest(request("executor/v1/claim", {
      claimOperationId: CLAIM_ID,
    }), { ...env, PLATFORM_EXECUTOR_CLIENTS: "not-json" })).status).toBe(503);
  });

  it("replays the exact claim receipt before the SCHEDULED-to-RUNNING transition", async () => {
    const ledger = makeLedger();
    const env = await makeEnv("active", ledger);
    const response = await handleExecutorRequest(request("executor/v1/start", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 3,
      claimOperationId: CLAIM_ID,
    }), env);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ started: true, task: { state: "RUNNING", version: 4 } });
    const transition = ledger.calls.find(call => call[0] === "transitionTask")[1];
    expect(transition.evidence.executorStart).toMatchObject({
      executorId: EXECUTOR,
      leaseGeneration: 7,
      claimOperationId: CLAIM_ID,
      startReservationId: "start-reservation-01",
      executionPermitJti: "jti-01",
    });
  });

  it("rejects a start request that omits the original claim operation identity", async () => {
    const env = await makeEnv();
    const response = await handleExecutorRequest(request("executor/v1/start", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 3,
    }), env);
    expect(response.status).toBe(400);
  });

  it("transitions successful execution only to VERIFYING and releases the Lease", async () => {
    const ledger = makeLedger();
    ledger.setTask({
      ...ledger.getTask(),
      state: "RUNNING",
      version: 4,
      lastTransition: { evidence: { executorStart: { leaseGeneration: 7 } } },
    });
    const env = await makeEnv("active", ledger);
    const summary = "Created a reviewed patch and ran the focused test suite.";
    const response = await handleExecutorRequest(request("executor/v1/verify", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 4,
      runId: "openclaw-run-01",
      resultDigest: await digest(summary),
      summary,
      outcome: "success",
    }), env);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ updated: true, released: false, leaseRetained: true, task: { state: "VERIFYING" } });
    expect(ledger.calls.find(call => call[0] === "transitionTask")[1].nextState).toBe("VERIFYING");
    expect(ledger.calls.some(call => call[0] === "releaseLease")).toBe(false);
  });

  it("blocks failed execution and never accepts self-completion", async () => {
    const ledger = makeLedger();
    ledger.setTask({ ...ledger.getTask(), state: "RUNNING", version: 4 });
    const env = await makeEnv("active", ledger);
    const summary = "Agent execution failed before producing an artifact.";
    const response = await handleExecutorRequest(request("executor/v1/verify", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 4,
      runId: "openclaw-run-failed-01",
      resultDigest: await digest(summary),
      summary,
      outcome: "failed",
    }), env);
    expect(response.status).toBe(200);
    expect(ledger.calls.find(call => call[0] === "transitionTask")[1].nextState).toBe("BLOCKED");

    const selfComplete = await handleExecutorRequest(request("executor/v1/verify", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 5,
      runId: "openclaw-run-failed-01",
      resultDigest: await digest(summary),
      summary,
      outcome: "success",
      nextState: "COMPLETED",
    }), env);
    expect(selfComplete.status).toBe(400);
  });

  it("rejects result-digest substitution and stale Lease generations", async () => {
    const ledger = makeLedger();
    ledger.setTask({ ...ledger.getTask(), state: "RUNNING", version: 4 });
    const env = await makeEnv("active", ledger);
    const summary = "result";
    const badDigest = await handleExecutorRequest(request("executor/v1/verify", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 4,
      runId: "openclaw-run-02",
      resultDigest: "0".repeat(64),
      summary,
      outcome: "success",
    }), env);
    expect(badDigest.status).toBe(400);

    const stale = await handleExecutorRequest(request("executor/v1/renew", {
      taskId: TASK_ID,
      leaseGeneration: 6,
    }), env);
    expect(stale.status).toBe(409);
  });

  it("replays the exact verification receipt without releasing the retained Lease", async () => {
    const ledger = makeLedger();
    const summary = "Evidence already recorded for independent review.";
    ledger.setTask({
      ...ledger.getTask(),
      state: "VERIFYING",
      version: 5,
      lastTransition: {
        evidence: {
          executionReceipt: {
            executorId: EXECUTOR,
            leaseGeneration: 7,
            runId: "openclaw-run-replay-01",
            resultDigest: await digest(summary),
            summary,
            outcome: "success",
          },
        },
      },
    });
    const env = await makeEnv("active", ledger);
    const response = await handleExecutorRequest(request("executor/v1/verify", {
      taskId: TASK_ID,
      leaseGeneration: 7,
      expectedVersion: 4,
      runId: "openclaw-run-replay-01",
      resultDigest: await digest(summary),
      summary,
      outcome: "success",
    }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      updated: true,
      leaseRetained: true,
      replay: true,
      task: { state: "VERIFYING", version: 5 },
    });
    expect(ledger.calls.some(call => call[0] === "transitionTask")).toBe(false);
    expect(ledger.calls.some(call => call[0] === "releaseLease")).toBe(false);
  });

});
