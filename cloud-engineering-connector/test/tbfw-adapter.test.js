import test from "node:test";
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as signBytes,
} from "node:crypto";
import {
  createTbfwAdapter,
  verifyTrustBundleEnvelope,
} from "../security-gate-tbfw-adapter.js";

const REQUEST_DOMAIN = new TextEncoder().encode("MBREG1-TBFW-REQUEST-V1\0");
const EVENT_DOMAIN = new TextEncoder().encode("MBREG1-TBFW-EVENT-V1\0");
const EVENT_SIGNATURE_DOMAIN = new TextEncoder().encode("MBREG1-TBFW-EVENT-SIGNATURE-V1\0");
const PARTITION = Object.freeze({
  authorityId: "tba-main-v1",
  protocol: "MBREG1",
  registryId: "registry-alpha",
  trustDomain: "production-trust",
  policyId: "policy-v1",
});
const PROOF_DIGEST = "e".repeat(64);

function compareUtf16(left, right) {
  const size = Math.min(left.length, right.length);
  for (let index = 0; index < size; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference) return difference;
  }
  return left.length - right.length;
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("test JCS accepts safe integers only");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort(compareUtf16);
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

function decodeBase64Url(text) {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - text.length % 4) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

function concat(...parts) {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeKeyPair() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  return { privateKey: pair.privateKey, publicKeyRaw: new Uint8Array(der.subarray(der.length - 32)) };
}

function makeBundle(authority, version, { alternate = false, status = "ACTIVE", scope = null } = {}) {
  const publicKey = authority.publicKeyRaw;
  const payload = {
    schemaVersion: 1,
    bundleId: `bundle-${version}${alternate ? "-alternate" : ""}`,
    version,
    authorityId: PARTITION.authorityId,
    scope: scope ?? {
      protocol: PARTITION.protocol,
      registryId: PARTITION.registryId,
      trustDomain: PARTITION.trustDomain,
    },
    issuedAt: 1700000000,
    expiresAt: 2000000000,
    keys: [{
      keyId: "root-key-1",
      algorithm: "Ed25519",
      publicKey: encodeBase64Url(publicKey),
      fingerprint: sha256(publicKey),
      role: "MBREG1_ROOT",
      status,
      notBefore: 1600000000,
      notAfter: 2100000000,
      scopes: [{
        registryId: PARTITION.registryId,
        trustDomain: PARTITION.trustDomain,
      }],
    }],
    policyId: PARTITION.policyId,
  };
  const payloadBytes = new TextEncoder().encode(canonicalJson(payload));
  const signature = signBytes(null, concat(
    new TextEncoder().encode("MBREG1-TRUST-BUNDLE-AUTH-V1"),
    new Uint8Array([0]),
    payloadBytes,
  ), authority.privateKey);
  const envelope = { payload, signature: encodeBase64Url(signature) };
  return canonicalJson(envelope);
}

const TEST_TBFW_KEY_ID = "tbfw-test-key";

function createHarness({ monitorUnavailable = false, supersedeAfterWitness = false, failMarkWitnessedOnce = false } = {}) {
  const authority = makeKeyPair();
  const tbfwKeys = makeKeyPair();
  const genesisEnvelope = makeBundle(authority, 7);
  const genesisPayload = JSON.parse(genesisEnvelope).payload;
  const genesisDigest = sha256(new TextEncoder().encode(canonicalJson(genesisPayload)));
  const head = {
    ...PARTITION,
    version: 7,
    payloadDigest: genesisDigest,
    sequence: 12,
    predecessorEventDigest: "d".repeat(64),
    eventDigest: "c".repeat(64),
  };
  class MemoryStore {
    constructor() {
      this.state = {
        head: structuredClone(head),
        checkpointProofDigest: PROOF_DIGEST,
        frozen: false,
        pending: null,
        requests: {},
      };
      this.mutations = 0;
      this.supersedeAfterWitness = supersedeAfterWitness;
      this.failMarkWitnessedOnce = failMarkWitnessedOnce;
    }
    async load() {
      return structuredClone(this.state);
    }
    async compareAndSwap(input) {
      if (JSON.stringify(this.state.head) !== JSON.stringify(input.expectedHead) ||
          this.state.checkpointProofDigest !== input.expectedCheckpointProofDigest ||
          this.state.frozen || this.state.pending) return false;
      const event = structuredClone(input.event);
      this.state.head = {
        ...event.partition,
        version: event.version,
        payloadDigest: event.payloadDigest,
        sequence: event.sequence,
        predecessorEventDigest: event.predecessorEventDigest,
        eventDigest: event.eventDigest,
      };
      this.state.pending = {
        requestId: input.requestId,
        requestDigest: input.requestDigest,
        expectedHead: structuredClone(input.expectedHead),
        expectedCheckpointProofDigest: input.expectedCheckpointProofDigest,
        event,
        receipt: { status: "PENDING", event },
      };
      this.state.requests[input.requestId] = {
        requestDigest: input.requestDigest,
        receipt: { status: "PENDING", event },
      };
      this.state.frozen = true;
      this.mutations += 1;
      return true;
    }
    async markWitnessed(input) {
      if (this.failMarkWitnessedOnce) {
        this.failMarkWitnessedOnce = false;
        return false;
      }
      if (!this.state.pending ||
          this.state.pending.requestId !== input.requestId ||
          this.state.pending.requestDigest !== input.requestDigest) return false;
      const receipt = {
        status: "WITNESSED",
        event: this.state.pending.event,
        monitorProof: input.proof,
      };
      this.state.requests[input.requestId].receipt = receipt;
      this.state.pending = null;
      this.state.checkpointProofDigest = input.proof.proofDigest;
      this.state.frozen = false;
      if (this.supersedeAfterWitness) {
        this.state.head = {
          ...PARTITION,
          version: this.state.head.version + 1,
          payloadDigest: "9".repeat(64),
          sequence: this.state.head.sequence + 1,
          predecessorEventDigest: this.state.head.eventDigest,
          eventDigest: "f".repeat(64),
        };
        this.state.checkpointProofDigest = "9".repeat(64);
        this.supersedeAfterWitness = false;
      }
      return true;
    }
    async freeze() {
      this.state.frozen = true;
    }
  }
  class MemoryMonitor {
    constructor(store) {
      this.store = store;
      this.unavailable = monitorUnavailable;
      this.head = structuredClone(store.state.head);
      this.proofDigest = store.state.checkpointProofDigest;
      this.lastProof = null;
    }
    async readCheckpoint() {
      return {
        head: structuredClone(this.head),
        proofDigest: this.proofDigest,
        ...(this.lastProof ? { proof: this.lastProof } : {}),
      };
    }
    async publish({ event }) {
      if (this.unavailable) throw new Error("monitor quorum unavailable");
      const proof = {
        sequence: event.sequence,
        eventDigest: event.eventDigest,
        proofDigest: "f".repeat(64),
      };
      this.head = {
        ...event.partition,
        version: event.version,
        payloadDigest: event.payloadDigest,
        sequence: event.sequence,
        predecessorEventDigest: event.predecessorEventDigest,
        eventDigest: event.eventDigest,
      };
      this.proofDigest = proof.proofDigest;
      this.lastProof = proof;
      if (this.store.supersedeAfterWitness) {
        this.head = {
          ...PARTITION,
          version: this.head.version + 1,
          payloadDigest: "9".repeat(64),
          sequence: this.head.sequence + 1,
          predecessorEventDigest: this.head.eventDigest,
          eventDigest: "f".repeat(64),
        };
        this.proofDigest = "9".repeat(64);
      }
      return proof;
    }
    async verify({ event, proof }) {
      return proof.eventDigest === event.eventDigest &&
        proof.sequence === event.sequence &&
        /^[0-9a-f]{64}$/.test(proof.proofDigest);
    }
    async verifyCheckpoint({ head, checkpoint }) {
      return canonicalJson(checkpoint.head) === canonicalJson(head) &&
        checkpoint.proofDigest === this.proofDigest &&
        canonicalJson(head) === canonicalJson(this.head);
    }
  }
  const store = new MemoryStore();
  const monitor = new MemoryMonitor(store);
  const adapter = createTbfwAdapter({
    partition: PARTITION,
    store,
    monitor,
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: authority.publicKeyRaw,
    trustedTbfwPublicKeyRaw: tbfwKeys.publicKeyRaw,
    clock: () => 1800000000,
    tbfwKeyId: TEST_TBFW_KEY_ID,
    signEvent: message => ({
      keyId: TEST_TBFW_KEY_ID,
      algorithm: "Ed25519",
      signature: encodeBase64Url(signBytes(null, message, tbfwKeys.privateKey)),
    }),
  });
  return { adapter, store, monitor, authority, tbfwKeys, head, genesisEnvelope, genesisDigest };
}

function makeRequest(harness, {
  requestId = "request-1",
  version = 8,
  alternate = false,
  envelope = null,
  expectedHead = harness.head,
  expectedProofDigest = PROOF_DIGEST,
} = {}) {
  const candidateEnvelope = envelope ?? makeBundle(harness.authority, version, { alternate });
  const request = {
    partition: structuredClone(PARTITION),
    candidateEnvelope,
    requestId,
    expectedHead: structuredClone(expectedHead),
    expectedCheckpointProofDigest: expectedProofDigest,
  };
  request.requestDigest = sha256(concat(
    REQUEST_DOMAIN,
    new TextEncoder().encode(canonicalJson(request)),
  ));
  return request;
}

test("verifies the raw signed R1 bundle and derives its payload and signature digests", async () => {
  const harness = createHarness();
  const result = await verifyTrustBundleEnvelope(harness.genesisEnvelope, {
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: harness.authority.publicKeyRaw,
    expectedPartition: PARTITION,
    nowEpoch: 1800000000,
  });
  assert.equal(result.version, 7);
  assert.equal(result.payloadDigest, harness.genesisDigest);
  assert.equal(result.authorityKeyId, "tba-key-1");
  assert.match(result.signatureDigest, /^[0-9a-f]{64}$/);
  assert.equal(result.keys[0].validNow, true);
});

test("rejects duplicate JSON members and noncanonical raw envelope bytes", async () => {
  const harness = createHarness();
  const valid = harness.genesisEnvelope;
  await assert.rejects(verifyTrustBundleEnvelope(valid + " ", {
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: harness.authority.publicKeyRaw,
    expectedPartition: PARTITION,
    nowEpoch: 1800000000,
  }), /canonical/i);
  const duplicate = valid.replace('"signature":', '"payload":' +
    canonicalJson(JSON.parse(valid).payload) + ',"signature":');
  await assert.rejects(verifyTrustBundleEnvelope(duplicate, {
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: harness.authority.publicKeyRaw,
    expectedPartition: PARTITION,
    nowEpoch: 1800000000,
  }), /duplicate|canonical/i);
});

test("advances a higher signed bundle and binds the exact event-signature preimage", async () => {
  const harness = createHarness();
  const messages = [];
  const authority = harness.authority;
  const tbfw = makeKeyPair();
  const adapter = createTbfwAdapter({
    partition: PARTITION,
    store: harness.store,
    monitor: harness.monitor,
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: authority.publicKeyRaw,
    trustedTbfwPublicKeyRaw: tbfw.publicKeyRaw,
    clock: () => 1800000000,
    tbfwKeyId: TEST_TBFW_KEY_ID,
    signEvent: message => {
      messages.push(message);
      return {
        keyId: TEST_TBFW_KEY_ID,
        algorithm: "Ed25519",
        signature: encodeBase64Url(signBytes(null, message, tbfw.privateKey)),
      };
    },
  });
  const result = await adapter.advance(makeRequest(harness));
  assert.equal(result.outcome, "ACCEPTED");
  assert.equal(result.currentHead.version, 8);
  assert.equal(result.receipt.event.tbfwKeyId, TEST_TBFW_KEY_ID);
  assert.equal(result.receipt.event.tbfwSignature.keyId, TEST_TBFW_KEY_ID);
  const event = { ...result.receipt.event };
  delete event.tbfwSignature;
  assert.deepEqual(messages[0], concat(
    EVENT_SIGNATURE_DOMAIN,
    new TextEncoder().encode(canonicalJson(event)),
  ));
});

test("rejects a tampered TBA signature before any TBFW mutation", async () => {
  const harness = createHarness();
  const envelope = JSON.parse(makeBundle(harness.authority, 8));
  envelope.payload.bundleId = "tampered";
  const request = makeRequest(harness, { envelope: canonicalJson(envelope) });
  const result = await harness.adapter.advance(request);
  assert.equal(result.outcome, "SIGNATURE_INVALID");
  assert.equal(harness.store.mutations, 0);
});

test("rejects a wrong TBA authority key and wrong exact scope before mutation", async () => {
  const harness = createHarness();
  const wrongAuthority = makeKeyPair();
  const wrongAdapter = createTbfwAdapter({
    partition: PARTITION,
    store: harness.store,
    monitor: harness.monitor,
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: wrongAuthority.publicKeyRaw,
    trustedTbfwPublicKeyRaw: harness.tbfwKeys.publicKeyRaw,
    clock: () => 1800000000,
    signEvent: () => ({ keyId: TEST_TBFW_KEY_ID, algorithm: "Ed25519", signature: encodeBase64Url(new Uint8Array(64)) }),
  });
  assert.equal((await wrongAdapter.advance(makeRequest(harness))).outcome, "SIGNATURE_INVALID");
  const wrongScope = JSON.parse(makeBundle(harness.authority, 8));
  wrongScope.payload.scope.registryId = "registry-other";
  const scopeRequest = makeRequest(harness, { envelope: canonicalJson(wrongScope) });
  assert.equal((await harness.adapter.advance(scopeRequest)).outcome, "SCOPE_POLICY_MISMATCH");
  assert.equal(harness.store.mutations, 0);
});

test("rejects rollback and freezes on equal-version equivocation", async () => {
  const rollbackHarness = createHarness();
  assert.equal((await rollbackHarness.adapter.advance(makeRequest(rollbackHarness, { version: 6 }))).outcome, "VERSION_ROLLBACK");
  const equivocationHarness = createHarness();
  const equivocation = await equivocationHarness.adapter.advance(makeRequest(equivocationHarness, { version: 7, alternate: true }));
  assert.equal(equivocation.outcome, "VERSION_EQUIVOCATION");
  assert.equal(equivocationHarness.store.state.frozen, true);
  assert.equal(equivocationHarness.store.mutations, 0);
});

test("returns IDEMPOTENT for an equal-version equal-digest bundle", async () => {
  const harness = createHarness();
  const result = await harness.adapter.advance(makeRequest(harness, { version: 7 }));
  assert.equal(result.outcome, "IDEMPOTENT");
  assert.equal(harness.store.mutations, 0);
});

test("freezes an unwitnessed local commit and recovers by exact retry", async () => {
  const harness = createHarness({ monitorUnavailable: true });
  const request = makeRequest(harness);
  const first = await harness.adapter.advance(request);
  assert.equal(first.outcome, "COMMITTED_UNWITNESSED");
  assert.equal(harness.store.state.frozen, true);
  harness.monitor.unavailable = false;
  const retry = await harness.adapter.advance(request);
  assert.equal(retry.outcome, "ACCEPTED");
  assert.equal(harness.store.mutations, 1);
});

test("reconciles a monitor commit when the local witnessed marker is lost", async () => {
  const harness = createHarness({ failMarkWitnessedOnce: true });
  const request = makeRequest(harness);
  const first = await harness.adapter.advance(request);
  assert.equal(first.outcome, "UNKNOWN");
  assert.ok(harness.store.state.pending);
  assert.equal(harness.monitor.head.eventDigest, harness.store.state.head.eventDigest);
  const retry = await harness.adapter.advance(request);
  assert.equal(retry.outcome, "ACCEPTED");
  assert.equal(retry.receipt.status, "WITNESSED");
  assert.equal(harness.store.mutations, 1);
});

test("returns the original receipt as COMMITTED_SUPERSEDED after a newer witnessed head", async () => {
  const harness = createHarness({ supersedeAfterWitness: true });
  const result = await harness.adapter.advance(makeRequest(harness));
  assert.equal(result.outcome, "COMMITTED_SUPERSEDED");
  assert.equal(result.receipt.status, "WITNESSED");
  assert.equal(result.currentHead.version, 9);
  assert.notEqual(result.receipt.event.eventDigest, result.currentHead.eventDigest);
});

test("derives eventDigest under the exact TBFW event domain", async () => {
  const harness = createHarness();
  const result = await harness.adapter.advance(makeRequest(harness));
  const event = { ...result.receipt.event };
  delete event.tbfwSignature;
  delete event.eventDigest;
  assert.equal(
    result.receipt.event.eventDigest,
    sha256(concat(EVENT_DOMAIN, new TextEncoder().encode(canonicalJson(event)))),
  );
});

test("rejects a malformed TBFW event signature before the Store CAS", async () => {
  const harness = createHarness();
  const badSigner = createTbfwAdapter({
    partition: PARTITION,
    store: harness.store,
    monitor: harness.monitor,
    trustedAuthorityId: PARTITION.authorityId,
    trustedAuthorityKeyId: "tba-key-1",
    trustedAuthorityPublicKeyRaw: harness.authority.publicKeyRaw,
    trustedTbfwPublicKeyRaw: harness.tbfwKeys.publicKeyRaw,
    clock: () => 1800000000,
    tbfwKeyId: TEST_TBFW_KEY_ID,
    signEvent: () => ({
      keyId: TEST_TBFW_KEY_ID,
      algorithm: "Ed25519",
      signature: encodeBase64Url(new Uint8Array(64)),
    }),
  });
  const result = await badSigner.advance(makeRequest(harness));
  assert.equal(result.outcome, "UNKNOWN");
  assert.equal(harness.store.mutations, 0);
});

test("does not return a prior receipt when local state diverges from the independent checkpoint", async () => {
  const harness = createHarness();
  const request = makeRequest(harness);
  assert.equal((await harness.adapter.advance(request)).outcome, "ACCEPTED");
  harness.store.state.head = structuredClone(harness.head);
  const retry = await harness.adapter.advance(request);
  assert.equal(retry.outcome, "DIVERGENCE");
  assert.equal(harness.store.state.frozen, true);
});

test("rejects a request-ID collision before any additional mutation", async () => {
  const harness = createHarness();
  const first = makeRequest(harness);
  assert.equal((await harness.adapter.advance(first)).outcome, "ACCEPTED");
  const collision = makeRequest(harness, { requestId: first.requestId, version: 9 });
  assert.equal((await harness.adapter.advance(collision)).outcome, "REQUEST_ID_COLLISION");
  assert.equal(harness.store.mutations, 1);
});
