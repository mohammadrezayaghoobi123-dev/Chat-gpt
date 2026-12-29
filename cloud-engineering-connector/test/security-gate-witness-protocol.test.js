import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { compareJcsPropertyNames } from "../security-gate-jcs-key-order.js";
import { PinnedHttpsWitnessProofProvider } from "../security-gate-witness-runtime.js";
import {
  fetchWitnessProof,
  verifyWitnessProof,
  verifyMerkleConsistency,
  verifyMerkleInclusion,
  WITNESS_CHECKPOINT_DOMAIN,
} from "../security-gate-witness-protocol.js";

const encode = value => Buffer.from(value).toString("base64url");
const canonical = value => {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
};
const sha = value => createHash("sha256").update(value).digest();
const vector = JSON.parse(readFileSync(new URL("../test-vectors/mbreg1-witness-protocol-v1.json", import.meta.url), "utf8"));

function responseFor(url, raw, responseUrl = url) {
  const bytes = new TextEncoder().encode(raw);
  return {
    ok: true, url: responseUrl,
    headers: { get(name) {
      if (name === "content-type") return "application/json";
      if (name === "content-length") return String(bytes.byteLength);
      return null;
    } },
    body: { getReader() {
      let sent = false;
      return {
        async read() {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: bytes };
        },
        async cancel() {},
      };
    } },
  };
}


class FakeAnchor {
  constructor(record) { this.record = record; this.writes = 0; this.conflict = false; }
  async readAnchor() { return this.record; }
  async compareAndSwap(_scope, token, replacement) {
    this.writes += 1;
    if (this.conflict || this.record.token !== token) return false;
    this.record = replacement;
    return true;
  }
}

function context() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  const now = new Date("2026-12-15T12:00:00.000Z");
  const eventPayload = { events: [{
    sequence: 1, revision: 1, eventType: "ROOT_KEY_ROTATED",
    payload: {
      protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
      revision: 1, payloadDigest: "d".repeat(64), requestId: "1".repeat(64),
      predecessorCheckpointDigest: "a".repeat(64), predecessorWitnessSequence: 0,
      rootKeyId: "root-old", nextRootKeyId: "root-new", activationRevision: 3,
      rotationProofDigest: "e".repeat(64), adminAuthorizationDigest: "f".repeat(64),
      policyId: "admin-policy-v1",
    },
  }] };
  const payloadBytes = Buffer.from(canonical(eventPayload));
  const payloadDigest = sha(payloadBytes).toString("hex");
  const leafHash = sha(Buffer.concat([Buffer.from([0]), payloadBytes]));
  const checkpoint = {
    protocol: "MBREG1", protocolVersion: 1, registryId: "registry-a",
    trustDomain: "security-gate", witnessId: "witness-prod-a", logId: "mbreg1-log-a",
    treeSize: 1, treeRootHash: leafHash.toString("hex"), sequence: 1, revision: 1,
    issuedAt: "2026-12-15T11:59:30Z", previousCheckpointDigest: "a".repeat(64),
    payloadDigest, signingKeyId: "witness-signing-1",
  };
  const signature = sign(null, Buffer.concat([
    Buffer.from(WITNESS_CHECKPOINT_DOMAIN),
    Buffer.from(canonical(checkpoint)),
  ]), pair.privateKey);
  const envelope = {
    checkpoint: { ...checkpoint, signature: encode(signature) },
    inclusionProof: { leafIndex: 0, auditPath: [] },
    consistencyProof: { fromTreeSize: 0, proof: [] },
    eventPayload,
    serviceIdentity: {
      witnessId: "witness-prod-a", logId: "mbreg1-log-a",
      registryId: "registry-a", trustDomain: "security-gate",
    },
    correlationId: "corr-1",
  };
  const anchorRecord = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    witnessId: "witness-prod-a", logId: "mbreg1-log-a", treeSize: 0,
    treeRootHash: sha(Buffer.alloc(0)).toString("hex"), sequence: 0, revision: 0,
    checkpointDigest: "a".repeat(64), issuedAt: "2026-12-15T11:58:00Z", token: "anchor-v1",
  };
  const trustPolicy = {
    protocol: "MBREG1", protocolVersion: 1, registryId: "registry-a",
    trustDomain: "security-gate", witnessId: "witness-prod-a", logId: "mbreg1-log-a",
    endpointUrl: "https://witness.example.test/v1/proof",
    signingKeys: {
      "witness-signing-1": {
        keyId: "witness-signing-1", publicKey, status: "ACTIVE",
        notBefore: 0, notAfter: 2_000_000_000,
      },
    },
    maxCheckpointAgeSeconds: 120, maxFutureSkewSeconds: 10,
  };
  return { now, envelope, anchorRecord, trustPolicy, privateKey: pair.privateKey };
}


function resignPayload(c, envelope, payload, checkpointUpdates = {}) {
  const payloadBytes = Buffer.from(canonical(payload));
  const { signature: _oldSignature, ...unsigned } = envelope.checkpoint;
  const updated = {
    ...unsigned, ...checkpointUpdates,
    payloadDigest: sha(payloadBytes).toString("hex"),
    treeRootHash: sha(Buffer.concat([Buffer.from([0]), payloadBytes])).toString("hex"),
  };
  envelope.checkpoint = {
    ...updated,
    signature: encode(sign(null, Buffer.concat([
      Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(updated)),
    ]), c.privateKey)),
  };
  envelope.eventPayload = payload;
}

function resignCheckpoint(envelope, privateKey) {
  const { signature: _oldSignature, ...unsigned } = envelope.checkpoint;
  envelope.checkpoint = {
    ...unsigned,
    signature: encode(sign(null, Buffer.concat([
      Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(unsigned)),
    ]), privateKey)),
  };
}

async function verify(contextValue, envelope, anchor) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async url => responseFor(url, canonical(envelope));
  try {
    const fetched = await fetchWitnessProof(contextValue.trustPolicy.endpointUrl, contextValue.trustPolicy);
    return await verifyWitnessProof(fetched.envelope, contextValue.trustPolicy, anchor, {
      transportObservedEndpoint: fetched.transportObservedEndpoint, now: contextValue.now,
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
}


test("shared signed MBREG1 conformance vector verifies identically in JavaScript", async () => {
  const key = vector.trustPolicy.signingKey;
  const trustPolicy = {
    ...vector.trustPolicy,
    signingKeys: {
      [key.keyId]: {
        keyId: key.keyId, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
        status: key.status, notBefore: key.notBefore, notAfter: key.notAfter,
      },
    },
  };
  delete trustPolicy.signingKey;
  const anchor = new FakeAnchor({ ...vector.anchor });
  const previousFetch = globalThis.fetch;
  let verified;
  globalThis.fetch = async url => responseFor(url, canonical(vector.envelope));
  try {
    const fetched = await fetchWitnessProof(trustPolicy.endpointUrl, trustPolicy);
    verified = await verifyWitnessProof(fetched.envelope, trustPolicy, anchor, {
      transportObservedEndpoint: fetched.transportObservedEndpoint,
      now: new Date("2026-12-15T12:00:00.000Z"),
    });
  } finally { globalThis.fetch = previousFetch; }
  assert.equal(verified.sequence, vector.expected.sequence);
  assert.equal(verified.revision, vector.expected.revision);
  assert.equal(verified.checkpointDigest, vector.expected.checkpointDigest);
  assert.equal(verified.payloadDigest, vector.expected.payloadDigest);
  assert.equal(verified.treeRootHash, vector.expected.treeRootHash);
});

test("shared Merkle vectors cover non-power-of-two inclusion and consistency", async () => {
  const cases = vector.merkleVectors;
  for (const name of ["appendOneLeaf", "consistencyThreeToFour"]) {
    const item = cases[name];
    assert.equal(await verifyMerkleConsistency(
      item.oldSize, item.newSize, Buffer.from(item.oldRoot, "hex"),
      Buffer.from(item.newRoot, "hex"), item.proof.map(value => Buffer.from(value, "hex")),
    ), item.expected, name);
  }
  const invalid = cases.appendOneLeafWrongProof;
  assert.equal(await verifyMerkleConsistency(
    invalid.oldSize, invalid.newSize, Buffer.from(invalid.oldRoot, "hex"),
    Buffer.from(invalid.newRoot, "hex"), invalid.proof.map(value => Buffer.from(value, "hex")),
  ), invalid.expected);
  for (const name of ["includeSecondLeaf", "includeThirdLeafOfThree", "includeSecondLeafOfFour"]) {
    const item = cases[name];
    assert.equal(await verifyMerkleInclusion(
      Buffer.from(item.leafHash, "hex"), item.leafIndex, item.treeSize,
      item.auditPath.map(value => Buffer.from(value, "hex")),
      Buffer.from(item.expectedRoot, "hex"),
    ), item.expected, name);
  }
});

test("accepts authenticated signed checkpoint and atomically advances external anchor", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  const verified = await verify(c, c.envelope, anchor);
  assert.equal(verified.sequence, 1);
  assert.equal(verified.witnessId, "witness-prod-a");
  assert.equal(anchor.writes, 1);
  assert.equal(anchor.record.treeSize, 1);
  assert.deepEqual(Buffer.from(verified.eventPayloadBytes), Buffer.from(canonical(c.envelope.eventPayload)));
});


test("rejects a gapped event history before external anchor mutation", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  const broken = structuredClone(c.envelope.eventPayload);
  broken.events[0].sequence = 2;
  const payloadBytes = Buffer.from(canonical(broken));
  const { signature: _oldSignature, ...unsigned } = c.envelope.checkpoint;
  unsigned.payloadDigest = sha(payloadBytes).toString("hex");
  unsigned.treeRootHash = sha(Buffer.concat([Buffer.from([0]), payloadBytes])).toString("hex");
  c.envelope.checkpoint = {
    ...unsigned,
    signature: encode(sign(null, Buffer.concat([
      Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(unsigned)),
    ]), c.privateKey)),
  };
  c.envelope.eventPayload = broken;
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "EVENT_HISTORY_INVALID",
  );
  assert.equal(anchor.writes, 0);
});



test("rejects Witness event-history scope and transition mutations before anchor writes", async () => {
  const mutations = [
    ["scope", p => { p.events[0].payload.registryId = "other-registry"; }],
    ["activation revision", p => { p.events[0].payload.activationRevision = 1; }],
    ["same root ids", p => { p.events[0].payload.nextRootKeyId = "root-old"; }],
    ["bad predecessor digest", p => { p.events[0].payload.predecessorCheckpointDigest = "not-a-digest"; }],
    ["bad proof digest", p => { p.events[0].payload.rotationProofDigest = "not-a-digest"; }],
    ["unknown payload field", p => { p.events[0].payload.unexpected = "field"; }],
    ["unknown event type", p => { p.events[0].eventType = "UNSUPPORTED_EVENT"; }],
    ["last revision mismatch", (p, e) => { e.checkpoint.revision = 2; }],
  ];
  for (const [name, mutate] of mutations) {
    const c = context(), anchor = new FakeAnchor(c.anchorRecord);
    const payload = structuredClone(c.envelope.eventPayload);
    mutate(payload, c.envelope);
    resignPayload(c, c.envelope, payload, { revision: c.envelope.checkpoint.revision });
    await assert.rejects(
      verify(c, c.envelope, anchor),
      error => error.code === "EVENT_HISTORY_INVALID",
      name,
    );
    assert.equal(anchor.writes, 0, name);
  }
});

test("rejects non-monotonic event revisions", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  const generic = (sequence, revision) => ({
    sequence, revision, eventType: "REGISTRY_EVENT",
    payload: {
      protocol: c.trustPolicy.protocol, registryId: c.trustPolicy.registryId,
      trustDomain: c.trustPolicy.trustDomain, revision, payloadDigest: "0".repeat(64),
    },
  });
  const payload = { events: [generic(1, 2), generic(2, 1)] };
  resignPayload(c, c.envelope, payload, { sequence: 2, revision: 2 });
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "EVENT_HISTORY_INVALID",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects Witness tree and sequence rollback", async () => {
  const c = context();
  const anchor = new FakeAnchor({
    ...c.anchorRecord, treeSize: 2, treeRootHash: "c".repeat(64),
    sequence: 2, revision: 2, token: "anchor-advanced",
  });
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "WITNESS_ROLLBACK",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects same-size signed checkpoint equivocation as a fork", async () => {
  const c = context();
  const originalDigest = sha(Buffer.concat([
    Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(c.envelope.checkpoint)),
  ])).toString("hex");
  const anchor = new FakeAnchor({
    ...c.anchorRecord, treeSize: 1,
    treeRootHash: c.envelope.checkpoint.treeRootHash,
    sequence: 1, revision: 1, checkpointDigest: originalDigest, token: "anchor-current",
  });
  c.envelope.checkpoint.issuedAt = "2026-12-15T11:59:31Z";
  resignCheckpoint(c.envelope, c.privateKey);
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "WITNESS_FORK",
  );
  assert.equal(anchor.writes, 0);
});


test("pinned HTTPS adapter rejects redirects and non-canonical response JSON", async () => {
  const c = context();
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = async url => responseFor(url, canonical(c.envelope), "https://attacker.example.test/v1/proof");
    await assert.rejects(
      fetchWitnessProof(c.trustPolicy.endpointUrl, c.trustPolicy),
      error => error.code === "WITNESS_TRANSPORT_UNAVAILABLE",
    );
    globalThis.fetch = async url => responseFor(url, canonical(c.envelope) + " ");
    await assert.rejects(
      fetchWitnessProof(c.trustPolicy.endpointUrl, c.trustPolicy),
      error => error.code === "WITNESS_TRANSPORT_INVALID",
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("rejects invalid checkpoint signature before touching external anchor", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.envelope.checkpoint.signature = encode(Buffer.alloc(64));
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "CHECKPOINT_SIGNATURE_INVALID",
  );
  assert.equal(anchor.writes, 0);
});


test("rejects a forged lookalike Witness endpoint identity", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  const forged = {
    witnessId: c.trustPolicy.witnessId, logId: c.trustPolicy.logId,
    registryId: c.trustPolicy.registryId, trustDomain: c.trustPolicy.trustDomain,
    endpointOrigin: new URL(c.trustPolicy.endpointUrl).origin,
  };
  await assert.rejects(
    verifyWitnessProof(c.envelope, c.trustPolicy, anchor, {
      transportObservedEndpoint: forged, now: c.now,
    }),
    error => error.code === "WITNESS_IDENTITY_MISMATCH",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects provider identity substitution", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.envelope.serviceIdentity.witnessId = "attacker";
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "WITNESS_IDENTITY_MISMATCH",
  );
  assert.equal(anchor.writes, 0);
});


test("rejects inclusion proof that does not authenticate the latest checkpoint leaf", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.envelope.checkpoint.treeSize = 2;
  resignCheckpoint(c.envelope, c.privateKey);
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "INCLUSION_PROOF_INVALID",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects invalid Merkle inclusion proof without anchor write", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.envelope.inclusionProof.auditPath = ["00".repeat(32)];
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "INCLUSION_PROOF_INVALID",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects stale signed checkpoint without anchor write", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  const { signature: _signature, ...unsigned } = c.envelope.checkpoint;
  unsigned.issuedAt = "2026-12-15T11:00:00Z";
  c.envelope.checkpoint = {
    ...unsigned,
    signature: encode(sign(null, Buffer.concat([
      Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(unsigned)),
    ]), c.privateKey)),
  };
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "CHECKPOINT_STALE",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects malformed or impossible signed Witness checkpoint timestamps before anchor access", async () => {
  for (const issuedAt of [
    "2026-02-30T11:59:30Z",
    "2026-13-15T11:59:30Z",
    "2026-12-15T24:00:00Z",
    "2026-12-15T11:59:60Z",
    "20261215T115930Z",
    "2026-12-15 11:59:30Z",
    "2026-12-15T11:59:30+00:00",
  ]) {
    const c = context(), anchor = new FakeAnchor(c.anchorRecord);
    c.envelope.checkpoint.issuedAt = issuedAt;
    resignCheckpoint(c.envelope, c.privateKey);
    await assert.rejects(
      verify(c, c.envelope, anchor),
      error => error.code === "TIMESTAMP_INVALID",
      issuedAt,
    );
    assert.equal(anchor.writes, 0, issuedAt);
  }
});

test("accepts a valid fractional-second signed Witness checkpoint timestamp", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.envelope.checkpoint.issuedAt = "2026-12-15T11:59:30.123456789Z";
  resignCheckpoint(c.envelope, c.privateKey);
  const verified = await verify(c, c.envelope, anchor);
  assert.equal(verified.sequence, 1);
  assert.equal(anchor.writes, 1);
});

test("fails closed on external anchor CAS conflict", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  anchor.conflict = true;
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "ANCHOR_CAS_CONFLICT",
  );
  assert.equal(anchor.writes, 1);
});

test("exact checkpoint replay is read-only", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  await verify(c, c.envelope, anchor);
  const writes = anchor.writes;
  const replay = await verify(c, c.envelope, anchor);
  assert.equal(replay.sequence, 1);
  assert.equal(anchor.writes, writes);
});


test("pinned runtime provider fetches only the scoped proof and returns the transport capability", async () => {
  const c = context();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => {
    calls += 1;
    return responseFor(url, canonical(c.envelope));
  };
  try {
    const provider = new PinnedHttpsWitnessProofProvider(c.trustPolicy);
    const response = await provider.readCurrentProof({
      protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    });
    assert.deepEqual(Object.keys(response).sort(), ["envelope", "transportObservedEndpoint"]);
    assert.equal(calls, 1);
    const head = await verifyWitnessProof(response.envelope, c.trustPolicy, new FakeAnchor(c.anchorRecord), {
      transportObservedEndpoint: response.transportObservedEndpoint, now: c.now,
    });
    assert.equal(head.sequence, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("pinned runtime provider rejects a scope mismatch before network access", async () => {
  const c = context();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => { calls += 1; return responseFor(url, canonical(c.envelope)); };
  try {
    const provider = new PinnedHttpsWitnessProofProvider(c.trustPolicy);
    await assert.rejects(
      provider.readCurrentProof({ protocol: "MBREG1", registryId: "other", trustDomain: "security-gate" }),
      /scope/i,
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});


test("pinned runtime provider snapshots the endpoint and signing policy at construction", async () => {
  const c = context();
  const pinnedEndpoint = c.trustPolicy.endpointUrl;
  const provider = new PinnedHttpsWitnessProofProvider(c.trustPolicy);
  c.trustPolicy.endpointUrl = "https://attacker.example.test/redirect";
  c.trustPolicy.signingKeys["attacker-key"] = {
    keyId: "attacker-key", publicKey: new Uint8Array(32), status: "ACTIVE",
    notBefore: 0, notAfter: 2_000_000_000,
  };
  const previousFetch = globalThis.fetch;
  const observed = [];
  globalThis.fetch = async url => {
    observed.push(url);
    return responseFor(url, canonical(c.envelope));
  };
  try {
    const response = await provider.readCurrentProof({
      protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    });
    assert.deepEqual(observed, [pinnedEndpoint]);
    assert.equal(response.envelope.checkpoint.witnessId, "witness-prod-a");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("pinned runtime provider rejects malformed trust-policy fields and endpoints", () => {
  const base = context().trustPolicy;
  assert.throws(() => new PinnedHttpsWitnessProofProvider({ ...base, witnessId: "" }), /witnessId/i);
  assert.throws(() => new PinnedHttpsWitnessProofProvider({ ...base, protocol: "MBREG2" }), /MBREG1/i);
  for (const endpointUrl of [
    "http://witness.example.test/proof",
    "https://user:pass@witness.example.test/proof",
    "https://witness.example.test/proof#fragment",
  ]) {
    assert.throws(
      () => new PinnedHttpsWitnessProofProvider({ ...base, endpointUrl }),
      /HTTPS URL/i,
    );
  }
});


test("JCS property comparator preserves UTF-16 code-unit ordering", () => {
  const keys = ["\uE000", "\u{10000}", "a", "aa", "A", "\uD7FF"];
  assert.deepEqual([...keys].sort(compareJcsPropertyNames), [...keys].sort());
  assert.ok(compareJcsPropertyNames("\u{10000}", "\uE000") < 0);
  assert.equal(compareJcsPropertyNames("same", "same"), 0);
  assert.ok(compareJcsPropertyNames("a", "aa") < 0);
});


test("matches Python millisecond truncation at future and stale freshness boundaries", async () => {
  const cases = [
    {
      now: "2026-12-15T12:00:00.999001Z",
      issuedAt: "2026-12-15T12:00:00.999999999Z",
    },
    {
      now: "2026-12-15T12:00:02.000999Z",
      issuedAt: "2026-12-15T12:00:01.000000Z",
    },
  ];
  for (const item of cases) {
    const c = context(), anchor = new FakeAnchor(c.anchorRecord);
    c.now = new Date(item.now);
    c.trustPolicy.maxCheckpointAgeSeconds = 1;
    c.trustPolicy.maxFutureSkewSeconds = 0;
    c.envelope.checkpoint.issuedAt = item.issuedAt;
    resignCheckpoint(c.envelope, c.privateKey);
    const verified = await verify(c, c.envelope, anchor);
    assert.equal(verified.sequence, 1);
    assert.equal(anchor.writes, 1);
  }
});


test("rejects a checkpoint one millisecond beyond the maximum age without anchor write", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.now = new Date("2026-12-15T12:00:02.001Z");
  c.trustPolicy.maxCheckpointAgeSeconds = 1;
  c.trustPolicy.maxFutureSkewSeconds = 0;
  c.envelope.checkpoint.issuedAt = "2026-12-15T12:00:01.000Z";
  resignCheckpoint(c.envelope, c.privateKey);
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "CHECKPOINT_STALE",
  );
  assert.equal(anchor.writes, 0);
});

test("rejects a zero maximum checkpoint age policy before anchor access", async () => {
  const c = context(), anchor = new FakeAnchor(c.anchorRecord);
  c.trustPolicy.maxCheckpointAgeSeconds = 0;
  await assert.rejects(
    verify(c, c.envelope, anchor),
    error => error.code === "TRUST_POLICY_INVALID",
  );
  assert.equal(anchor.writes, 0);
});
