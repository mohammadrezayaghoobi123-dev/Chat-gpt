import test from "node:test";
import assert from "node:assert/strict";

const verifierModule = await import("../security-gate-webhook-hmac.js").catch(() => null);
const verifyFunction = verifierModule?.verifyGitHubWebhookSignature;
const encoder = new TextEncoder();

async function verify(input) {
  assert.equal(
    typeof verifyFunction,
    "function",
    "production module must export verifyGitHubWebhookSignature",
  );
  return verifyFunction(input);
}

async function signatureFor(rawBody, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBody));
  return "sha256=" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

test("accepts a valid HMAC-SHA256 signature for the exact raw body bytes", async () => {
  const rawBody = encoder.encode('{"action":"opened","number":42}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(rawBody, secret);

  assert.equal(await verify({ rawBody, signatureHeader, secret }), true);
});

test("rejects a body whose bytes were modified after signing", async () => {
  const rawBody = encoder.encode('{"action":"opened","number":42}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(rawBody, secret);
  const changedBody = encoder.encode('{"action":"closed","number":42}');

  assert.equal(await verify({
    rawBody: changedBody,
    signatureHeader,
    secret,
  }), false);
});

test("rejects JSON key reordering instead of authenticating parsed JSON equivalence", async () => {
  const original = encoder.encode('{"action":"opened","number":42}');
  const reordered = encoder.encode('{"number":42,"action":"opened"}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(original, secret);

  assert.equal(await verify({
    rawBody: reordered,
    signatureHeader,
    secret,
  }), false);
});

test("rejects whitespace changes and trailing newlines", async () => {
  const original = encoder.encode('{"action":"opened","number":42}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(original, secret);

  for (const changed of [
    encoder.encode('{ "action":"opened","number":42}'),
    encoder.encode('{"action":"opened", "number":42}'),
    encoder.encode('{"action":"opened","number":42}\n'),
  ]) {
    assert.equal(await verify({
      rawBody: changed,
      signatureHeader,
      secret,
    }), false);
  }
});

test("rejects a signature produced with a different secret", async () => {
  const rawBody = encoder.encode('{"action":"opened"}');
  const signatureHeader = await signatureFor(rawBody, "correct-secret");

  assert.equal(await verify({
    rawBody,
    signatureHeader,
    secret: "incorrect-secret",
  }), false);
});

test("rejects missing and non-canonical signature headers", async () => {
  const rawBody = encoder.encode('{"action":"opened"}');
  const secret = "test-webhook-secret";
  const valid = await signatureFor(rawBody, secret);
  const digest = valid.slice("sha256=".length);

  for (const signatureHeader of [
    undefined,
    null,
    "",
    "SHA256=" + digest,
    "sha256=" + digest.toUpperCase(),
    "sha256=" + "g".repeat(64),
    "sha256=" + digest.slice(1),
    "sha256=" + digest + "00",
    "sha1=" + digest,
    " sha256=" + digest,
    "sha256=" + digest + " ",
  ]) {
    assert.equal(await verify({
      rawBody,
      signatureHeader,
      secret,
    }), false);
  }
});

test("rejects an empty secret", async () => {
  const rawBody = encoder.encode('{"action":"opened"}');
  const signatureHeader = await signatureFor(rawBody, "non-empty-secret");

  assert.equal(await verify({
    rawBody,
    signatureHeader,
    secret: "",
  }), false);
});

test("verifies multi-byte UTF-8 payloads using the original encoded bytes", async () => {
  const rawBody = encoder.encode('{"message":"سلام 🌍","action":"opened"}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(rawBody, secret);

  assert.equal(await verify({ rawBody, signatureHeader, secret }), true);
  assert.equal(await verify({
    rawBody: encoder.encode('{"message":"سلام","action":"opened"}'),
    signatureHeader,
    secret,
  }), false);
});

test("verifies only the selected bytes of a non-zero-offset Uint8Array view", async () => {
  const rawBody = encoder.encode('{"action":"opened"}');
  const backing = new Uint8Array(rawBody.length + 8);
  backing.fill(0x58);
  backing.set(rawBody, 4);
  const view = backing.subarray(4, 4 + rawBody.length);
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(rawBody, secret);

  assert.equal(view.byteOffset > 0, true);
  assert.equal(await verify({
    rawBody: view,
    signatureHeader,
    secret,
  }), true);
});

test("snapshots the supplied body bytes before awaiting Web Crypto", async () => {
  const rawBody = encoder.encode('{"action":"opened","number":42}');
  const secret = "test-webhook-secret";
  const signatureHeader = await signatureFor(rawBody, secret);
  const verification = verify({ rawBody, signatureHeader, secret });

  rawBody.fill(0);
  assert.equal(await verification, true);
});

test("returns false for absent, null, array, and primitive argument containers", async () => {
  for (const input of [undefined, null, [], "invalid"]) {
    assert.equal(await verify(input), false);
  }
});

test("fails closed when reading verifier arguments throws", async () => {
  const hostileInput = new Proxy({}, {
    get() {
      throw new Error("sensitive accessor failure");
    },
  });

  assert.equal(await verify(hostileInput), false);
});

test("returns only booleans and rejects unsupported input types without disclosure", async () => {
  const secret = "never-return-this-secret";
  const rawBody = encoder.encode("private-body-content");
  const signatureHeader = await signatureFor(rawBody, secret);
  const result = await verify({ rawBody, signatureHeader, secret });

  assert.equal(typeof result, "boolean");
  assert.equal(result, true);
  assert.equal(await verify({
    rawBody: "private-body-content",
    signatureHeader,
    secret,
  }), false);
  assert.equal(await verify({
    rawBody,
    signatureHeader,
    secret: null,
  }), false);
});
