import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAuthenticatedRegistryVerifier } from "../security-gate-registry-snapshot.js";

const witnessFixture = JSON.parse(readFileSync(
  new URL("./fixtures/mbreg1-witness-transaction-v2.json", import.meta.url),
  "utf8",
));

const vector = JSON.parse(readFileSync(
  new URL("../test-vectors/mbreg1-v1-authenticated-registry-test-vector.json", import.meta.url),
  "utf8",
));
const decode = value => Uint8Array.from(Buffer.from(value, "base64url"));
const encode = value => Buffer.from(value).toString("base64url");
const mbtg1Vector = JSON.parse(readFileSync(
  new URL("../test-vectors/mbtg1-v1-valid-ed25519.json", import.meta.url),
  "utf8",
));
const nowMs = (vector.expected_payload.generated_at + 30) * 1000;
const rootPublicKeyRaw = decode(vector.root_public_key);

function createMemoryRevisionStore() {
  let current = null;
  return {
    async acceptRevision(candidate) {
      if (current === null) {
        current = candidate;
        return { outcome: "ACCEPTED" };
      }
      if (candidate.revision < current.revision) return { outcome: "ROLLBACK_REJECTED" };
      if (candidate.revision === current.revision) {
        return { outcome: candidate.payloadDigest === current.payloadDigest
          ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED" };
      }
      current = candidate;
      return { outcome: "ACCEPTED" };
    },
  };
}

function makeVerifier(overrides = {}) {
  return createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
    revisionStore: createMemoryRevisionStore(),
    registryId: "registry-a",
    trustDomain: "security-gate",
    requireIndependentWitness: false,
    maxSnapshotAgeSeconds: 300,
    maxClockSkewSeconds: 60,
    ...overrides,
  });
}

test("authenticates the shared MBREG1 v1 vector and parses its scoped key", async () => {
  const verifier = makeVerifier();
  const snapshot = await verifier.verifySnapshot(vector.envelope, { nowMs });
  assert.equal(snapshot.revision, "1");
  assert.equal(snapshot.generatedAt, vector.expected_payload.generated_at);
  assert.equal(snapshot.integrityVerified, true);
  assert.equal(snapshot.records.length, 1);
  const expectedRecord = vector.expected_payload.records[0];
  assert.deepEqual(snapshot.records[0], {
    kid: expectedRecord.kid,
    issuer: expectedRecord.issuer,
    purpose: expectedRecord.purpose,
    audience: expectedRecord.audience,
    algorithm: expectedRecord.algorithm,
    publicKey: expectedRecord.public_key,
    notBefore: expectedRecord.not_before,
    notAfter: expectedRecord.not_after,
    status: expectedRecord.status,
    recordVersion: expectedRecord.record_version,
  });
  const selected = verifier.resolveKey(snapshot, {
    kid: expectedRecord.kid,
    issuer: expectedRecord.issuer,
    purpose: expectedRecord.purpose,
    audience: expectedRecord.audience,
  }, Math.floor(nowMs / 1000));
  assert.equal(selected.algorithm, expectedRecord.algorithm);
  assert.equal(selected.registryRevision, "1");
  assert.deepEqual(selected.publicKeyRaw, decode(expectedRecord.public_key));
});

test("verifies MBTG1 using only the key selected from the authenticated registry", async () => {
  const verifier = makeVerifier();
  const snapshot = await verifier.verifySnapshot(vector.envelope, { nowMs });
  const result = await verifier.verifyMbtg1Signature(
    mbtg1Vector.envelope,
    snapshot,
    {
      issuer: mbtg1Vector.expected_claims.iss,
      purpose: mbtg1Vector.expected_claims.purpose,
      audience: mbtg1Vector.expected_claims.aud,
    },
    Math.floor(nowMs / 1000),
  );
  assert.deepEqual(result, {
    keyId: mbtg1Vector.key_id,
    registryRevision: "1",
    signatureVerified: true,
  });
});

test("rejects a modified MBREG1 root signature", async () => {
  const parts = vector.envelope.split(".");
  const signature = decode(parts[3]);
  signature[0] ^= 1;
  parts[3] = encode(signature);
  await assert.rejects(makeVerifier().verifySnapshot(parts.join("."), { nowMs }), /signature verification failed/i);
});

test("rejects a root key that is not the locally pinned trust anchor", async () => {
  const wrongRoot = new Uint8Array(32).fill(7);
  const verifier = makeVerifier({ rootPublicKeyRaw: wrongRoot });
  await assert.rejects(verifier.verifySnapshot(vector.envelope, { nowMs }), /signature verification failed/i);
});

test("rejects duplicate JSON members before signature verification", async () => {
  const duplicate = '{"generated_at":1797200000,"records":[],"records":[],"revision":1,"schema_version":1}';
  const parts = vector.envelope.split(".");
  parts[2] = encode(new TextEncoder().encode(duplicate));
  await assert.rejects(makeVerifier().verifySnapshot(parts.join("."), { nowMs }), /canonical JSON|duplicate/i);
});

test("rejects dotted kid values because dot is the envelope delimiter", async () => {
  const parts = vector.envelope.split(".");
  const originalPayload = new TextDecoder().decode(decode(parts[2]));
  const canonical = originalPayload.replace('"test-ed25519-v1"', '"test.key"');
  parts[2] = encode(new TextEncoder().encode(canonical));
  await assert.rejects(makeVerifier().verifySnapshot(parts.join("."), { nowMs }), /kid syntax/i);
});

test("rejects a revision segment that differs from the signed payload", async () => {
  const parts = vector.envelope.split(".");
  parts[1] = "2";
  await assert.rejects(makeVerifier().verifySnapshot(parts.join("."), { nowMs }), /does not match/i);
});

test("rejects stale and excessively future-dated snapshots", async () => {
  const staleVerifier = makeVerifier({ maxSnapshotAgeSeconds: 10, maxClockSkewSeconds: 5 });
  await assert.rejects(staleVerifier.verifySnapshot(vector.envelope, { nowMs }), /stale/i);
  const futureVerifier = makeVerifier({ maxSnapshotAgeSeconds: 300, maxClockSkewSeconds: 5 });
  await assert.rejects(
    futureVerifier.verifySnapshot(vector.envelope, { nowMs: (vector.expected_payload.generated_at - 10) * 1000 }),
    /future-dated/i,
  );
});

test("does not accept a snapshot authenticated by a different verifier instance", async () => {
  const verifierA = makeVerifier();
  const snapshot = await verifierA.verifySnapshot(vector.envelope, { nowMs });
  const verifierB = makeVerifier({ rootPublicKeyRaw: new Uint8Array(32).fill(7) });
  assert.throws(() => verifierB.resolveKey(snapshot, {
    kid: vector.expected_payload.records[0].kid,
    issuer: vector.expected_payload.records[0].issuer,
    purpose: vector.expected_payload.records[0].purpose,
    audience: vector.expected_payload.records[0].audience,
  }, Math.floor(nowMs / 1000)), /not authenticated/i);
});

test("accepts an exact idempotent replay through the injected store", async () => {
  const verifier = makeVerifier();
  const first = await verifier.verifySnapshot(vector.envelope, { nowMs });
  const second = await verifier.verifySnapshot(vector.envelope, { nowMs });
  assert.equal(first.revision, second.revision);
  assert.equal(second.integrityVerified, true);
});

test("requires a monotonic revision store", () => {
  assert.throws(() => createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
  }), /monotonic revision store is required/i);
});

test("fails closed when the injected store rejects a fresh signed snapshot", async () => {
  const verifier = makeVerifier({
    revisionStore: { acceptRevision: async () => ({ outcome: "ROLLBACK_REJECTED" }) },
  });
  await assert.rejects(
    verifier.verifySnapshot(vector.envelope, { nowMs }),
    /monotonic revision rejected: ROLLBACK_REJECTED/i,
  );
});

test("fails closed when the injected store is unavailable", async () => {
  const verifier = makeVerifier({
    revisionStore: { acceptRevision: async () => { throw new Error("storage offline"); } },
  });
  await assert.rejects(verifier.verifySnapshot(vector.envelope, { nowMs }), /storage offline/i);
});

test("fails closed on lost commit acknowledgement and recovers by idempotent retry", async () => {
  let committed = null;
  let loseFirstAcknowledgement = true;
  const revisionStore = {
    async acceptRevision(candidate) {
      if (committed === null) {
        committed = candidate;
        if (loseFirstAcknowledgement) {
          loseFirstAcknowledgement = false;
          throw new Error("commit acknowledgement lost");
        }
        return { outcome: "ACCEPTED" };
      }
      if (candidate.revision === committed.revision &&
          candidate.payloadDigest === committed.payloadDigest) {
        return { outcome: "IDEMPOTENT" };
      }
      return { outcome: "ROLLBACK_REJECTED" };
    },
  };
  const verifier = makeVerifier({ revisionStore });
  await assert.rejects(
    verifier.verifySnapshot(vector.envelope, { nowMs }),
    /commit acknowledgement lost/i,
  );
  const recovered = await verifier.verifySnapshot(vector.envelope, { nowMs });
  assert.equal(recovered.revision, "1");
  assert.equal(recovered.integrityVerified, true);
});

test("passes the exact authenticated revision and SHA-256 payload digest to the store", async () => {
  let received;
  const verifier = makeVerifier({
    revisionStore: {
      async acceptRevision(candidate) {
        received = candidate;
        return { outcome: "ACCEPTED" };
      },
    },
  });
  await verifier.verifySnapshot(vector.envelope, { nowMs });
  const payload = decode(vector.envelope.split(".")[2]);
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256", payload)).toString("hex");
  assert.deepEqual(received, { registryId: "registry-a", trustDomain: "security-gate", revision: 1, payloadDigest: digest });
});

test("rejects a caller-constructed snapshot that did not pass this verifier", () => {
  assert.throws(() => makeVerifier().resolveKey({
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

test("rejects an incorrect purpose scope", async () => {
  const verifier = makeVerifier();
  const snapshot = await verifier.verifySnapshot(vector.envelope, { nowMs });
  assert.throws(() => verifier.resolveKey(snapshot, {
    kid: vector.expected_payload.records[0].kid,
    issuer: vector.expected_payload.records[0].issuer,
    purpose: "other-purpose",
    audience: vector.expected_payload.records[0].audience,
  }, Math.floor(nowMs / 1000)), /unknown or ambiguously scoped/i);
});

test("rejects a modified MBTG1 signature after registry key resolution", async () => {
  const verifier = makeVerifier();
  const snapshot = await verifier.verifySnapshot(vector.envelope, { nowMs });
  const parts = mbtg1Vector.envelope.split(".");
  const signature = decode(parts[3]);
  signature[0] ^= 1;
  parts[3] = encode(signature);
  await assert.rejects(
    verifier.verifyMbtg1Signature(parts.join("."), snapshot, {
      issuer: mbtg1Vector.expected_claims.iss,
      purpose: mbtg1Vector.expected_claims.purpose,
      audience: mbtg1Vector.expected_claims.aud,
    }, Math.floor(nowMs / 1000)),
    /signature verification failed/i,
  );
});


function makeWitnessTransaction() {
  const calls = [];
  const witness = {
    async compareAndAdvance(candidate) {
      calls.push(["witness", candidate.requestId, candidate.rootKeyId, candidate.policyId]);
      return { outcome: "ADVANCED", checkpoint: { sequence: candidate.revision, digest: "c".repeat(64) } };
    },
  };
  const journal = {
    async begin(candidate) { calls.push(["begin", candidate.requestId]); return { state: "NEW", requestId: candidate.requestId }; },
    async markPrimaryCommitted(candidate) { calls.push(["primary-committed", candidate.requestId]); },
    async markWitnessPending(candidate) { calls.push(["witness-pending", candidate.requestId]); },
    async markBothCommitted(candidate, checkpoint) {
      calls.push(["both-committed", candidate.requestId]);
      return { state: "BOTH_COMMITTED", requestId: candidate.requestId, checkpoint };
    },
  };
  return {
    calls,
    config: {
      rootKeyId: "root-test",
      policyId: "policy-test",
      createCandidate: async input => ({
        protocol: "MBREG1",
        registryId: input.registryId,
        trustDomain: input.trustDomain,
        revision: input.revision,
        payloadDigest: input.payloadDigest,
        predecessorCheckpointDigest: null,
        predecessorWitnessSequence: 0,
        rootKeyId: input.rootKeyId,
        policyId: input.policyId,
      }),
      witness,
      journal,
      verifyCheckpoint: async (checkpoint, candidate) =>
        checkpoint.sequence === candidate.revision && checkpoint.digest === "c".repeat(64),
    },
  };
}

test("fails closed by default when independent witness is not configured", () => {
  assert.throws(() => createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw,
    revisionStore: createMemoryRevisionStore(),
    registryId: "registry-a",
    trustDomain: "security-gate",
  }), /independent witness transaction is required/i);
});

test("requires independent witness configuration when verifier policy demands it", () => {
  assert.throws(() => makeVerifier({ requireIndependentWitness: true }), /independent witness transaction is required/i);
});

test("integrates authenticated snapshot verification with primary-witness journal transaction", async () => {
  const transaction = makeWitnessTransaction();
  const verifier = makeVerifier({ witnessTransaction: transaction.config, requireIndependentWitness: true });
  transaction.config.rootKeyId = "mutated-after-construction";
  transaction.config.policyId = "mutated-after-construction";
  const snapshot = await verifier.verifySnapshot(vector.envelope, { nowMs });
  assert.equal(snapshot.integrityVerified, true);
  assert.deepEqual(transaction.calls.map(call => call[0]), [
    "begin", "primary-committed", "witness", "both-committed",
  ]);
  const payload = decode(vector.envelope.split(".")[2]);
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256", payload)).toString("hex");
  const candidateSeed = {
    protocol: "MBREG1",
    registryId: "registry-a",
    trustDomain: "security-gate",
    revision: 1,
    payloadDigest: digest,
    predecessorCheckpointDigest: null,
    predecessorWitnessSequence: 0,
    rootKeyId: "root-test",
    policyId: "policy-test",
  };
  const canonicalSeed = JSON.stringify(Object.fromEntries(
    Object.keys(candidateSeed).sort().map(key => [key, candidateSeed[key]])
  ));
  const requestDigest = Buffer.from(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(canonicalSeed)
  )).toString("hex");
  assert.equal(transaction.calls[0][1], `mbreg1-${requestDigest}`);
  const witnessCall = transaction.calls.find(call => call[0] === "witness");
  assert.equal(witnessCall[2], "root-test");
  assert.equal(witnessCall[3], "policy-test");
});

test("rejects witness candidate digest mismatch before primary or witness mutation", async () => {
  const transaction = makeWitnessTransaction();
  transaction.config.createCandidate = async input => ({
    protocol: "MBREG1",
    registryId: input.registryId,
    trustDomain: input.trustDomain,
    revision: input.revision,
    payloadDigest: "f".repeat(64),
    predecessorCheckpointDigest: null,
    predecessorWitnessSequence: 0,
    rootKeyId: input.rootKeyId,
    policyId: input.policyId,
  });
  const verifier = makeVerifier({ witnessTransaction: transaction.config, requireIndependentWitness: true });
  await assert.rejects(verifier.verifySnapshot(vector.envelope, { nowMs }), /candidate does not match authenticated snapshot/i);
  assert.deepEqual(transaction.calls, []);
});

test("fails closed when witness cannot finalize authenticated registry snapshot", async () => {
  const transaction = makeWitnessTransaction();
  transaction.config.witness = { compareAndAdvance: async () => { throw new Error("witness unavailable"); } };
  const verifier = makeVerifier({ witnessTransaction: transaction.config, requireIndependentWitness: true });
  await assert.rejects(verifier.verifySnapshot(vector.envelope, { nowMs }), /witness unavailable/i);
  assert.ok(transaction.calls.some(call => call[0] === "witness-pending"));
  assert.ok(!transaction.calls.some(call => call[0] === "both-committed"));
});


test("rejects policy mismatch before any primary, witness, or journal mutation", async () => {
  const scenario = witnessFixture.scenarios.find(item =>
    item.id === "policy-mismatch-rejected-before-store-mutation");
  assert.ok(scenario, "shared policy-mismatch scenario must exist");
  const policyOperation = scenario.operations.find(item =>
    item.verifier?.operation === "validate-trusted-policy");
  assert.ok(policyOperation, "shared policy-mismatch operation must exist");
  assert.notEqual(policyOperation.candidate.policyId, policyOperation.trustedPolicyId);
  assert.deepEqual(scenario.expected.expectedPrimaryState, scenario.initial.primary);
  assert.deepEqual(scenario.expected.expectedWitnessState, scenario.initial.witness);
  const transaction = makeWitnessTransaction();
  transaction.config.createCandidate = async input => ({
    protocol: "MBREG1",
    registryId: input.registryId,
    trustDomain: input.trustDomain,
    revision: input.revision,
    payloadDigest: input.payloadDigest,
    predecessorCheckpointDigest: null,
    predecessorWitnessSequence: 0,
    rootKeyId: input.rootKeyId,
    policyId: policyOperation.candidate.policyId,
  });
  const primaryCalls = [];
  const verifier = makeVerifier({
    revisionStore: {
      async acceptRevision(candidate) {
        primaryCalls.push(candidate);
        return { outcome: "ACCEPTED" };
      },
    },
    witnessTransaction: transaction.config,
    requireIndependentWitness: true,
  });
  await assert.rejects(
    verifier.verifySnapshot(vector.envelope, { nowMs }),
    /candidate does not match authenticated snapshot/i,
  );
  assert.deepEqual(primaryCalls, []);
  assert.deepEqual(transaction.calls, []);
});
