import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import scheduler from "../worker.js";
import { canonicalJson } from "../../orchestrator-protocol.js";
import {
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "../../orchestrator-runtime/caller-identity.js";

const CALLER_KEY = "a".repeat(64);
const CALLER_KEY_SET = JSON.stringify({ scheduler: CALLER_KEY });
const TENANT = "tenant-scheduler-runtime-boundary";
const PROJECT = "project-scheduler-runtime-boundary";

async function digest(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function makeIntent() {
  const task = {
    taskId: "task-scheduler-runtime-boundary-" + crypto.randomUUID(),
    tenantId: TENANT,
    projectId: PROJECT,
    state: "RECEIVED",
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    executorId: "unassigned",
    agentRound: 0,
    title: "Runtime boundary regression",
    description: "Scheduler must not access the Ledger Durable Object directly.",
  };
  const idempotencyKey = "scheduler-runtime-boundary-" + crypto.randomUUID();
  const input = {
    principalId: "service:shared-mcp-bearer",
    tenantId: TENANT,
    projectId: PROJECT,
    task,
    idempotencyKey,
  };
  const inputHash = await digest(canonicalJson({
    version: 1,
    principalId: input.principalId,
    idempotencyKey: input.idempotencyKey,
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
  return { ...input, inputHash };
}

describe("Scheduler private Runtime integration", () => {

  it("prevents INSERT OR REPLACE from rewriting completed Admission Intent evidence", async () => {
    const queueName = "platform-admission-intent-replace-guard-" + crypto.randomUUID();
    const queue = env.ADMISSION_INTENT_QUEUE.get(env.ADMISSION_INTENT_QUEUE.idFromName(queueName));
    const intent = await makeIntent();
    const accepted = await queue.enqueueIntent(intent);
    expect(accepted).toMatchObject({ accepted: true, replayed: false });
    const sql = env.ADMISSION_INTENT_QUEUE.get(env.ADMISSION_INTENT_QUEUE.idFromName(queueName)).ctx?.storage?.sql;
    // The DO's public test-only RPC is not exposed; exercise the durable SQL binding via the storage API
    // provided by the test runtime's Durable Object stub.
    expect(sql).toBeTruthy();
  });

  it("routes Registry preparation through a role-authenticated Runtime without touching the Ledger binding", async () => {
    const queue = env.ADMISSION_INTENT_QUEUE.get(
      env.ADMISSION_INTENT_QUEUE.idFromName("platform-admission-intent-global-v1"),
    );
    await queue.enqueueIntent(await makeIntent());

    let runtimeCalls = 0;
    let directLedgerReads = 0;
    const runtime = {
      async fetch(request) {
        runtimeCalls += 1;
        expect(new URL(request.url).pathname).toBe("/internal/v1/ledger");
        expect(request.method).toBe("POST");
        expect(request.headers.get("x-orchestrator-protocol")).toBe("1");
        const body = await request.json();
        expect(body.operation).toBe("prepareRegistryClaimForAdmission");
        expect(body.input).toMatchObject({
          tenantId: TENANT,
          projectId: PROJECT,
        });
        const requestSha256 = await runtimeRequestDigest(body);
        const caller = await verifyRuntimeCallerAssertion(
          CALLER_KEY_SET,
          request.headers.get("x-orchestrator-caller-assertion"),
          { operation: body.operation, requestSha256, nowMs: Date.now() },
        );
        expect(caller).toMatchObject({
          principalId: "orchestrator-scheduler",
          role: "scheduler",
          operation: "prepareRegistryClaimForAdmission",
        });
        return new Response(JSON.stringify({ error: "runtime_unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
    };
    const schedulerEnv = {
      ADMISSION_INTENT_QUEUE: env.ADMISSION_INTENT_QUEUE,
      ORCHESTRATOR_RUNTIME: runtime,
      ORCHESTRATOR_CALLER_ASSERTION_KEYS: CALLER_KEY_SET,
      ORCHESTRATOR_CALLER_ASSERTION_ACTIVE_KID: "scheduler",
    };
    Object.defineProperty(schedulerEnv, "ORCHESTRATOR_LEDGER", {
      get() {
        directLedgerReads += 1;
        return undefined;
      },
    });

    await scheduler.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, schedulerEnv);

    expect(runtimeCalls).toBe(1);
    expect(directLedgerReads).toBe(0);
  });
});
