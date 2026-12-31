import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as d4 from "../src/replay-registry-d4-qualification.js";

const fixture = JSON.parse(fs.readFileSync(
  new URL("./fixtures/replay-registry-d4-artifact-signature-v1.json", import.meta.url),
  "utf8"
));
const decode = value => Buffer.from(value, "base64url");
const hex = value => Buffer.from(value).toString("hex");
const input = overrides => ({
  qualification_id: fixture.qualification_id,
  artifact: { ...fixture.artifact },
  declared_domain_ids: [...fixture.declared_domain_ids],
  artifact_bytes: decode(fixture.artifact_bytes_base64url),
  signature_envelope: { ...fixture.signature_envelope },
  trusted_issuer: { ...fixture.trusted_issuer, allowed_kinds: [...fixture.trusted_issuer.allowed_kinds] },
  trusted_now_ms: fixture.trusted_now_ms,
  ...overrides
});

test("exports D4 artifact signature preimage and verification entry points", () => {
  assert.equal(typeof d4.buildReplayRegistryD4ArtifactSignatureMessageV1, "function");
  assert.equal(typeof d4.verifyReplayRegistryD4ArtifactV1, "function");
});

test("D4 artifact signature preimage matches the shared JCS_NFC golden fixture", async () => {
  const message = await d4.buildReplayRegistryD4ArtifactSignatureMessageV1(
    fixture.qualification_id, fixture.artifact, fixture.signature_envelope.key_id
  );
  assert.equal(hex(message), fixture.expected_message_hex);
});

test("verifies content hash, declared issuer, key policy, validity and signature callback", async () => {
  let observed;
  const result = await d4.verifyReplayRegistryD4ArtifactV1(input(), (publicKey, signature, message) => {
    observed = { publicKey, signature, message };
    return true;
  });
  assert.deepEqual(result, {
    status: "ARTIFACT_VERIFIED",
    reason: "CONTENT_SIGNATURE_AND_ISSUER_POLICY_VALID",
    artifact_id: fixture.artifact.artifact_id,
    issuer_domain_id: fixture.artifact.issuer_domain_id,
    key_id: fixture.signature_envelope.key_id
  });
  assert.equal(observed.publicKey.length, 32);
  assert.equal(observed.signature.length, 64);
  assert.equal(hex(observed.message), fixture.expected_message_hex);
});

test("verifies a real Ed25519 signature using WebCrypto", async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const value = input();
  value.trusted_issuer.public_key = Buffer.from(publicKey).toString("base64url");
  const message = await d4.buildReplayRegistryD4ArtifactSignatureMessageV1(
    value.qualification_id, value.artifact, value.signature_envelope.key_id
  );
  value.signature_envelope.signature = Buffer.from(
    await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message)
  ).toString("base64url");
  const result = await d4.verifyReplayRegistryD4ArtifactV1(
    value,
    async (rawPublicKey, signature, signedMessage) => {
      const imported = await crypto.subtle.importKey(
        "raw", rawPublicKey, { name: "Ed25519" }, false, ["verify"]
      );
      return crypto.subtle.verify({ name: "Ed25519" }, imported, signature, signedMessage);
    }
  );
  assert.equal(result.status, "ARTIFACT_VERIFIED");
});

test("verifies the shared golden Ed25519 artifact signature", async () => {
  const value = input();
  const result = await d4.verifyReplayRegistryD4ArtifactV1(
    value,
    async (rawPublicKey, signature, message) => {
      const imported = await crypto.subtle.importKey(
        "raw", rawPublicKey, { name: "Ed25519" }, false, ["verify"]
      );
      return crypto.subtle.verify({ name: "Ed25519" }, imported, signature, message);
    }
  );
  assert.equal(result.status, "ARTIFACT_VERIFIED");
});

test("rejects artifact content whose digest differs from the signed descriptor", async () => {
  const value = input();
  value.artifact_bytes = new TextEncoder().encode("tampered");
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(value, () => true), {
    status: "QUARANTINED", reason: "ARTIFACT_CONTENT_HASH_MISMATCH"
  });
});

test("rejects an issuer not declared by the manifest", async () => {
  const value = input();
  value.declared_domain_ids = ["domain-anchor"];
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(value, () => true), {
    status: "QUARANTINED", reason: "ARTIFACT_ISSUER_DOMAIN_UNDECLARED"
  });
});

test("rejects issuer key records that do not authorize the evidence kind", async () => {
  const value = input();
  value.trusted_issuer.allowed_kinds = ["backup_restore"];
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(value, () => true), {
    status: "QUARANTINED", reason: "ISSUER_NOT_AUTHORIZED_FOR_EVIDENCE_KIND"
  });
});

test("rejects revoked issuer keys even when the artifact was signed before revocation", async () => {
  const value = input();
  value.trusted_issuer.revoked_at_ms = 1400;
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(value, () => true), {
    status: "QUARANTINED", reason: "SIGNING_KEY_REVOKED"
  });
});

test("rejects a revoked-at timestamp outside the interoperable safe integer range", async () => {
  const value = input();
  value.trusted_issuer.revoked_at_ms = Number.MAX_SAFE_INTEGER + 1;
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(value, () => true), {
    status: "UNKNOWN", reason: "INVALID_TRUST_RECORD"
  });
});

test("rejects expired evidence and invalid signatures", async () => {
  const expired = input({ trusted_now_ms: 2000 });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(expired, () => true), {
    status: "QUARANTINED", reason: "ARTIFACT_OUTSIDE_TRUSTED_VALIDITY"
  });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(input(), () => false), {
    status: "QUARANTINED", reason: "INVALID_ARTIFACT_SIGNATURE"
  });
});

test("fails UNKNOWN when the signature provider is missing, throws or returns a non-boolean", async () => {
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(input()), {
    status: "UNKNOWN", reason: "SIGNATURE_VERIFIER_UNAVAILABLE"
  });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(input(), () => { throw new Error("provider down"); }), {
    status: "UNKNOWN", reason: "SIGNATURE_VERIFIER_UNAVAILABLE"
  });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactV1(input(), () => 1), {
    status: "UNKNOWN", reason: "INVALID_SIGNATURE_VERIFIER_RESULT"
  });
});
