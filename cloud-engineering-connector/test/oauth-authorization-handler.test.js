import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { createOAuthAuthorizationHandler } from "../identity/oauth-authorization-handler.js";

const crypto = webcrypto;
const OIDC_ISSUER = "https://id.example.test";
const OAUTH_ISSUER = "https://connector.example.test";
const CLIENT_ID = "test-mcp-client";

const rsa = await crypto.subtle.generateKey({
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
}, true, ["sign", "verify"]);
const publicJwk = {
  ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)),
  kid: "oidc-test-key",
  alg: "RS256",
  use: "sig",
  key_ops: ["verify"],
};

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeIdToken(nonce) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", kid: "oidc-test-key", typ: "JWT" };
  const claims = {
    iss: OIDC_ISSUER,
    aud: CLIENT_ID,
    sub: "subject-human-77",
    exp: now + 300,
    iat: now - 1,
    nonce,
    email: "human@example.test",
    email_verified: true,
  };
  const input = base64url(Buffer.from(JSON.stringify(header))) + "." +
    base64url(Buffer.from(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    rsa.privateKey,
    Buffer.from(input),
  );
  return input + "." + base64url(signature);
}

function envWithOAuthProvider(provider) {
  return {
    OIDC_ISSUER,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: "test-client-secret",
    OIDC_ALLOWED_ENDPOINT_ORIGINS: JSON.stringify([OIDC_ISSUER]),
    OAUTH_ISSUER,
    OAUTH_KV: {},
    OAUTH_PROVIDER: provider,
  };
}

function originalAuthorizationRequest(scope = ["mcp:read", "mcp:write"]) {
  return {
    clientId: CLIENT_ID,
    redirectUri: "https://client.example.test/callback",
    scope,
    state: "client-state-123",
    resource: OAUTH_ISSUER + "/mcp",
  };
}

test("OIDC authorization is unavailable without complete issuer configuration", async () => {
  const handler = createOAuthAuthorizationHandler();
  const response = await handler.fetch(new Request(OAUTH_ISSUER + "/authorize"), {
    OAUTH_KV: {},
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("GET /authorize renders a browser-bound consent page with escaped client details", async () => {
  let parsed = 0;
  let lookedUp = 0;
  let begun = 0;
  const provider = {
    async parseAuthRequest() { parsed += 1; return originalAuthorizationRequest(); },
    async lookupClient(clientId) {
      lookedUp += 1;
      assert.equal(clientId, CLIENT_ID);
      return { clientName: "<untrusted client>" };
    },
    async beginConsent() {
      begun += 1;
      return {
        handle: "opaque-consent-handle",
        headers: new Headers({
          "set-cookie": "__Host-consent-test=bound; Secure; HttpOnly; SameSite=Lax",
          "content-security-policy": "frame-ancestors 'none'",
        }),
      };
    },
  };
  const handler = createOAuthAuthorizationHandler();
  const response = await handler.fetch(
    new Request(OAUTH_ISSUER + "/authorize", { method: "GET" }),
    envWithOAuthProvider(provider),
  );
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(parsed, 1);
  assert.equal(lookedUp, 1);
  assert.equal(begun, 1);
  assert.match(html, /&lt;untrusted client&gt;/);
  assert.doesNotMatch(html, /<untrusted client>/);
  assert.equal(html.includes("https://client.example.test/callback"), true);
  assert.match(html, /mcp:read/);
  assert.match(html, /mcp:write/);
  assert.match(response.headers.get("set-cookie"), /__Host-consent-test=bound/);
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("POST /authorize deny path consumes consent and preserves the provider redirect", async () => {
  let denied = 0;
  let approved = 0;
  let upstream = 0;
  const provider = {
    async denyConsent(request, handle) {
      denied += 1;
      assert.equal(handle, "consent-handle");
      return { headers: new Headers({
        location: "https://client.example.test/callback?error=access_denied&state=client-state-123",
        "set-cookie": "__Host-consent-test=; Max-Age=0; Secure; HttpOnly",
      }) };
    },
    async approveConsent() { approved += 1; },
    async beginUpstream() { upstream += 1; },
  };
  const form = new URLSearchParams({ handle: "consent-handle", decision: "deny" });
  const handler = createOAuthAuthorizationHandler();
  const response = await handler.fetch(
    new Request(OAUTH_ISSUER + "/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    }),
    envWithOAuthProvider(provider),
  );
  assert.equal(response.status, 302);
  assert.match(response.headers.get("location"), /error=access_denied/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(denied, 1);
  assert.equal(approved, 0);
  assert.equal(upstream, 0);
});

test("POST /authorize starts OIDC only after consent and binds state, nonce, and S256 PKCE", async () => {
  const originalFetch = globalThis.fetch;
  let approved = 0;
  let upstream = 0;
  let savedData;
  try {
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/.well-known/openid-configuration");
      return Response.json({
        issuer: OIDC_ISSUER,
        authorization_endpoint: OIDC_ISSUER + "/authorize",
        token_endpoint: OIDC_ISSUER + "/token",
        jwks_uri: OIDC_ISSUER + "/keys",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    };
    const provider = {
      async approveConsent(request, handle, options) {
        approved += 1;
        assert.equal(handle, "consent-handle");
        assert.deepEqual(options.scope, ["mcp:read", "mcp:write"]);
        return { request: originalAuthorizationRequest(options.scope), headers: new Headers() };
      },
      async beginUpstream(request, options) {
        upstream += 1;
        savedData = options.data;
        assert.deepEqual(request.scope, ["mcp:read", "mcp:write"]);
        return { state: "opaque-upstream-state", headers: new Headers(options.headers) };
      },
    };
    const form = new URLSearchParams();
    form.set("handle", "consent-handle");
    form.set("decision", "approve");
    form.append("scope", "mcp:read");
    form.append("scope", "mcp:write");
    const handler = createOAuthAuthorizationHandler();
    const response = await handler.fetch(
      new Request(OAUTH_ISSUER + "/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form,
      }),
      envWithOAuthProvider(provider),
    );
    const location = new URL(response.headers.get("location"));
    assert.equal(response.status, 302);
    assert.equal(location.origin, OIDC_ISSUER);
    assert.equal(location.pathname, "/authorize");
    assert.equal(location.searchParams.get("state"), "opaque-upstream-state");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(location.searchParams.get("redirect_uri"), OAUTH_ISSUER + "/callback");
    assert.equal(location.searchParams.get("scope"), "openid email profile");
    assert.equal(location.searchParams.get("nonce"), savedData.nonce);
    assert.equal(location.searchParams.get("code_challenge"), savedData.challenge);
    assert.equal(approved, 1);
    assert.equal(upstream, 1);
    assert.equal(typeof savedData.verifier, "string");
    assert.equal(savedData.verifier.length, 43);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OIDC callback verifies the ID token and completes authorization with only minimal identity props", async () => {
  const nonce = "callback-nonce-verified";
  const idToken = await makeIdToken(nonce);
  const originalFetch = globalThis.fetch;
  let completed;
  let tokenRequest;
  try {
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: OIDC_ISSUER,
          authorization_endpoint: OIDC_ISSUER + "/authorize",
          token_endpoint: OIDC_ISSUER + "/token",
          jwks_uri: OIDC_ISSUER + "/keys",
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      }
      if (url.pathname === "/token") {
        tokenRequest = { headers: new Headers(init.headers), body: String(init.body) };
        return Response.json({ access_token: "must-not-be-persisted", id_token: idToken, token_type: "Bearer" });
      }
      if (url.pathname === "/keys") return Response.json({ keys: [publicJwk] });
      throw new Error("Unexpected OIDC URL");
    };
    const provider = {
      async finishUpstream() {
        return {
          request: originalAuthorizationRequest(["mcp:read", "mcp:write"]),
          data: { verifier: "v".repeat(43), nonce },
          headers: new Headers({ "set-cookie": "__Host-upstream-test=; Max-Age=0; Secure; HttpOnly" }),
        };
      },
      async completeAuthorization(input) {
        completed = input;
        return { redirectTo: "https://client.example.test/callback?code=issued-code&state=client-state-123" };
      },
    };
    const handler = createOAuthAuthorizationHandler();
    const response = await handler.fetch(
      new Request(OAUTH_ISSUER + "/callback?code=upstream-code&state=opaque-upstream-state"),
      envWithOAuthProvider(provider),
    );
    assert.equal(response.status, 302);
    assert.match(response.headers.get("location"), /issued-code/);
    assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal(tokenRequest.headers.get("authorization").startsWith("Basic "), true);
    assert.match(tokenRequest.body, /code_verifier=v{43}/);
    assert.equal(completed.request.clientId, CLIENT_ID);
    assert.match(completed.userId, /^oidc:v1:[a-f0-9]{64}$/);
    assert.deepEqual(completed.scope, ["mcp:read", "mcp:write"]);
    assert.deepEqual(Object.keys(completed.props), ["identity"]);
    assert.deepEqual(completed.props.identity, {
      authenticated: true,
      issuer: OIDC_ISSUER,
      subject: "subject-human-77",
      email: "human@example.test",
      emailVerified: true,
    });
    assert.equal(JSON.stringify(completed).includes("must-not-be-persisted"), false);
    assert.equal(JSON.stringify(completed).includes(idToken), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OIDC provider denial returns access_denied to the already validated MCP client", async () => {
  const provider = {
    async finishUpstream() {
      return {
        request: originalAuthorizationRequest(),
        data: {},
        headers: new Headers(),
      };
    },
  };
  const handler = createOAuthAuthorizationHandler();
  const response = await handler.fetch(
    new Request(OAUTH_ISSUER + "/callback?error=access_denied&state=opaque-upstream-state"),
    envWithOAuthProvider(provider),
  );
  assert.equal(response.status, 302);
  assert.match(response.headers.get("location"), /error=access_denied/);
  assert.match(response.headers.get("location"), /state=client-state-123/);
});

test("invalid upstream browser state is a local 400 and never creates an OAuth grant", async () => {
  let completed = 0;
  const provider = {
    async finishUpstream() { throw new AuthorizationError("invalid_request", { description: "Invalid upstream state." }); },
    async completeAuthorization() { completed += 1; },
  };
  const handler = createOAuthAuthorizationHandler();
  const response = await handler.fetch(
    new Request(OAUTH_ISSUER + "/callback?code=attacker-code&state=stolen-state"),
    envWithOAuthProvider(provider),
  );
  assert.equal(response.status, 400);
  assert.equal(completed, 0);
});
