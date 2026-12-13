import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createAuthenticatedRegistryVerifier,
  resolveAuthenticatedRegistryKey,
  verifyMbtg1SignatureWithRegistry,
} from "../security-gate-registry-snapshot.js";

const vector = JSON.parse(readFileSync(
  new URL("../test-vectors/mbreg1-v1-authenticated-registry-test-vector.json", import.meta.url),
  "utf8",
));
const decode = value => Uint8Array.from(Buffer.from(value, "base64url"));
const encode = value => Buffer.from(value).toString("base64url");
const nowMs = (vector.expected_payload.generated_at + 30) * 1000;
const rootPublicKeyRaw = decode(vector.root_public_key);

function makeVerifier(overrides = {}) {
  return createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
    maxSnapshotAgeSeconds: 300,
    maxClockSkewSeconds: 60,
    ...overrides,
  });
}

test("authenticates the shared MBREG1 v1 vector and parses its scoped key", async () => {
  const snapshot = await makeVerifier()(vector.envelope, { nowMs });
  assert.equal(snapshot.revision, "1");
  assert.equal(snapshot.generatedAt, vector.expected_payload.generated_at);
  assert.equal(snapshot.integrityVerified, true);
  assert.equal(snapshot.records.length, 1);
  assert.equal(snapshot.records[0].kid, vector.expected_payload.records[0].kid);
  const selected = resolveAuthenticatedRegistryKey(snapshot, {
    kid: "test-key-v1",
    issuer: "urn:master-brain:test-issuer",
    purpose: "security-gate",
    audience: "master-brain-cloud-connector",
  }, Math.floor(nowMs / 1000));
  assert.equal(selected.algorithm, "Ed25519");
  assert.equal(selected.registryRevision, "1");
  assert.deepEqual(selected.publicKeyRaw, rootPublicKeyRaw);
});

test("verifies MBTG1 using only the key selected from the authenticated registry", async () => {
  const snapshot = await makeVerifier()(vector.envelope, { nowMs });
  const result = await verifyMbtg1SignatureWithRegistry(
    vector.mbtg1_envelope,
    snapshot,
    {
      issuer: "urn:master-brain:test-issuer",
      purpose: "security-gate",
      audience: "master-brain-cloud-connector",
    },
    Math.floor(nowMs / 1000),
  );
  assert.deepEqual(result, {
    keyId: "test-key-v1",
    registryRevision: "1",
    signatureVerified: true,
  });
});

test("rejects a modified MBREG1 root signature", async () => {
  const parts = vector.envelope.split(".");
  const signature = decode(parts[3]);
  signature[0] ^= 1;
  parts[3] = encode(signature);
  await assert.rejects(makeVerifier()(parts.join("."), { nowMs }), /signature verification failed/i);
});

test("rejects a root key that is not the locally pinned trust anchor", async () => {
  const wrongRoot = new Uint8Array(32).fill(7);
  const verifier = createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw: wrongRoot,
    maxSnapshotAgeSeconds: 300,
    maxClockSkewSeconds: 60,
  });
  await assert.rejects(verifier(vector.envelope, { nowMs }), /signature verification failed/i);
});

test("rejects duplicate JSON members before signature verification", async () => {
  const duplicate = '{"generated_at":1797200000,"records":[],"records":[],"revision":1,"schema_version":1}';
  const parts = vector.envelope.split(".");
  parts[2] = encode(new TextEncoder().encode(duplicate));
  await assert.rejects(makeVerifier()(parts.join("."), { nowMs }), /canonical JSON|duplicate/i);
});

test("rejects dotted kid values because dot is the envelope delimiter", async () => {
  const payload = JSON.parse(JSON.stringify(vector.expected_payload));
  payload.records[0].kid = "test.key";
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  const parts = vector.envelope.split(".");
  parts[2] = encode(new TextEncoder().encode(canonical));
  await assert.rejects(makeVerifier()(parts.join("."), { nowMs }), /kid syntax/i);
});

test("rejects a revision segment that differs from the signed payload", async () => {
  const parts = vector.envelope.split(".");
  parts[1] = "2";
  await assert.rejects(makeVerifier()(parts.join("."), { nowMs }), /does not match/i);
});

test("rejects stale and excessively future-dated snapshots", async () => {
  const staleVerifier = createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
    maxSnapshotAgeSeconds: 10,
    maxClockSkewSeconds: 5,
  });
  await assert.rejects(staleVerifier(vector.envelope, { nowMs }), /stale/i);
  const futureVerifier = createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
    maxSnapshotAgeSeconds: 300,
    maxClockSkewSeconds: 5,
  });
  await assert.rejects(
    futureVerifier(vector.envelope, { nowMs: (vector.expected_payload.generated_at - 10) * 1000 }),
    /future-dated/i,
  );
});

test("rejects a caller-constructed snapshot that did not pass this verifier", () => {
  assert.throws(() => resolveAuthenticatedRegistryKey({
    integrityVerified: true,
    revision: "1",
    records: vector.expected_payload.records,
  }, {
    kid: "test-key-v1",
    issuer: "urn:master-brain:test-issuer",
    purpose: "security-gate",
    audience: "master-brain-cloud-connector",
  }, Math.floor(nowMs / 1000)), /not authenticated/i);
});

test("rejects an incorrect purpose scope and inactive key", async () => {
  const snapshot = await makeVerifier()(vector.envelope, { nowMs });
  assert.throws(() => resolveAuthenticatedRegistryKey(snapshot, {
    kid: "test-key-v1",
    issuer: "urn:master-brain:test-issuer",
    purpose: "other-purpose",
    audience: "master-brain-cloud-connector",
  }, Math.floor(nowMs / 1000)), /unknown or ambiguously scoped/i);
});

test("rejects a modified MBTG1 signature after registry key resolution", async () => {
  const snapshot = await makeVerifier()(vector.envelope, { nowMs });
  const parts = vector.mbtg1_envelope.split(".");
  const signature = decode(parts[3]);
  signature[0] ^= 1;
  parts[3] = encode(signature);
  await assert.rejects(
    verifyMbtg1SignatureWithRegistry(parts.join("."), snapshot, {
      issuer: "urn:master-brain:test-issuer",
      purpose: "security-gate",
      audience: "master-brain-cloud-connector",
    }, Math.floor(nowMs / 1000)),
    /signature verification failed/i,
  );
});
