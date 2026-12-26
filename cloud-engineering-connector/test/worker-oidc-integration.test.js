import test from "node:test";
import assert from "node:assert/strict";
import { createOAuthApiHandler } from "../worker.js";
import { resolvePrincipal } from "../identity/tenant-context.js";

function oidcIdentity() {
  return {
    authenticated: true,
    issuer: "https://id.example.test",
    subject: "subject-human-worker-01",
    email: "human@example.test",
    emailVerified: true,
  };
}

async function oauthContext({ scope = ["mcp:read"], userId, audience = "https://connector.example.test/mcp" } = {}) {
  const identity = oidcIdentity();
  const principal = await resolvePrincipal({
    credential: null,
    authenticator: { async authenticate() { return identity; } },
  });
  return {
    props: { identity },
    auth: { userId: userId ?? principal.id, audience, scope },
  };
}

function request(body) {
  return new Request("https://connector.example.test/mcp", {
    method: "POST",
    headers: {
      origin: "https://client.example",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": "203.0.113.10",
    },
    body: JSON.stringify(body),
  });
}

function environment() {
  return {
    MCP_ALLOWED_ORIGINS: "https://client.example",
    PUBLIC_READ_ONLY: "false",
    MCP_RATE_LIMITER: { async limit() { return { success: true }; } },
  };
}

test("OIDC API handler authenticates the provider-verified human without a shared MCP bearer", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  }), environment(), {
    ...await oauthContext(),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.result.serverInfo.name, "cloud-engineering-connector");
});

test("OIDC human without mcp:write cannot create a Draft PR", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "create_change_pr", arguments: {} },
  }), environment(), await oauthContext());
  assert.equal(response.status, 403);
  const challenge = response.headers.get("www-authenticate") || "";
  assert.match(challenge, /error="insufficient_scope"/);
  assert.match(challenge, /scope="mcp:read mcp:write"/);
  assert.match(challenge, /resource_metadata="https:\/\/connector\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("OIDC human cannot use the service-only Task intake tool", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "task_submit", arguments: { tenant_id: "tenant-oidc-test", project_id: "project-oidc-test", task_id: "task-oidc-test", title: "Test task", description: "Must remain service-only.", idempotency_key: "idempotency-oidc-test" } },
  }), environment(), {
    ...await oauthContext({ scope: ["mcp:read", "mcp:write"] }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.result.isError, true);
  assert.match(payload.result.content[0].text, /task_submit requires the authenticated shared-bearer service principal/);
});

test("OIDC API handler requires mcp:read and returns a resource-bound scope challenge", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 6, method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  }), environment(), await oauthContext({ scope: [] }));
  assert.equal(response.status, 403);
  const challenge = response.headers.get("www-authenticate") || "";
  assert.match(challenge, /error="insufficient_scope"/);
  assert.match(challenge, /scope="mcp:read"/);
  assert.match(challenge, /resource_metadata="https:\/\/connector\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("OIDC API handler rejects identity props that do not match the provider-authenticated OAuth userId", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 5, method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  }), environment(), await oauthContext({
    userId: "oidc:v1:" + "f".repeat(64),
  }));
  assert.equal(response.status, 401);
});

test("OIDC API handler fails closed when provider identity or authorization context is missing", async () => {
  const handler = createOAuthApiHandler();
  const response = await handler.fetch(request({
    jsonrpc: "2.0", id: 4, method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  }), environment(), { props: {}, auth: { scope: ["mcp:read"] } });
  assert.equal(response.status, 401);
});
