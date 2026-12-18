import test from "node:test";
import assert from "node:assert/strict";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { createOAuthProvider } from "../identity/oauth-provider.js";

const OAUTH_ISSUER = "https://connector.example.test";
const RESOURCE = OAUTH_ISSUER + "/mcp";
const CLIENT_REDIRECT = "https://client.example.test/oauth/callback";
const ACCESS_ISSUER = "https://access.example.test/oidc/app";
const ACCESS_AUTHORIZATION = ACCESS_ISSUER + "/authorize";
const ACCESS_TOKEN = ACCESS_ISSUER + "/token";
const ACCESS_JWKS = ACCESS_ISSUER + "/jwks";
const ACCESS_CLIENT_ID = "access-client-id";
const ACCESS_CLIENT_SECRET = "access-client-secret-value-that-is-long-enough";
const CALLBACK = OAUTH_ISSUER + "/oauth/access/callback";

function memoryKv() {
  const values = new Map();
  return {
    async get(key, type) {
      const value = values.get(key);
      if (value === undefined) return null;
      return type === "json" || type?.type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    },
  };
}

function providerOptions() {
  return {
    apiRoute: "/mcp",
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
    defaultHandler: { async fetch() { return new Response("not configured", { status: 503 }); } },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    requiredScopes: ["mcp:read"],
    scopesSupported: ["mcp:read", "mcp:write", "offline_access"],
    resourceMetadata: {
      resource: RESOURCE,
      bearer_methods_supported: ["header"],
      resource_name: "Cloud Engineering Connector",
    },
    clientIdMetadataDocumentEnabled: true,
  };
}

function baseEnv(extra = {}) {
  return {
    OAUTH_KV: memoryKv(),
    OAUTH_ISSUER,
    MCP_RESOURCE_URL: RESOURCE,
    ...extra,
  };
}

function configuredAccess(extra = {}) {
  return {
    ACCESS_OIDC_ISSUER: ACCESS_ISSUER,
    ACCESS_OIDC_AUTHORIZATION_ENDPOINT: ACCESS_AUTHORIZATION,
    ACCESS_OIDC_TOKEN_ENDPOINT: ACCESS_TOKEN,
    ACCESS_OIDC_JWKS_URI: ACCESS_JWKS,
    ACCESS_OIDC_CLIENT_ID: ACCESS_CLIENT_ID,
    ACCESS_OIDC_CLIENT_SECRET: ACCESS_CLIENT_SECRET,
    ACCESS_OIDC_TOKEN_AUTH_METHOD: "client_secret_post",
    ACCESS_OIDC_CALLBACK_URI: CALLBACK,
    ...extra,
  };
}

function authUrl(clientId, overrides = {}) {
  const url = new URL(OAUTH_ISSUER + "/authorize");
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    scope: "mcp:read",
    state: "client-state-001",
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...overrides,
  })) url.searchParams.set(key, value);
  return url.toString();
}

async function registerClient(env, redirectUri = CLIENT_REDIRECT) {
  return getOAuthApi(providerOptions(), env).createClient({
    clientName: "Test MCP Client",
    redirectUris: [redirectUri],
    grantTypes: ["authorization_code"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
  });
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const value = headers.get("set-cookie");
  return value ? [value] : [];
}

function cookiePair(headers, namePrefix) {
  const match = getSetCookies(headers).map(value => /^([^=]+=([^;]*))/.exec(value)).find(value => value && value[1].startsWith(namePrefix));
  assert.ok(match, "expected transaction binding cookie " + namePrefix);
  return match[1];
}

function handleFrom(html) {
  const match = /name="handle" value="([A-Za-z0-9_-]+)"/.exec(html);
  assert.ok(match, "consent form must contain the one-time handle; response body: " + html);
  return match[1];
}

function formRequest(url, fields, cookie) {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
}

async function startConsent(provider, env, clientId, overrides = {}) {
  const requestUrl = authUrl(clientId, overrides);
  const helper = getOAuthApi(providerOptions(), env);
  const parsed = await helper.parseAuthRequest(new Request(requestUrl));
  const description = await helper.describeConsent(parsed);
  assert.ok(description.clientName);
  const response = await provider.fetch(new Request(requestUrl), env, { waitUntil() {} });
  const html = await response.text();
  return {
    response,
    html,
    handle: handleFrom(html),
    cookie: cookiePair(response.headers, "__Host-oauth-consent-"),
  };
}

async function approve(provider, env, clientId) {
  const started = await startConsent(provider, env, clientId);
  const response = await provider.fetch(formRequest(OAUTH_ISSUER + "/authorize", {
    handle: started.handle,
    decision: "approve",
  }, started.cookie), env, { waitUntil() {} });
  return { started, response, location: response.headers.get("location") };
}

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function signIdToken({ nonce, now = Math.floor(Date.now() / 1000), email = "actor@example.test" }) {
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: Uint8Array.of(1, 0, 1),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.kid = "access-test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const encode = value => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const header = encode({ alg: "RS256", kid: jwk.kid, typ: "JWT" });
  const claims = encode({
    iss: ACCESS_ISSUER,
    sub: "access-subject-9001",
    aud: ACCESS_CLIENT_ID,
    nonce,
    iat: now,
    exp: now + 300,
    ...(email ? { email, email_verified: false } : {}),
  });
  const input = header + "." + claims;
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    pair.privateKey,
    new TextEncoder().encode(input),
  );
  return { token: input + "." + base64url(signature), jwk };
}

test("missing Access OIDC configuration returns a no-store fail-closed response", async () => {
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const env = baseEnv();
  const response = await provider.fetch(new Request(OAUTH_ISSUER + "/authorize"), env, { waitUntil() {} });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("location"), null);
});

test("authorize requires the exact registered redirect URI before creating an upstream transaction", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const response = await provider.fetch(new Request(authUrl(client.clientId, {
    redirect_uri: "https://attacker.example.test/callback",
  })), env, { waitUntil() {} });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("authorize requires explicit client consent before redirecting to Access with PKCE S256", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const started = await startConsent(provider, env, client.clientId);
  assert.equal(started.response.status, 200);
  assert.match(started.html, /Test MCP Client/);
  assert.match(started.html, /mcp:read/);
  assert.match(started.html, /Approve/);
  assert.match(started.html, /Deny/);
  assert.equal(started.response.headers.get("location"), null);

  const response = await provider.fetch(formRequest(OAUTH_ISSUER + "/authorize", {
    handle: started.handle,
    decision: "approve",
  }, started.cookie), env, { waitUntil() {} });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin + location.pathname, ACCESS_AUTHORIZATION);
  assert.equal(location.searchParams.get("response_type"), "code");
  assert.equal(location.searchParams.get("client_id"), ACCESS_CLIENT_ID);
  assert.equal(location.searchParams.get("redirect_uri"), CALLBACK);
  assert.equal(location.searchParams.get("scope"), "openid email");
  assert.ok(location.searchParams.get("state"));
  assert.ok(location.searchParams.get("nonce"));
  assert.equal(location.searchParams.get("code_challenge_method"), "S256");
  assert.match(location.searchParams.get("code_challenge") || "", /^[A-Za-z0-9_-]{43}$/);
  assert.ok(getSetCookies(response.headers).some(value => value.includes("__Host-oauth-upstream-")));
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("denying client consent redirects only to the previously registered client URI", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const started = await startConsent(provider, env, client.clientId);
  const response = await provider.fetch(formRequest(OAUTH_ISSUER + "/authorize", {
    handle: started.handle,
    decision: "deny",
  }, started.cookie), env, { waitUntil() {} });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin + location.pathname, CLIENT_REDIRECT);
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "client-state-001");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("Access callback is browser-bound, consumes state once, and never exchanges an OAuth error", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const approved = await approve(provider, env, client.clientId);
  assert.equal(approved.response.status, 302);
  const upstreamCookie = cookiePair(approved.response.headers, "__Host-oauth-upstream-");
  const accessUrl = new URL(approved.location);
  const state = accessUrl.searchParams.get("state");
  let tokenCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { tokenCalls += 1; throw new Error("token endpoint must not be called"); };
  try {
    const wrongBrowser = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(state), {
      headers: { cookie: "__Host-oauth-upstream-unrelated=wrong" },
    }), env, { waitUntil() {} });
    assert.equal(wrongBrowser.status, 400);

    const callback = CALLBACK + "?state=" + encodeURIComponent(state) + "&error=access_denied";
    const denied = await provider.fetch(new Request(callback, { headers: { cookie: upstreamCookie } }), env, { waitUntil() {} });
    assert.equal(denied.status, 400);
    assert.equal(denied.headers.get("cache-control"), "no-store");

    const replay = await provider.fetch(new Request(callback, { headers: { cookie: upstreamCookie } }), env, { waitUntil() {} });
    assert.equal(replay.status, 400);
    assert.equal(tokenCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Access callback exchanges the code using the configured client auth method and completes only a verified identity", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const approved = await approve(provider, env, client.clientId);
  const accessUrl = new URL(approved.location);
  const state = accessUrl.searchParams.get("state");
  const nonce = accessUrl.searchParams.get("nonce");
  const upstreamCookie = cookiePair(approved.response.headers, "__Host-oauth-upstream-");
  const signed = await signIdToken({ nonce });
  const originalFetch = globalThis.fetch;
  let tokenRequest;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === ACCESS_TOKEN) {
      tokenRequest = { url, init, body: new URLSearchParams(init.body) };
      return new Response(JSON.stringify({
        access_token: "access-token-for-test-only",
        token_type: "Bearer",
        expires_in: 300,
        id_token: signed.token,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === ACCESS_JWKS) {
      return new Response(JSON.stringify({ keys: [signed.jwk] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected outbound request: " + url);
  };
  try {
    const response = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(state) + "&code=access-code-1", {
      headers: { cookie: upstreamCookie },
    }), env, { waitUntil() {} });
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get("location"));
    assert.equal(location.origin + location.pathname, CLIENT_REDIRECT);
    assert.ok(location.searchParams.get("code"));
    assert.equal(location.searchParams.get("state"), "client-state-001");
    assert.equal(tokenRequest.init.method, "POST");
    assert.equal(tokenRequest.init.redirect, "error");
    assert.equal(tokenRequest.body.get("grant_type"), "authorization_code");
    assert.equal(tokenRequest.body.get("code"), "access-code-1");
    assert.equal(tokenRequest.body.get("client_id"), ACCESS_CLIENT_ID);
    assert.equal(tokenRequest.body.get("client_secret"), ACCESS_CLIENT_SECRET);
    assert.ok(tokenRequest.body.get("code_verifier"));
    assert.equal(tokenRequest.body.get("redirect_uri"), CALLBACK);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Access token endpoint uses client_secret_basic only when explicitly configured", async () => {
  const env = baseEnv(configuredAccess({ ACCESS_OIDC_TOKEN_AUTH_METHOD: "client_secret_basic" }));
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const approved = await approve(provider, env, client.clientId);
  const accessUrl = new URL(approved.location);
  const state = accessUrl.searchParams.get("state");
  const nonce = accessUrl.searchParams.get("nonce");
  const upstreamCookie = cookiePair(approved.response.headers, "__Host-oauth-upstream-");
  const signed = await signIdToken({ nonce });
  const originalFetch = globalThis.fetch;
  let tokenRequest;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === ACCESS_TOKEN) {
      tokenRequest = { init, body: new URLSearchParams(init.body) };
      return new Response(JSON.stringify({ id_token: signed.token }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (url === ACCESS_JWKS) {
      return new Response(JSON.stringify({ keys: [signed.jwk] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    throw new Error("Unexpected outbound request: " + url);
  };
  try {
    const response = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(state) + "&code=basic-auth-code", {
      headers: { cookie: upstreamCookie },
    }), env, { waitUntil() {} });
    assert.equal(response.status, 302);
    assert.match(tokenRequest.init.headers.authorization, /^Basic /);
    assert.equal(tokenRequest.body.has("client_id"), false);
    assert.equal(tokenRequest.body.has("client_secret"), false);
    assert.equal(tokenRequest.body.get("code_verifier") !== null, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callback never completes an authorization when the Access token response has no ID token", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const approved = await approve(provider, env, client.clientId);
  const state = new URL(approved.location).searchParams.get("state");
  const upstreamCookie = cookiePair(approved.response.headers, "__Host-oauth-upstream-");
  const originalFetch = globalThis.fetch;
  let tokenCalls = 0;
  globalThis.fetch = async input => {
    assert.equal(String(input), ACCESS_TOKEN);
    tokenCalls += 1;
    return new Response(JSON.stringify({ access_token: "not-an-id-token" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const response = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(state) + "&code=missing-id-token", {
      headers: { cookie: upstreamCookie },
    }), env, { waitUntil() {} });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(tokenCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("callback rejects a missing authorization code before contacting the token endpoint", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const approved = await approve(provider, env, client.clientId);
  const state = new URL(approved.location).searchParams.get("state");
  const upstreamCookie = cookiePair(approved.response.headers, "__Host-oauth-upstream-");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("token endpoint must not be called"); };
  try {
    const response = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(state), {
      headers: { cookie: upstreamCookie },
    }), env, { waitUntil() {} });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callback rejects malformed encrypted upstream transaction data before token exchange", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const options = providerOptions();
  const api = getOAuthApi(options, env);
  const parsed = await api.parseAuthRequest(new Request(authUrl(client.clientId)));
  const consent = await api.beginConsent(parsed);
  const consentCookie = cookiePair({ getSetCookie: () => consent.headers.getSetCookie?.() || [consent.headers.get("set-cookie")] }, "__Host-oauth-consent-");
  const form = formRequest(OAUTH_ISSUER + "/authorize", { handle: consent.handle, decision: "approve" }, consentCookie);
  const approved = await api.approveConsent(form, consent.handle);
  const upstream = await api.beginUpstream(approved.request, {
    data: { nonce: "", codeVerifier: "malformed" },
    headers: approved.headers,
  });
  const upstreamCookie = cookiePair(upstream.headers, "__Host-oauth-upstream-");
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("token endpoint must not be called"); };
  try {
    const response = await provider.fetch(new Request(CALLBACK + "?state=" + encodeURIComponent(upstream.state) + "&code=some-code", {
      headers: { cookie: upstreamCookie },
    }), env, { waitUntil() {} });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authorize rejects PKCE plain downgrade before creating consent or Access state", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  const response = await provider.fetch(new Request(authUrl(client.clientId, {
    code_challenge_method: "plain",
  })), env, { waitUntil() {} });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(getSetCookies(response.headers).length, 0);
});



test("authorize rejects unsupported Actor write and refresh scopes", async () => {
  const env = baseEnv(configuredAccess());
  const client = await registerClient(env);
  const provider = createOAuthProvider({
    issuer: OAUTH_ISSUER,
    resource: RESOURCE,
    apiHandler: { async fetch() { return Response.json({ ok: true }); } },
  });
  for (const scope of ["mcp:read mcp:write", "mcp:read offline_access"]) {
    const response = await provider.fetch(new Request(authUrl(client.clientId, { scope })), env, { waitUntil() {} });
    assert.equal(response.status, 400, scope);
    assert.equal(response.headers.get("location"), null, scope);
    assert.equal(response.headers.get("cache-control"), "no-store", scope);
  }
});
