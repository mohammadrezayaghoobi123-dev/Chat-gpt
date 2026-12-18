import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { verifyAccessIdToken } from "./access-oidc.js";
import { deriveOidcIdentityIds } from "./tenant-context.js";

const CALLBACK_PATH = "/oauth/access/callback";
const MAX_FORM_BYTES = 8_192;
const MAX_TOKEN_RESPONSE_BYTES = 65_536;
const ACCESS_SCOPES = Object.freeze(["openid", "email"]);

function failResponse(status, message = "Authorization request could not be completed.") {
  return new Response(message, {
    status,
    headers: {
      "cache-control": "no-store",
      pragma: "no-cache",
      "content-type": "text/plain; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

function canonicalHttpsEndpoint(value, label) {
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) {
    throw new TypeError(label + " is unavailable.");
  }
  let parsed;
  try { parsed = new URL(value); } catch { throw new TypeError(label + " is invalid."); }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.toString() !== value
  ) throw new TypeError(label + " must be a canonical HTTPS URL.");
  return parsed;
}

function nonEmpty(value, maxLength) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function accessConfiguration(env, providerConfig) {
  try {
    const issuer = canonicalHttpsEndpoint(env.ACCESS_OIDC_ISSUER, "ACCESS_OIDC_ISSUER");
    const authorizationEndpoint = canonicalHttpsEndpoint(env.ACCESS_OIDC_AUTHORIZATION_ENDPOINT, "ACCESS_OIDC_AUTHORIZATION_ENDPOINT");
    const tokenEndpoint = canonicalHttpsEndpoint(env.ACCESS_OIDC_TOKEN_ENDPOINT, "ACCESS_OIDC_TOKEN_ENDPOINT");
    const jwksUri = canonicalHttpsEndpoint(env.ACCESS_OIDC_JWKS_URI, "ACCESS_OIDC_JWKS_URI");
    const callbackUri = canonicalHttpsEndpoint(env.ACCESS_OIDC_CALLBACK_URI, "ACCESS_OIDC_CALLBACK_URI");
    const expectedCallback = new URL(CALLBACK_PATH, providerConfig.issuer).toString();
    if (
      authorizationEndpoint.origin !== issuer.origin ||
      tokenEndpoint.origin !== issuer.origin ||
      jwksUri.origin !== issuer.origin ||
      callbackUri.toString() !== expectedCallback ||
      !nonEmpty(env.ACCESS_OIDC_CLIENT_ID, 256) ||
      !nonEmpty(env.ACCESS_OIDC_CLIENT_SECRET, 512) ||
      !["client_secret_basic", "client_secret_post"].includes(env.ACCESS_OIDC_TOKEN_AUTH_METHOD) ||
      env.OAUTH_ISSUER !== providerConfig.issuer ||
      env.MCP_RESOURCE_URL !== providerConfig.resource
    ) return null;
    return Object.freeze({
      issuer: issuer.toString(),
      authorizationEndpoint: authorizationEndpoint.toString(),
      tokenEndpoint: tokenEndpoint.toString(),
      jwksUri: jwksUri.toString(),
      callbackUri: callbackUri.toString(),
      clientId: env.ACCESS_OIDC_CLIENT_ID,
      clientSecret: env.ACCESS_OIDC_CLIENT_SECRET,
      tokenEndpointAuthMethod: env.ACCESS_OIDC_TOKEN_AUTH_METHOD,
    });
  } catch {
    return null;
  }
}

async function readBoundedText(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    throw new Error("form_too_large");
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error("invalid_form");
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error("form_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function randomBase64Url(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function redirectResponse(location, headers = new Headers()) {
  const output = new Headers(headers);
  output.set("location", location);
  output.set("cache-control", "no-store");
  output.set("pragma", "no-cache");
  return new Response(null, { status: 302, headers: output });
}

async function fetchJsonLimited(url, init, maxBytes = MAX_TOKEN_RESPONSE_BYTES) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      cache: "no-store",
      signal: init.signal || AbortSignal.timeout(5_000),
    });
  } catch {
    throw new Error("upstream_unavailable");
  }
  if (!response || response.status !== 200 || !response.body) throw new Error("upstream_rejected");
  const contentType = response.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) throw new Error("upstream_rejected");
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    try { await response.body.cancel(); } catch {}
    throw new Error("upstream_response_too_large");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error("upstream_rejected");
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error("upstream_response_too_large");
      }
      chunks.push(value);
    }
  } catch {
    try { await reader.cancel(); } catch {}
    throw new Error("upstream_rejected");
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error("upstream_rejected");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("upstream_rejected"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("upstream_rejected");
  return parsed;
}

function formEncode(value) {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

function basicAuthorization(clientId, clientSecret) {
  return "Basic " + btoa(formEncode(clientId) + ":" + formEncode(clientSecret));
}

async function exchangeAuthorizationCode(config, code, codeVerifier) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.callbackUri,
    code_verifier: codeVerifier,
  });
  const headers = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  if (config.tokenEndpointAuthMethod === "client_secret_basic") {
    headers.authorization = basicAuthorization(config.clientId, config.clientSecret);
  } else {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  }
  const tokenResponse = await fetchJsonLimited(config.tokenEndpoint, {
    method: "POST",
    headers,
    body: body.toString(),
  });
  if (!nonEmpty(tokenResponse.id_token, 16_384)) throw new Error("id_token_missing");
  return tokenResponse.id_token;
}


function validTransactionData(value) {
  return value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    nonEmpty(value.nonce, 128) &&
    /^[A-Za-z0-9._~-]{43,128}$/.test(value.codeVerifier);
}

async function authorizeGet(request, env, api, config, providerOptions) {
  let authRequest;
  let description;
  try {
    authRequest = await api.parseAuthRequest(request);
    if (
      !Array.isArray(authRequest.scope) ||
      authRequest.scope.some(scope => !providerOptions.scopesSupported.includes(scope))
    ) return failResponse(400);
    description = await api.describeConsent(authRequest);
  } catch {
    return failResponse(400);
  }
  let transaction;
  try { transaction = await api.beginConsent(authRequest); }
  catch { return failResponse(400); }
  const scopes = description.scope.map(scope => "<li>" + escapeHtml(scope) + "</li>").join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize MCP access</title></head><body><main><h1>Authorize access</h1><p><strong>${escapeHtml(description.clientName)}</strong> is requesting access.</p><p>Redirect destination: <strong>${escapeHtml(description.redirectHost)}</strong></p><h2>Requested permissions</h2><ul>${scopes}</ul><form method="post" action="/authorize"><input type="hidden" name="handle" value="${escapeHtml(transaction.handle)}"><button type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></form></main></body></html>`;
  const headers = new Headers(transaction.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("content-security-policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  headers.set("x-content-type-options", "nosniff");
  return new Response(html, { status: 200, headers });
}

async function authorizePost(request, api, config) {
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return failResponse(415);
  }
  let form;
  try { form = new URLSearchParams(await readBoundedText(request, MAX_FORM_BYTES)); }
  catch { return failResponse(400); }
  const handle = form.get("handle");
  const decision = form.get("decision");
  if (!nonEmpty(handle, 128) || !["approve", "deny"].includes(decision)) return failResponse(400);
  if (decision === "deny") {
    try {
      const denied = await api.denyConsent(request, handle);
      return redirectResponse(denied.redirectTo, denied.headers);
    } catch {
      return failResponse(400);
    }
  }
  try {
    const approved = await api.approveConsent(request, handle);
    const nonce = randomBase64Url();
    const codeVerifier = randomBase64Url();
    const codeChallenge = await pkceChallenge(codeVerifier);
    const upstream = await api.beginUpstream(approved.request, {
      data: { nonce, codeVerifier },
      headers: approved.headers,
    });
    const authorizationUrl = new URL(config.authorizationEndpoint);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", config.clientId);
    authorizationUrl.searchParams.set("redirect_uri", config.callbackUri);
    authorizationUrl.searchParams.set("scope", ACCESS_SCOPES.join(" "));
    authorizationUrl.searchParams.set("state", upstream.state);
    authorizationUrl.searchParams.set("nonce", nonce);
    authorizationUrl.searchParams.set("code_challenge", codeChallenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    return redirectResponse(authorizationUrl.toString(), upstream.headers);
  } catch {
    return failResponse(400);
  }
}

async function callbackGet(request, env, api, config) {
  let resumed;
  try { resumed = await api.finishUpstream(request); }
  catch { return failResponse(400); }
  const query = new URL(request.url).searchParams;
  if (query.has("error") || !nonEmpty(query.get("code"), 4_096) || !validTransactionData(resumed.data)) {
    return failResponse(400);
  }
  try {
    const idToken = await exchangeAuthorizationCode(config, query.get("code"), resumed.data.codeVerifier);
    const identity = await verifyAccessIdToken({
      idToken,
      issuer: config.issuer,
      audience: config.clientId,
      nonce: resumed.data.nonce,
      jwksUri: config.jwksUri,
    });
    const identityIds = await deriveOidcIdentityIds({
      issuer: identity.issuer,
      subject: identity.subject,
    });
    const userId = identityIds.oauthUserId;
    const props = {
      identityVersion: 1,
      issuer: identity.issuer,
      subject: identity.subject,
      principalId: identityIds.principalId,
      ...(identity.email ? { email: identity.email } : {}),
      ...(typeof identity.emailVerified === "boolean" ? { emailVerified: identity.emailVerified } : {}),
    };
    const completed = await api.completeAuthorization({
      request: resumed.request,
      userId,
      metadata: { identityProvider: "cloudflare-access-oidc" },
      scope: resumed.request.scope,
      props,
    });
    return redirectResponse(completed.redirectTo, resumed.headers);
  } catch {
    return failResponse(400);
  }
}

/** Application-owned OAuth authorization and Access OIDC callback routes. */
export function createAccessUpstreamHandler({ providerOptions, issuer, resource } = {}) {
  if (!providerOptions || typeof issuer !== "string" || typeof resource !== "string") {
    throw new TypeError("OAuth provider options are required.");
  }
  return {
    async fetch(request, env) {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/authorize" && pathname !== CALLBACK_PATH) {
        return failResponse(404, "Not found");
      }
      if (pathname === "/authorize" && !["GET", "POST"].includes(request.method)) {
        return failResponse(405, "Method not allowed");
      }
      if (pathname === CALLBACK_PATH && request.method !== "GET") {
        return failResponse(405, "Method not allowed");
      }
      const config = accessConfiguration(env || {}, { issuer, resource });
      if (!config || !env?.OAUTH_KV) return failResponse(503, "Access sign-in is not configured.");
      let api;
      try { api = getOAuthApi(providerOptions, env); }
      catch { return failResponse(503, "OAuth storage is unavailable."); }
      if (pathname === "/authorize") {
        return request.method === "GET"
          ? authorizeGet(request, env, api, config, providerOptions)
          : authorizePost(request, api, config);
      }
      return callbackGet(request, env, api, config);
    },
  };
}
