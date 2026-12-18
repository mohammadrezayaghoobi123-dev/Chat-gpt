import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../worker.js";

const ISSUER = "https://identity.example.test";
const AUDIENCE = "cloud-engineering-connector";
const JWKS_URL = "https://identity.example.test/.well-known/jwks.json";
const NOW = 1_800_000_000_000;
const SERVICE_TOKEN = "s".repeat(40);

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function signedIdentity() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  Object.assign(jwk, { kid: "worker-test-key", alg: "RS256", use: "sig" });
  const header = b64({ alg: "RS256", typ: "JWT", kid: jwk.kid });
  const claims = b64({
    iss: ISSUER, aud: AUDIENCE, sub: "human-subject-42",
    iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 300,
    email: "human@example.test", email_verified: true,
  });
  const input = header + "." + claims;
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(input),
  );
  return {
    token: input + "." + Buffer.from(signature).toString("base64url"),
    jwks: { keys: [jwk] },
  };
}

function request(authorization) {
  return new Request("https://connector.example.test/mcp", {
    method: "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": "203.0.113.77",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
}

function baseEnv(overrides = {}) {
  return {
    MCP_RATE_LIMITER: { async limit() { return { success: true }; } },
    OIDC_ISSUER: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URL: JWKS_URL,
    ...overrides,
  };
}

test("Worker accepts only a cryptographically verified OIDC bearer when OIDC mode is configured", async () => {
  const { token, jwks } = await signedIdentity();
  const originalFetch = globalThis.fetch;
  let jwksCalls = 0;
  globalThis.fetch = async url => {
    assert.equal(url, JWKS_URL);
    jwksCalls += 1;
    return Response.json(jwks);
  };
  try {
    const response = await worker.fetch(request("Bearer " + token), baseEnv({ MCP_AUTH_TOKEN: SERVICE_TOKEN }));
    assert.equal(response.status, 200);
    assert.equal(jwksCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("partial OIDC configuration fails closed instead of falling back to the shared service bearer", async () => {
  const response = await worker.fetch(
    request("Bearer " + SERVICE_TOKEN),
    baseEnv({ OIDC_AUDIENCE: undefined, OIDC_JWKS_URL: undefined, MCP_AUTH_TOKEN: SERVICE_TOKEN }),
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "oidc_misconfigured" });
});

test("configured OIDC mode rejects the shared service bearer instead of treating it as a human", async () => {
  const response = await worker.fetch(request("Bearer " + SERVICE_TOKEN), baseEnv({ MCP_AUTH_TOKEN: SERVICE_TOKEN }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
});
