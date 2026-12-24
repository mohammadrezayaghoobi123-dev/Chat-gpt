import { beforeAll, describe, expect, it } from "vitest";
import runtime from "../orchestrator-runtime/worker.js";
import {
  createRuntimeCallerAssertion,
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "../orchestrator-runtime/caller-identity.js";
import {
  verifyOrchestratorWorkerAssertion,
  verifyWorkerAssertion,
} from "../orchestrator-worker-identity.js";

const CALLER_KEYS = JSON.stringify({
  scheduler: "a".repeat(64),
  mcp_ingress: "b".repeat(64),
});
const LEDGER_HMAC_KEYS = JSON.stringify({ test: "c".repeat(64) });
const CALLER_KIDS = Object.freeze({
  scheduler: "scheduler",
  mcp_ingress: "mcp_ingress",
});
let LEDGER_PRIVATE_KEYS;
let LEDGER_PUBLIC_KEYS;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  LEDGER_PRIVATE_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) });
  LEDGER_PUBLIC_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) });
});

function makeEnv(ledger, overrides = {}) {
  return {
    ORCHESTRATOR_CALLER_ASSERTION_KEYS: CALLER_KEYS,
    ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS: LEDGER_PRIVATE_KEYS,
    ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID: "test",
    LEDGER_WORKER_ASSERTION_KEYS: LEDGER_HMAC_KEYS,
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    ORCHESTRATOR_LEDGER: {
      idFromName(name) {
        expect(name).toBe("orchestrator-ledger-v1");
        return name;
      },
      get(id) {
        expect(id).toBe("orchestrator-ledger-v1");
        return ledger;
      },
    },
    ...overrides,
  };
}

function request(body, assertion) {
  return new Request("https://orchestrator-runtime.internal/internal/v1/ledger", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orchestrator-protocol": "1",
      "x-orchestrator-caller-assertion": assertion,
    },
    body: JSON.stringify(body),
  });
}

async function signedRequest(body, role, principalId) {
  const nowMs = Date.now();
  const requestSha256 = await runtimeRequestDigest(body);
  const assertion = await createRuntimeCallerAssertion(CALLER_KEYS, CALLER_KIDS[role], {
    principalId,
    role,
    operation: body.operation,
    requestSha256,
    nowMs,
  });
  const verified = await verifyRuntimeCallerAssertion(CALLER_KEYS, assertion, {
    operation: body.operation,
    requestSha256,
    nowMs: Date.now(),
  });
  return { request: request(body, assertion), caller: verified };
}

describe("private Runtime Scheduler/Registry capability boundary", () => {
  it("translates a verified Scheduler Registry-preparation call into exact Ledger-scoped assertions", async () => {
    const scope = {
      tenantId: "tenant-runtime-registry",
      projectId: "project-runtime-registry",
      taskId: "task-runtime-registry",
    };
    let received;
    const ledger = {
      async prepareRegistryClaimForAdmission(input) {
        received = input;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const env = makeEnv(ledger);
    const body = { operation: "prepareRegistryClaimForAdmission", input: scope };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" },
    });
    expect(received).toMatchObject(scope);
    expect(typeof received.schedulerAssertion).toBe("string");
    expect(typeof received.orchestratorAssertion).toBe("string");

    await expect(verifyWorkerAssertion(LEDGER_HMAC_KEYS, received.schedulerAssertion, {
      subject: "orchestrator-scheduler",
      role: "agent",
      operation: "prepareRegistryClaimForAdmission",
      ...scope,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      subject: "orchestrator-scheduler",
      role: "agent",
      operation: "prepareRegistryClaimForAdmission",
      ...scope,
    });

    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.orchestratorAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "prepareRegistryClaimForAdmission",
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      ...scope,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      ...scope,
    });
  });

  it("rejects MCP ingress from the Scheduler-only Registry preparation operation before Ledger access", async () => {
    let calls = 0;
    const ledger = {
      async prepareRegistryClaimForAdmission() {
        calls += 1;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const body = {
      operation: "prepareRegistryClaimForAdmission",
      input: {
        tenantId: "tenant-runtime-registry",
        projectId: "project-runtime-registry",
        taskId: "task-runtime-registry",
      },
    };
    const signed = await signedRequest(body, "mcp_ingress", "oidc:v1:" + "d".repeat(64));
    const response = await runtime.fetch(signed.request, makeEnv(ledger));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "caller_not_authorized" });
    expect(calls).toBe(0);
  });

  it("rejects Scheduler authority from the human-only Task admission operation", async () => {
    const body = {
      operation: "createHumanTask",
      input: {
        principalId: "oidc:v1:" + "d".repeat(64),
        task: {
          taskId: "task-human-only",
          tenantId: "tenant-human-only",
          projectId: "project-human-only",
        },
        idempotencyKey: "human-only-idempotency",
        inputHash: "e".repeat(64),
        admissionGrant: "ad1.test.invalid.invalid",
      },
    };
    const requestSha256 = await runtimeRequestDigest(body);
    await expect(createRuntimeCallerAssertion(CALLER_KEYS, "scheduler", {
      principalId: "orchestrator-scheduler",
      role: "scheduler",
      operation: "createHumanTask",
      requestSha256,
      nowMs: Date.now(),
    })).rejects.toMatchObject({ code: "RUNTIME_CALLER_ASSERTION_REJECTED" });

    const ledger = { async createHumanTask() { throw new Error("Ledger must not be called."); } };
    const spoofed = await signedRequest(body, "mcp_ingress", "orchestrator-scheduler");
    const response = await runtime.fetch(spoofed.request, makeEnv(ledger));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "caller_not_authorized" });
  });

  it("rejects caller-supplied Ledger capabilities and timestamps before any Ledger call", async () => {
    let calls = 0;
    const ledger = {
      async prepareRegistryClaimForAdmission() {
        calls += 1;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const body = {
      operation: "prepareRegistryClaimForAdmission",
      input: {
        tenantId: "tenant-runtime-registry",
        projectId: "project-runtime-registry",
        taskId: "task-runtime-registry",
        workerAssertion: "caller-minted",
        now: 1,
      },
    };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, makeEnv(ledger));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(calls).toBe(0);
  });
});
