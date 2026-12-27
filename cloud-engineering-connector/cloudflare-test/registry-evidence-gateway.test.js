import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

const scope = {
  tenantId: "tenant-gateway-001",
  projectId: "project-gateway-001",
  taskId: "task-gateway-001",
};
const accessIssuer = "https://masterbrain-test.cloudflareaccess.com";
const accessAudience = "registry-evidence-gateway-test-audience";
const accessServiceTokenClientId = "registry-evidence-gateway-test-client";
const accessSigningKeys = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const accessPublicJwk = {
  ...(await crypto.subtle.exportKey("jwk", accessSigningKeys.publicKey)),
  kid: "registry-gateway-test-key",
  alg: "RS256",
  use: "sig",
};
function base64Url(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function createAccessToken(overrides = {}) {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: accessPublicJwk.kid }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64Url(JSON.stringify({
    iss: accessIssuer,
    aud: [accessAudience],
    exp: now + 300,
    iat: now,
    nbf: now - 5,
    type: "app",
    common_name: accessServiceTokenClientId,
    sub: "",
    ...overrides,
  }));
  const signingInput = header + "." + payload;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    accessSigningKeys.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return signingInput + "." + base64Url(signature);
}
const validAccessToken = await createAccessToken();
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input) => {
    const url = String(input);
    if (url !== accessIssuer + "/cdn-cgi/access/certs") throw new Error("unexpected outbound URL");
    return new Response(JSON.stringify({ keys: [accessPublicJwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));
});
afterEach(() => vi.unstubAllGlobals());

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
      REGISTRY_EVIDENCE_ACCESS_ISSUER: accessIssuer,
      REGISTRY_EVIDENCE_ACCESS_AUDIENCE: accessAudience,
      REGISTRY_EVIDENCE_ACCESS_SERVICE_TOKEN_CLIENT_ID: accessServiceTokenClientId,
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
  accessAssertion = validAccessToken,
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

  it("rejects a forged non-JWT Access assertion before reading Registry evidence", async () => {
    const { env, calls } = makeEnv();
    const response = await worker.fetch(request(scope, { accessAssertion: "not.a.jwt" }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a correctly signed Access JWT with the wrong audience", async () => {
    const { env, calls } = makeEnv();
    const token = await createAccessToken({ aud: ["different-application-audience"] });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a correctly signed Access JWT for a different service-token principal", async () => {
    const { env, calls } = makeEnv();
    const token = await createAccessToken({ common_name: "attacker-controlled-client-id" });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a correctly signed Access JWT from an untrusted issuer", async () => {
    const { env, calls } = makeEnv();
    const token = await createAccessToken({ iss: "https://attacker.cloudflareaccess.com" });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects an expired Access JWT", async () => {
    const { env, calls } = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const token = await createAccessToken({ iat: now - 600, nbf: now - 600, exp: now - 120 });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects an Access JWT immediately after its expiration, without accepting clock-skew grace", async () => {
    const { env, calls } = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const token = await createAccessToken({ iat: now - 300, nbf: now - 300, exp: now - 1 });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a tampered Access JWT signature", async () => {
    const { env, calls } = makeEnv();
    const parts = validAccessToken.split(".");
    const signature = parts[2];
    const replacement = signature[0] === "A" ? "B" : "A";
    parts[2] = replacement + signature.slice(1);
    const response = await worker.fetch(request(scope, { accessAssertion: parts.join(".") }), env);
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("fails closed when the Access issuer configuration is missing", async () => {
    const { env, calls } = makeEnv();
    delete env.REGISTRY_EVIDENCE_ACCESS_ISSUER;
    const response = await worker.fetch(request(), env);
    expect(response.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("fails closed when the configured Access JWKS endpoint is unavailable", async () => {
    const { env, calls } = makeEnv();
    const alternateIssuer = "https://unavailable.cloudflareaccess.com";
    env.REGISTRY_EVIDENCE_ACCESS_ISSUER = alternateIssuer;
    const token = await createAccessToken({ iss: alternateIssuer });
    const response = await worker.fetch(request(scope, { accessAssertion: token }), env);
    expect(response.status).toBe(503);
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

  it("uses the real source Ledger Durable Object and fails closed for a missing task", async () => {
    const realScope = {
      tenantId: "tenant-gateway-real-" + crypto.randomUUID(),
      projectId: "project-gateway-real-" + crypto.randomUUID(),
      taskId: "task-gateway-real-" + crypto.randomUUID(),
    };
    const response = await worker.fetch(request(realScope), {
      ...env,
      REGISTRY_EVIDENCE_ACCESS_ISSUER: accessIssuer,
      REGISTRY_EVIDENCE_ACCESS_AUDIENCE: accessAudience,
      REGISTRY_EVIDENCE_ACCESS_SERVICE_TOKEN_CLIENT_ID: accessServiceTokenClientId,
      REGISTRY_EVIDENCE_GATEWAY_HOST: "evidence.example.test",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "registry_terminal_evidence_invalid" });
  });

  it("uses the real source Directory Durable Object and fails closed for an unaccepted operation", async () => {
    const realScope = {
      tenantId: "tenant-directory-real-" + crypto.randomUUID(),
      projectId: "project-directory-real-" + crypto.randomUUID(),
      taskId: "task-directory-real-" + crypto.randomUUID(),
    };
    const realProof = {
      admissionId: "admission-directory-real",
      attemptNumber: 1,
      environment: "staging",
      operationId: "op-" + "9".repeat(64),
      outboxId: "outbox-directory-real",
      registryLinkageDigest: "b".repeat(64),
      registryOperationDigest: "c".repeat(64),
      reservationAssertion: "reservation-assertion",
      reservationAssertionDigest: "e".repeat(64),
      reservationAssertionJti: "reservation-jti-real",
      reservationKeyId: "reservationA",
      reservedAt: 123456,
      tenantId: realScope.tenantId,
      projectId: realScope.projectId,
      taskId: realScope.taskId,
    };
    const fakeLedger = {
      idFromName: name => name,
      get: () => ({
        getHistoricalRegistryAdmissionProof: async () => ({
          found: true,
          valid: true,
          terminal: true,
          receiptVersion: 3,
          state: "COMPLETED",
          ...realScope,
          receiptDigest: "d".repeat(64),
          registryAdmissionProof: realProof,
        }),
      }),
    };
    const response = await worker.fetch(request(realScope), {
      ...env,
      REGISTRY_EVIDENCE_ACCESS_ISSUER: accessIssuer,
      REGISTRY_EVIDENCE_ACCESS_AUDIENCE: accessAudience,
      REGISTRY_EVIDENCE_ACCESS_SERVICE_TOKEN_CLIENT_ID: accessServiceTokenClientId,
      ORCHESTRATOR_LEDGER: fakeLedger,
      REGISTRY_EVIDENCE_GATEWAY_HOST: "evidence.example.test",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "registry_terminal_evidence_invalid" });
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
