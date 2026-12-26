import { AuthorizationError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { resolvePrincipal } from "./tenant-context.js";
import {
  buildOidcAuthorizationUrl,
  createOidcTransactionSecrets,
  discoverOidcProvider,
  exchangeOidcAuthorizationCode,
  verifyOidcIdToken,
} from "./oidc-authentication.js";

const SECURITY_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
});

function response(body, status = 200, headers = {}) {
  const merged = new Headers(SECURITY_HEADERS);
  new Headers(headers).forEach((value, name) => {
    if (name.toLowerCase() !== "content-security-policy") merged.set(name, value);
  });
  return new Response(body, { status, headers: merged });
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

function requiredOidcConfig(env) {
  if (!env || typeof env.OIDC_ISSUER !== "string" ||
      typeof env.OIDC_CLIENT_ID !== "string" ||
      typeof env.OIDC_CLIENT_SECRET !== "string" ||
      typeof env.OIDC_ALLOWED_ENDPOINT_ORIGINS !== "string" ||
      typeof env.OAUTH_ISSUER !== "string") return false;
  return env.OIDC_ISSUER.length > 0 && env.OIDC_CLIENT_ID.length > 0 &&
    env.OIDC_CLIENT_SECRET.length > 0 && env.OIDC_ALLOWED_ENDPOINT_ORIGINS.length > 0 &&
    env.OAUTH_ISSUER.length > 0;
}

function callbackUri(env) {
  const issuer = new URL(env.OAUTH_ISSUER);
  if (issuer.protocol !== "https:" || issuer.username || issuer.password ||
      issuer.search || issuer.hash) throw new Error("OAuth issuer configuration is invalid.");
  return new URL("/callback", issuer.origin).toString();
}

function renderConsentPage({ handle, clientName, clientId, redirectUri, requestedScopes }) {
  const scopes = [
    ["mcp:read", "Read project metadata and files"],
    ["mcp:write", "Create proposed changes and Draft pull requests"],
  ];
  const controls = scopes.map(([scope, description]) => {
    const checked = requestedScopes.includes(scope) ? " checked" : "";
    return '<label><input type="checkbox" name="scope" value="' + scope + '"' + checked +
      '> ' + escapeHtml(description) + '</label>';
  }).join("");
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>Authorize Master Brain MCP</title></head><body>" +
    "<main><h1>Authorize Master Brain MCP</h1>" +
    "<p>Client: <strong>" + escapeHtml(clientName) + "</strong></p>" +
    "<p>Client identifier: <code>" + escapeHtml(clientId) + "</code></p>" +
    "<p>Redirect destination: <code>" + escapeHtml(redirectUri) + "</code></p>" +
    "<p>Select the access this client may receive. Read access is required.</p>" +
    '<form method="post" action="/authorize">' +
    '<input type="hidden" name="handle" value="' + escapeHtml(handle) + '">' +
    controls +
    '<p><button type="submit" name="decision" value="approve">Continue to sign in</button> ' +
    '<button type="submit" name="decision" value="deny">Deny</button></p>' +
    "</form></main></body></html>";
}

function redirectResponse(headers, location) {
  headers.set("location", location);
  return response(null, 302, headers);
}

function localUnavailable() {
  return response("OIDC sign-in is not configured.", 503, {
    "content-type": "text/plain; charset=utf-8",
  });
}

async function beginAuthorization(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  let authRequest;
  try {
    authRequest = await oauth.parseAuthRequest(request);
  } catch (error) {
    if (error?.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) {
      return response("Authorization request rejected.", 400, {
        "content-type": "text/plain; charset=utf-8",
      });
    }
    throw error;
  }
  const client = await oauth.lookupClient(authRequest.clientId);
  const consent = await oauth.beginConsent(authRequest);
  const requestedScopes = Array.isArray(authRequest.scope) ? authRequest.scope : [];
  const clientName = client?.clientName || client?.client_name || client?.name || authRequest.clientId;
  const headers = new Headers(consent.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  return response(renderConsentPage({
    handle: consent.handle,
    clientName,
    clientId: authRequest.clientId,
    redirectUri: authRequest.redirectUri,
    requestedScopes,
  }), 200, headers);
}

async function finishAuthorization(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = form.get("handle");
  if (typeof handle !== "string" || handle.length < 1 || handle.length > 512) {
    return response("Authorization transaction is invalid or expired.", 400, {
      "content-type": "text/plain; charset=utf-8",
    });
  }
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return response(null, 302, denied.headers);
  }
  const scopes = [...new Set(form.getAll("scope").filter(
    value => value === "mcp:read" || value === "mcp:write",
  ))];
  if (!scopes.includes("mcp:read")) {
    const denied = await oauth.denyConsent(request, handle);
    return response(null, 302, denied.headers);
  }

  const approved = await oauth.approveConsent(request, handle, { scope: scopes });
  const metadata = await discoverOidcProvider({
    issuer: env.OIDC_ISSUER,
    allowedEndpointOrigins: env.OIDC_ALLOWED_ENDPOINT_ORIGINS,
  });
  const transaction = await createOidcTransactionSecrets();
  const upstream = await oauth.beginUpstream(approved.request, {
    data: transaction,
    headers: approved.headers,
  });
  const location = buildOidcAuthorizationUrl({
    metadata,
    clientId: env.OIDC_CLIENT_ID,
    redirectUri: callbackUri(env),
    state: upstream.state,
    nonce: transaction.nonce,
    challenge: transaction.challenge,
  });
  return redirectResponse(upstream.headers, location);
}

async function finishOidcCallback(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const { request: original, data, headers } = await oauth.finishUpstream(request);
  const params = new URL(request.url).searchParams;
  if (params.has("error")) {
    return redirectResponse(
      headers,
      authorizationErrorRedirect(original, "access_denied"),
    );
  }
  const code = params.get("code");
  if (typeof code !== "string" || !code ||
      !data || typeof data.verifier !== "string" || typeof data.nonce !== "string") {
    return redirectResponse(
      headers,
      authorizationErrorRedirect(original, "access_denied"),
    );
  }

  const metadata = await discoverOidcProvider({
    issuer: env.OIDC_ISSUER,
    allowedEndpointOrigins: env.OIDC_ALLOWED_ENDPOINT_ORIGINS,
  });
  const idToken = await exchangeOidcAuthorizationCode({
    code,
    verifier: data.verifier,
    redirectUri: callbackUri(env),
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    metadata,
  });
  const identity = await verifyOidcIdToken({
    idToken,
    issuer: metadata.issuer,
    clientId: env.OIDC_CLIENT_ID,
    nonce: data.nonce,
    jwksUri: metadata.jwksUri,
    allowedEndpointOrigins: env.OIDC_ALLOWED_ENDPOINT_ORIGINS,
  });
  const principal = await resolvePrincipal({
    credential: null,
    authenticator: { async authenticate() { return identity; } },
  });
  const completed = await oauth.completeAuthorization({
    request: original,
    userId: principal.id,
    metadata: {},
    scope: original.scope,
    props: { identity },
  });
  return redirectResponse(headers, completed.redirectTo);
}

export function createOAuthAuthorizationHandler() {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz" && request.method === "GET") {
        return response(JSON.stringify({
          status: "ok",
          service: "cloud-engineering-connector",
          version: "0.1.0",
          execution: "cloudflare-workers",
          laptop_dependency: false,
        }), 200, { "content-type": "application/json; charset=utf-8" });
      }
      if (!requiredOidcConfig(env) || !env.OAUTH_KV) return localUnavailable();
      try {
        if (url.pathname === "/authorize" && request.method === "GET") {
          return await beginAuthorization(request, env);
        }
        if (url.pathname === "/authorize" && request.method === "POST") {
          return await finishAuthorization(request, env);
        }
        if (url.pathname === "/callback" && request.method === "GET") {
          return await finishOidcCallback(request, env);
        }
        if (url.pathname === "/authorize" || url.pathname === "/callback") {
          return response("Method not allowed.", 405, {
            "allow": url.pathname === "/authorize" ? "GET, POST" : "GET",
            "content-type": "text/plain; charset=utf-8",
          });
        }
        return response("Not found.", 404, { "content-type": "text/plain; charset=utf-8" });
      } catch (error) {
        if (error instanceof AuthorizationError) {
          return response("Authorization transaction rejected.", 400, {
            "content-type": "text/plain; charset=utf-8",
          });
        }
        return response("OIDC authorization failed.", 503, {
          "content-type": "text/plain; charset=utf-8",
        });
      }
    },
  };
}
