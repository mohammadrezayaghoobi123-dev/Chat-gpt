import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { verifyAccessIdToken } from "../identity/access-oidc.js";

const ISSUER = "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-123";
const AUDIENCE = "client-123";
const NONCE = "nonce-value-that-is-long-enough-for-a-test";
const NOW = 1_800_000_000_000;
let fixtureSequence = 0;

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function encodeJson(value) {
  return base64url(Buffer.from(JSON.stringify(value)));
}

async function fixture(overrides = {}) {
  const pair = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.kid = "access-test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const claims = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "access-subject-001",
    email: "person@example.test",
    email_verified: true,
    nonce: NONCE,
    iat: Math.floor(NOW / 1000),
    exp: Math.floor(NOW / 1000) + 300,
    ...overrides.claims,
  };
  const header = { alg: "RS256", typ: "JWT", kid: "access-test-key", ...overrides.header };
  const signingInput = encodeJson(header) + "." + encodeJson(claims);
  const signature = await webcrypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  const token = signingInput + "." + base64url(signature);
  const jwksUri = "https://team.cloudflareaccess.com/test-jwks/" + (++fixtureSequence);
  const fetcher = async (url) => {
    assert.equal(url, jwksUri);
    return Response.json({ keys: overrides.jwks || [jwk] });
  };
  const privateJwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    token,
    jwk,
    privateJwk,
    jwksUri,
    fetcher,
    options: {
      idToken: token,
      issuer: ISSUER,
      audience: AUDIENCE,
      nonce: NONCE,
      jwksUri,
      fetcher,
      nowMs: NOW,
    },
  };
}

test("valid Access OIDC ID token yields only validated identity claims", async () => {
  const value = await fixture();
  const identity = await verifyAccessIdToken(value.options);
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "access-subject-001",
    email: "person@example.test",
    emailVerified: true,
  });
});

test("rejects an ID token with a different issuer", async () => {
  const value = await fixture({ claims: { iss: "https://attacker.example" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects an ID token with a different audience", async () => {
  const value = await fixture({ claims: { aud: "another-client" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects a mismatched authorized party claim even with a single audience", async () => {
  const value = await fixture({ claims: { azp: "another-client" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects an ID token with a mismatched nonce", async () => {
  const value = await fixture({ claims: { nonce: "attacker-nonce" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects expired tokens through the expiration boundary", async () => {
  const past = Math.floor(NOW / 1000) - 600;
  const value = await fixture({ claims: { iat: past - 300, exp: past } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects tokens that are not yet valid or issued in the future", async () => {
  for (const claims of [
    { nbf: Math.floor(NOW / 1000) + 120 },
    { iat: Math.floor(NOW / 1000) + 120 },
  ]) {
    const value = await fixture({ claims });
    await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
  }
});

test("rejects tokens issued too far in the past or with an excessive lifetime", async () => {
  const now = Math.floor(NOW / 1000);
  for (const claims of [
    { iat: now - 90_000, exp: now + 300 },
    { exp: now + 90_000 },
  ]) {
    const value = await fixture({ claims });
    await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
  }
});

test("rejects an ID token without a non-empty subject", async () => {
  const value = await fixture({ claims: { sub: "" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("accepts a valid ID token when optional email and email_verified claims are absent", async () => {
  const value = await fixture({ claims: { email: undefined, email_verified: undefined } });
  const identity = await verifyAccessIdToken(value.options);
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "access-subject-001",
  });
});

test("accepts a valid email claim without requiring email_verified", async () => {
  const value = await fixture({ claims: { email_verified: undefined } });
  const identity = await verifyAccessIdToken(value.options);
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "access-subject-001",
    email: "person@example.test",
  });
});

test("omits malformed optional email metadata without rejecting the issuer-subject identity", async () => {
  const value = await fixture({ claims: { email: "not-an-email", email_verified: true } });
  const identity = await verifyAccessIdToken(value.options);
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "access-subject-001",
  });
});

test("preserves explicit email_verified=false as metadata, not as an authentication failure", async () => {
  const value = await fixture({ claims: { email_verified: false } });
  const identity = await verifyAccessIdToken(value.options);
  assert.deepEqual(identity, {
    authenticated: true,
    issuer: ISSUER,
    subject: "access-subject-001",
    email: "person@example.test",
    emailVerified: false,
  });
});

test("rejects an unsupported signing algorithm before accepting claims", async () => {
  const value = await fixture({ header: { alg: "none" } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("rejects remote key references and unsupported critical JWT header extensions", async () => {
  for (const header of [
    { jku: "https://attacker.example/jwks.json" },
    { x5u: "https://attacker.example/cert.pem" },
    { crit: ["b64"], b64: false },
  ]) {
    const value = await fixture({ header });
    await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
  }
});

test("rejects duplicate matching JWKS signing keys instead of selecting the first", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyAccessIdToken({
      ...value.options,
      fetcher: async () => Response.json({ keys: [value.jwk, { ...value.jwk }] }),
    }),
    /OIDC token rejected/,
  );
});

test("rejects JWKS keys with private or remote key material", async () => {
  const value = await fixture();
  const privateKey = { ...value.jwk, d: value.privateJwk.d };
  await assert.rejects(
    verifyAccessIdToken({
      ...value.options,
      fetcher: async () => Response.json({ keys: [privateKey] }),
    }),
    /OIDC token rejected/,
  );
  const remoteKey = { ...value.jwk, x5u: "https://attacker.example/key.pem" };
  await assert.rejects(
    verifyAccessIdToken({
      ...value.options,
      fetcher: async () => Response.json({ keys: [remoteKey] }),
    }),
    /OIDC token rejected/,
  );
});

test("requires the JWKS endpoint to return an application/json representation", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyAccessIdToken({
      ...value.options,
      fetcher: async () => new Response(JSON.stringify({ keys: [value.jwk] }), {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    }),
    /OIDC token rejected/,
  );
});


test("rejects a token when the JWKS endpoint is unavailable or malformed", async () => {
  const value = await fixture();
  await assert.rejects(
    verifyAccessIdToken({ ...value.options, fetcher: async () => new Response("unavailable", { status: 503 }) }),
    /OIDC token rejected/,
  );
  await assert.rejects(
    verifyAccessIdToken({ ...value.options, fetcher: async () => Response.json({ keys: [] }) }),
    /OIDC token rejected/,
  );
});

test("rejects a signature that does not match the issuer's JWKS key", async () => {
  const value = await fixture();
  const other = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const wrongJwk = await webcrypto.subtle.exportKey("jwk", other.publicKey);
  wrongJwk.kid = "access-test-key";
  wrongJwk.alg = "RS256";
  wrongJwk.use = "sig";
  await assert.rejects(
    verifyAccessIdToken({ ...value.options, fetcher: async () => Response.json({ keys: [wrongJwk] }) }),
    /OIDC token rejected/,
  );
});

test("rejects a JWKS RSA key whose declared algorithm is HMAC", async () => {
  const value = await fixture();
  const mismatchedJwk = { ...value.jwk, alg: "HS256" };
  await assert.rejects(
    verifyAccessIdToken({
      ...value.options,
      fetcher: async () => Response.json({ keys: [mismatchedJwk] }),
    }),
    /OIDC token rejected/,
  );
});

test("rejects multiple audiences when the authorized-party claim is absent", async () => {
  const value = await fixture({ claims: { aud: [AUDIENCE, "another-resource"] } });
  await assert.rejects(verifyAccessIdToken(value.options), /OIDC token rejected/);
});

test("accepts multiple audiences only when azp identifies this client", async () => {
  const value = await fixture({ claims: { aud: [AUDIENCE, "another-resource"], azp: AUDIENCE } });
  const identity = await verifyAccessIdToken(value.options);
  assert.equal(identity.subject, "access-subject-001");
});

test("cancels an oversized JWKS response stream before buffering it completely", async () => {
  const value = await fixture();
  let cancelled = false;
  let reads = 0;
  const oversizedResponse = {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader() {
        return {
          async read() {
            reads += 1;
            return { done: false, value: new Uint8Array(40_000) };
          },
          async cancel() { cancelled = true; },
        };
      },
    },
  };
  await assert.rejects(
    verifyAccessIdToken({ ...value.options, fetcher: async () => oversizedResponse }),
    /OIDC token rejected/,
  );
  assert.equal(cancelled, true);
  assert.equal(reads, 2);
});

test("JWKS retrieval refuses redirects so keys cannot be sourced from another origin", async () => {
  const value = await fixture();
  let redirectMode;
  const identity = await verifyAccessIdToken({
    ...value.options,
    fetcher: async (_url, options) => {
      redirectMode = options.redirect;
      return value.fetcher(_url, options);
    },
  });
  assert.equal(identity.subject, "access-subject-001");
  assert.equal(redirectMode, "error");
});
