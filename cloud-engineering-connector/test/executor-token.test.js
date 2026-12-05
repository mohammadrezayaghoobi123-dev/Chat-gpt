import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateExecutorCredential } from "../scripts/generate-executor-token.mjs";

test("executor token generator emits a 256-bit base64url token and matching SHA-256 digest", () => {
  const credential = generateExecutorCredential(() => Buffer.alloc(32, 0x5a));
  assert.equal(Buffer.from(credential.token, "base64url").byteLength, 32);
  assert.match(credential.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    credential.tokenSha256,
    createHash("sha256").update(credential.token, "utf8").digest("hex"),
  );
});

test("executor token generator rejects a weak or malformed random source", () => {
  assert.throws(() => generateExecutorCredential(() => Buffer.alloc(16)), /32 random bytes/);
});
