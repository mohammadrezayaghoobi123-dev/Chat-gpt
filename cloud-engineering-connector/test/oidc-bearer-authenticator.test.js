import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createOidcBearerAuthenticator } from "../identity/oidc-bearer-authenticator.js";

const ISSUER = "https://identity.example.test";
const AUDIENCE = "cloud-engineering-connector";
const JWKS_URL = "https://identity.example.test/.well-known/jwks.json";
const NOW = 1_800_000_000_000;

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function fixture() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.kid = "key-2026-01";
  jwk.alg = "RS256";
  jwk.use = "sig";
  async function token(overrides = {}, headerOverrides = {}) {
    const header = { alg: "RS256", typ: "JWT", kid: jwk.kid, ...headerOverrides };
    const payload = {
      iss: ISSUER, aud: AUDIENCE, sub: "subject-opaque-42",
      iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 300,
      email: "person@example.test", email_verified: true, ...overrides,
    };
    const signingInput = encode(header) + "." + encode(payload);
    const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signingInput));
    return signingInput + "." + Buffer.from(signature).toString("base64url");
  }
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    return Response.json({ keys: [jwk] });
  };
  const authenticator = createOidcBearerAuthenticator({
    issuer: ISSUER, audience: AUDIENCE, jwksUrl: JWKS_URL,
    fetchImpl, cryptoImpl: webcrypto, clock: () => NOW,
  });
  return { token, authenticator, fetchCalls, jwk };
}

test("accepts a signed RS256 bearer and returns issuer/subject identity from verified claims", async () => {
  const { token, authenticator, fetchCalls } = await fixture();
  const identity = await authenticator.authenticate("Bearer " + await token());
  assert.deepEqual(identity, {
    authenticated: true, issuer: ISSUER, subject: "subject-opaque-42",
    email: "person@example.test", emailVerified: true,
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, JWKS_URL);
  assert.equal(fetchCalls[0].init.method, "GET");
});

test("rejects a token whose signature has been modified", async () => {
  const { token, authenticator } = await fixture();
  const parts = (await token()).split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  await assert.rejects(authenticator.authenticate("Bearer " + parts.join(".")), /AUTHENTICATION_FAILED/);
});

test("rejects wrong issuer, audience, expired, not-yet-valid, and missing-subject claims", async t => {
  for (const [label, overrides] of [
    ["issuer", { iss: "https://attacker.example.test" }],
    ["audience", { aud: "different-resource" }],
    ["expiry", { exp: Math.floor(NOW / 1000) }],
    ["not-before", { nbf: Math.floor(NOW / 1000) + 60 }],
    ["subject", { sub: "" }],
  ]) {
    await t.test(label, async () => {
      const { token, authenticator } = await fixture();
      await assert.rejects(authenticator.authenticate("Bearer " + await token(overrides)), /AUTHENTICATION_FAILED/);
    });
  }
});

test("requires azp to identify this client when a token has multiple audiences", async t => {
  for (const [label, claims] of [
    ["missing azp", { aud: [AUDIENCE, "another-resource"] }],
    ["wrong azp", { aud: [AUDIENCE, "another-resource"], azp: "another-resource" }],
  ]) {
    await t.test(label, async () => {
      const { token, authenticator } = await fixture();
      await assert.rejects(authenticator.authenticate("Bearer " + await token(claims)), /AUTHENTICATION_FAILED/);
    });
  }
});

test("rejects private key material in a JWKS signing key", async () => {
  const { token, jwk } = await fixture();
  const authenticator = createOidcBearerAuthenticator({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUrl: JWKS_URL,
    fetchImpl: async () => Response.json({ keys: [{ ...jwk, d: "private-key-material" }] }),
    cryptoImpl: webcrypto,
    clock: () => NOW,
  });
  await assert.rejects(authenticator.authenticate("Bearer " + await token()), /AUTHENTICATION_FAILED/);
});

test("rejects unsupported algorithms and token-supplied key URLs", async t => {
  for (const [label, header] of [
    ["algorithm", { alg: "none" }],
    ["remote key URL", { jku: "https://attacker.example/jwks.json" }],
    ["critical extensions", { crit: ["b64"] }],
  ]) {
    await t.test(label, async () => {
      const { token, authenticator } = await fixture();
      await assert.rejects(authenticator.authenticate("Bearer " + await token({}, header)), /AUTHENTICATION_FAILED/);
    });
  }
});

test("rejects malformed credentials without making a JWKS request", async () => {
  const { authenticator, fetchCalls } = await fixture();
  for (const credential of ["", "Basic abc", "Bearer", "Bearer a.b", "Bearer " + "x".repeat(9000)]) {
    await assert.rejects(authenticator.authenticate(credential), /AUTHENTICATION_FAILED/);
  }
  assert.equal(fetchCalls.length, 0);
});

test("cancels an oversized JWKS response before buffering it in full", async () => {
  const { token } = await fixture();
  let cancelled = false;
  const authenticator = createOidcBearerAuthenticator({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUrl: JWKS_URL,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(65_537));
      },
      cancel() { cancelled = true; },
    })),
    cryptoImpl: webcrypto,
    clock: () => NOW,
  });
  await assert.rejects(authenticator.authenticate("Bearer " + await token()), /AUTHENTICATION_FAILED/);
  assert.equal(cancelled, true);
});

test("requires pinned HTTPS issuer, audience, and JWKS URL configuration", () => {
  assert.throws(() => createOidcBearerAuthenticator({ issuer: "http://identity.example.test", audience: AUDIENCE, jwksUrl: JWKS_URL }), /OIDC_CONFIGURATION_INVALID/);
  assert.throws(() => createOidcBearerAuthenticator({ issuer: ISSUER, audience: "", jwksUrl: JWKS_URL }), /OIDC_CONFIGURATION_INVALID/);
  assert.throws(() => createOidcBearerAuthenticator({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: "http://identity.example.test/jwks" }), /OIDC_CONFIGURATION_INVALID/);
});
