import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as d4 from "../src/replay-registry-d4-qualification.js";

const fixture = JSON.parse(fs.readFileSync(
  new URL("./fixtures/replay-registry-d4-issuer-grant-v1.json", import.meta.url), "utf8"
));
const decode = value => Buffer.from(value, "base64url");
const hex = value => Buffer.from(value).toString("hex");
const input = overrides => ({
  qualification_id: fixture.qualification_id,
  raw_keyset: fixture.raw_keyset,
  bootstrap_root: { ...fixture.bootstrap_root },
  previous_keyset_state: null,
  declared_domains: fixture.declared_domains.map(value => ({ ...value })),
  grant_envelope: {
    grant_core: { ...fixture.grant_envelope.grant_core,
      allowed_kinds: [...fixture.grant_envelope.grant_core.allowed_kinds] },
    signature: fixture.grant_envelope.signature
  },
  artifact: { ...fixture.artifact },
  artifact_bytes: decode(fixture.artifact_bytes_base64url),
  signature_envelope: { ...fixture.signature_envelope },
  trusted_now_ms: fixture.trusted_now_ms,
  ...overrides
});
const webCryptoVerifier = async (publicKey, signature, message) => {
  const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
};

test("exports policy-keyset-bound issuer grant and composed artifact verifier", () => {
  assert.equal(typeof d4.buildReplayRegistryD4IssuerGrantSignatureMessageV1, "function");
  assert.equal(typeof d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1, "function");
});

test("issuer grant signature preimage matches the shared JCS_NFC fixture", async () => {
  const message = await d4.buildReplayRegistryD4IssuerGrantSignatureMessageV1(
    fixture.grant_envelope.grant_core
  );
  assert.equal(hex(message), fixture.expected_grant_signature_message_hex);
});

test("verifies the bootstrap keyset, POLICY grant, and D4 artifact as one chain", async () => {
  let calls = 0;
  const result = await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(
    input(), async (...args) => { calls++; return webCryptoVerifier(...args); }
  );
  assert.deepEqual(result, {
    status: "ARTIFACT_VERIFIED",
    reason: "CONTENT_SIGNATURE_AND_POLICY_KEYSET_GRANT_VALID",
    artifact_id: fixture.artifact.artifact_id,
    issuer_domain_id: fixture.artifact.issuer_domain_id,
    key_id: fixture.signature_envelope.key_id,
    keyset_state: {
      authority_id: fixture.bootstrap_root.authority_id,
      bootstrap_root_key_id: fixture.bootstrap_root.key_id,
      bootstrap_root_digest: "3f8b3666e79ae6e2c0c5428336ab51f729ec0a28a7998a1633fa48ce8b620577",
      keyset_epoch: 1,
      checkpoint_hash: fixture.expected_keyset_checkpoint_hash,
      issued_at_ms: 1000
    }
  });
  assert.equal(calls, 2);
});

test("rejects grant role/domain mismatch and stale keyset binding", async () => {
  const roleMismatch = input();
  roleMismatch.grant_envelope.grant_core.authority_role = "WITNESS";
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(roleMismatch, webCryptoVerifier), {
    status: "QUARANTINED", reason: "ISSUER_GRANT_ROLE_MISMATCH"
  });
  const stale = input();
  stale.grant_envelope.grant_core.keyset_epoch = 2;
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(stale, webCryptoVerifier), {
    status: "QUARANTINED", reason: "ISSUER_GRANT_KEYSET_BINDING_MISMATCH"
  });
});

test("rejects expired grants and artifacts outside the grant validity interval", async () => {
  const expired = input({ trusted_now_ms: 1900 });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(expired, webCryptoVerifier), {
    status: "QUARANTINED", reason: "ISSUER_GRANT_OUTSIDE_TRUSTED_VALIDITY"
  });
  const artifactOutlivesGrant = input();
  artifactOutlivesGrant.artifact.expires_at_ms = 1950;
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(artifactOutlivesGrant, webCryptoVerifier), {
    status: "QUARANTINED", reason: "ARTIFACT_EXCEEDS_ISSUER_GRANT_VALIDITY"
  });
});

test("distinguishes invalid POLICY grant and invalid artifact signatures", async () => {
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(input(), () => false), {
    status: "QUARANTINED", reason: "INVALID_ISSUER_GRANT_SIGNATURE"
  });
  let calls = 0;
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(input(), () => ++calls === 1), {
    status: "QUARANTINED", reason: "INVALID_ARTIFACT_SIGNATURE"
  });
});

test("fails UNKNOWN for an unverifiable keyset or unavailable verifier", async () => {
  const broken = input();
  const envelope = JSON.parse(broken.raw_keyset);
  envelope.signature = "A".repeat(86);
  broken.raw_keyset = JSON.stringify(envelope);
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(broken, webCryptoVerifier), {
    status: "UNKNOWN", reason: "KEYSET_CHECKPOINT_UNVERIFIED"
  });
  assert.deepEqual(await d4.verifyReplayRegistryD4ArtifactWithIssuerGrantV1(input()), {
    status: "UNKNOWN", reason: "SIGNATURE_VERIFIER_UNAVAILABLE"
  });
});
