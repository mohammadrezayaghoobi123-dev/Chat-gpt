import { describe, expect, it } from "vitest";
import worker from "../worker.js";

const scope = {
  tenantId: "tenant-gateway-001",
  projectId: "project-gateway-001",
  taskId: "task-gateway-001",
};
const proof = {
  admissionId: "admission-gateway-001",
  attemptNumber: 1,
  environment: "staging",
  operationId: "op-" + "a".repeat(64),
  outboxId: "outbox-gateway-001",
  registryLinkageDigest: "b".repeat(64),
  registryOperationDigest: "c".repeat(64),
  reservationAssertion: "historical-reservation-assertion",
  reservationAssertionDigest: "e".repeat(64),
  reservationAssertionJti: "reservation-jti-gateway-001",
  reservationKeyId: "reservationA",
  reservedAt: 123456,
};
const ledgerReceipt = {
  found: true,
  valid: true,
  terminal: true,
  receiptVersion: 3,
  state: "COMPLETED",
  ...scope,
  receiptDigest: "d".repeat(64),
  registryAdmissionProof: {
    ...proof,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    taskId: scope.taskId,
  },
};
const directoryReceipt = {
  found: true,
  valid: true,
  terminal: false,
  ...scope,
  environment: proof.environment,
  operationId: proof.operationId,
  requestDigest: proof.registryOperationDigest,
  operationState: "ACCEPTED",
  outboxState: "LEASED",
  outboxId: proof.outboxId,
  attemptNumber: proof.attemptNumber,
  eventId: "directory-acceptance-001",
  acceptanceId: "directory-acceptance-001",
  eventRevision: 1,
  sourceLedgerReceiptDigest: null,
};
const historicalReservation = {
  found: true,
  valid: true,
  ...scope,
  ...proof,
  reservationDigest: "e".repeat(64),
};

function makeEnv(overrides = {}) {
  const calls = [];
  const ledger = {
    async getHistoricalRegistryAdmissionProof(input) {
      calls.push(["ledger", input]);
      return overrides.ledgerReceipt ?? ledgerReceipt;
    },
  };
  const directory = {
    async getRegistryOperationReceipt(input) {
      calls.push(["directory-receipt", input]);
      return overrides.directoryReceipt ?? directoryReceipt;
    },
    async getHistoricalRegistryAdmissionReservation(input) {
      calls.push(["directory-reservation", input]);
      return overrides.historicalReservation ?? historicalReservation;
    },
  };
  return {
    calls,
    env: {
      REGISTRY_EVIDENCE_GATEWAY_HOST: "evidence.example.test",
      ORCHESTRATOR_LEDGER: {
        idFromName(name) {
          calls.push(["ledger-id", name]);
          return name;
        },
        get(name) {
          calls.push(["ledger-get", name]);
          return ledger;
        },
      },
      TENANT_DIRECTORY: {
        idFromName(name) {
          calls.push(["directory-id", name]);
          return name;
        },
        get(name) {
          calls.push(["directory-get", name]);
          return directory;
        },
      },
    },
  };
}

function request(body = scope, {
  host = "evidence.example.test",
  accessAssertion = "verified-by-cloudflare-access",
} = {}) {
  return new Request("https://" + host + "/internal/registry-terminal-evidence", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(accessAssertion ? { "cf-access-jwt-assertion": accessAssertion } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("Registry Evidence Gateway", () => {
  it("fetches Ledger and Directory evidence server-side and returns the exact scoped bundle", async () => {
    const { env, calls } = makeEnv();
    const response = await worker.fetch(request(), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ledgerReceipt,
      directoryReceipt,
      historicalReservation,
    });
    expect(calls).toContainEqual(["ledger-id", "platform-task-admission-global-v1"]);
    expect(calls).toContainEqual(["ledger", {
      taskId: scope.taskId,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
    }]);
    expect(calls).toContainEqual(["directory-id", scope.tenantId]);
    expect(calls).toContainEqual(["directory-receipt", {
      operationId: proof.operationId,
      tenantId: scope.tenantId,
      environment: proof.environment,
      requestDigest: proof.registryOperationDigest,
    }]);
    expect(calls).toContainEqual(["directory-reservation", {
      admissionId: proof.admissionId,
      tenantId: scope.tenantId,
    }]);
  });

  it("rejects requests that did not pass Cloudflare Access service authentication", async () => {
    const { env, calls } = makeEnv();
    const response = await worker.fetch(request(scope, { accessAssertion: "" }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects workers.dev or other hosts so the Access-protected custom hostname cannot be bypassed", async () => {
    const { env, calls } = makeEnv();
    const response = await worker.fetch(request(scope, { host: "chat-gpt111.workers.dev" }), env);
    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("rejects extra request fields before reading any evidence", async () => {
    const { env, calls } = makeEnv();
    const response = await worker.fetch(request({ ...scope, extra: "caller-controlled" }), env);
    expect(response.status, await response.clone().text()).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("fails closed when Directory evidence is for a different operation scope", async () => {
    const { env } = makeEnv({
      directoryReceipt: { ...directoryReceipt, taskId: "task-substituted" },
    });
    const response = await worker.fetch(request(), env);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "registry_terminal_evidence_invalid" });
  });
});
