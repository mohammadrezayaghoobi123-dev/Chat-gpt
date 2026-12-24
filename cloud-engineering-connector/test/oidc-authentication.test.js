import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  discoverOidcProvider,
  verifyOidcIdToken,
} from "../identity/oidc-authentication.js";

const crypto = webcrypto;
const ISSUER = "https://id.example.test";
const CLIENT_ID = "master-brain-mcp";
const NONCE = "nonce-for-this-browser-transaction";
const NOW_MS = 1_800_000_000_000;
const NOW = Math.floor(NOW_MS / 1000);

const pair = await crypto.subtle.generateKey({
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
}, true, ["sign", "verify"]);
const publicJwk = {
  ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
  kid: "test-key",
  alg: "RS256",
  use: "sig",
  key_ops: ["verify"],
};

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function signedToken(overrides = {}, signingKey = pair.privateKey, algorithm = "RS256") {
  const header = { alg: algorithm, kid: "test-key", typ: "JWT" };
  const claims = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: "oidc-user-42",
    exp: NOW + 300,
    iat: NOW - 5,
    nonce: NONCE,
    email: "human@example.test",
    email_verified: true,
    ...overrides,
  };
  const input = base64url(Buffer.from(JSON.stringify(header))) + "." +
    base64url(Buffer.from(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    signingKey,
    Buffer.from(input),
  );
  return input + "." + base64url(signature);
}

async function signedTokenWithJsonWhitespace() {
  const header = { alg: "RS256", kid: "test-key", typ: "JWT" };
  const claims = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: "oidc-user-42",
    exp: NOW + 300,
    iat: NOW - 5,
    nonce: NONCE,
    email: "human@example.test",
    email_verified: true,
  };
  const jsonWithWhitespace = value => {
    const source = JSON.stringify(value);
    let result = "";
    let inString = false;
    let escaped = false;
    for (const character of source) {
      result += character;
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === ",") result += "\\t\\r\\n ";
      else if (character === ":") result += " \\t";
    }
    return result;
  };
  const input = base64url(Buffer.from(jsonWithWhitespace(header))) + "." +
    base64url(Buffer.from(jsonWithWhitespace(claims)));
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    pair.privateKey,
    Buffer.from(input),
  );
  return input + "." + base64url(signature);
}

function jwksResponse(keys = [publicJwk]) {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("verifies an RS256 OIDC ID token and returns only minimal verified identity claims", async () => {
  const idToken = await signedToken();
  const identity = await verifyOidcIdToken({
    idToken,
    issuer: ISSUER,
    clientId: CLIENT_ID,
    nonce: NONCE,
    jwksUri: ISSUER + "/keys",
    allowedEndpointOrigins: [ISSUER],
    nowMs: NOW_MS,
    fetchImpl: async url => {
      assert.equal(String(url), ISSUER + "/keys");
      return jwksResponse();
    },
  });
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "oidc-user-42",
    email: "human@example.test",
    emailVerified: true,
  });
  assert.deepEqual(Object.keys(identity).sort(), [
    "authenticated", "email", "emailVerified", "issuer", "subject",
  ]);
});

test("accepts JSON whitespace outside JWT values", async () => {
  const idToken = await signedTokenWithJsonWhitespace();
  const identity = await verifyOidcIdToken({
    idToken,
    issuer: ISSUER,
    clientId: CLIENT_ID,
    nonce: NONCE,
    jwksUri: ISSUER + "/keys",
    allowedEndpointOrigins: [ISSUER],
    nowMs: NOW_MS,
    fetchImpl: async () => jwksResponse(),
  });
  assert.equal(identity.authenticated, true);
  assert.equal(identity.subject, "oidc-user-42");
});

test("rejects a token signed by a key not present in the trusted issuer JWKS", async () => {
  const other = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const idToken = await signedToken({}, other.privateKey);
  await assert.rejects(verifyOidcIdToken({
    idToken, issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE,
    jwksUri: ISSUER + "/keys", allowedEndpointOrigins: [ISSUER], nowMs: NOW_MS,
    fetchImpl: async () => jwksResponse(),
  }), error => error.code === "OIDC_ID_TOKEN_REJECTED");
});

test("rejects wrong issuer, audience, and nonce", async t => {
  for (const [name, claims] of [
    ["issuer", { iss: "https://attacker.example.test" }],
    ["audience", { aud: "another-client" }],
    ["nonce", { nonce: "another-browser" }],
  ]) {
    await t.test(name, async () => {
      const idToken = await signedToken(claims);
      await assert.rejects(verifyOidcIdToken({
        idToken, issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE,
        jwksUri: ISSUER + "/keys", allowedEndpointOrigins: [ISSUER], nowMs: NOW_MS,
        fetchImpl: async () => jwksResponse(),
      }), error => error.code === "OIDC_ID_TOKEN_REJECTED");
    });
  }
});

test("rejects expired, future-issued, and unverified-email ID tokens", async t => {
  for (const [name, claims] of [
    ["expired", { exp: NOW - 1 }],
    ["future iat", { iat: NOW + 61 }],
    ["unverified email", { email_verified: false }],
    ["missing subject", { sub: "" }],
    ["missing email", { email: undefined }],
  ]) {
    await t.test(name, async () => {
      const idToken = await signedToken(claims);
      await assert.rejects(verifyOidcIdToken({
        idToken, issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE,
        jwksUri: ISSUER + "/keys", allowedEndpointOrigins: [ISSUER], nowMs: NOW_MS,
        fetchImpl: async () => jwksResponse(),
      }), error => error.code === "OIDC_ID_TOKEN_REJECTED");
    });
  }
});

test("rejects unsupported JWT algorithms and unknown key IDs", async t => {
  await t.test("unsupported algorithm", async () => {
    const idToken = await signedToken({}, pair.privateKey, "HS256");
    await assert.rejects(verifyOidcIdToken({
      idToken, issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE,
      jwksUri: ISSUER + "/keys", allowedEndpointOrigins: [ISSUER], nowMs: NOW_MS,
      fetchImpl: async () => jwksResponse(),
    }), error => error.code === "OIDC_ID_TOKEN_REJECTED");
  });
  await t.test("unknown kid", async () => {
    const idToken = await signedToken();
    await assert.rejects(verifyOidcIdToken({
      idToken, issuer: ISSUER, clientId: CLIENT_ID, nonce: NONCE,
      jwksUri: ISSUER + "/keys", allowedEndpointOrigins: [ISSUER], nowMs: NOW_MS,
      fetchImpl: async () => jwksResponse([]),
    }), error => error.code === "OIDC_ID_TOKEN_REJECTED");
  });
});

test("OIDC discovery requires exact issuer and explicitly allowed HTTPS endpoint origins", async t => {
  const metadata = {
    issuer: ISSUER,
    authorization_endpoint: ISSUER + "/authorize",
    token_endpoint: ISSUER + "/token",
    jwks_uri: ISSUER + "/keys",
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic"],
  };
  await t.test("valid metadata", async () => {
    const result = await discoverOidcProvider({
      issuer: ISSUER,
      allowedEndpointOrigins: [ISSUER],
      fetchImpl: async () => new Response(JSON.stringify(metadata), {
        status: 200, headers: { "content-type": "application/json" },
      }),
    });
    assert.equal(result.issuer, ISSUER);
    assert.equal(result.authorizationEndpoint, ISSUER + "/authorize");
    assert.equal(result.tokenEndpoint, ISSUER + "/token");
    assert.equal(result.jwksUri, ISSUER + "/keys");
  });
  await t.test("issuer mismatch", async () => {
    await assert.rejects(discoverOidcProvider({
      issuer: ISSUER,
      allowedEndpointOrigins: [ISSUER],
      fetchImpl: async () => Response.json({ ...metadata, issuer: "https://wrong.example.test" }),
    }), error => error.code === "OIDC_DISCOVERY_REJECTED");
  });
  await t.test("endpoint origin not allowlisted", async () => {
    await assert.rejects(discoverOidcProvider({
      issuer: ISSUER,
      allowedEndpointOrigins: [ISSUER],
      fetchImpl: async () => Response.json({
        ...metadata,
        token_endpoint: "https://internal.example.test/token",
      }),
    }), error => error.code === "OIDC_DISCOVERY_REJECTED");
  });
  await t.test("redirect refused", async () => {
    await assert.rejects(discoverOidcProvider({
      issuer: ISSUER,
      allowedEndpointOrigins: [ISSUER],
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: ISSUER + "/other" } }),
    }), error => error.code === "OIDC_DISCOVERY_REJECTED");
  });
});
