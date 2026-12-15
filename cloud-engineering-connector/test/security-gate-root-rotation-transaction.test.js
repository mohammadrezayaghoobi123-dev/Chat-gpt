import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateTrustBundle } from "../security-gate-trust-bundle.js";
import { validateRotationStatement } from "../security-gate-rotation-statement.js";
import {
  deriveRotationRequestId,
  verifyAdminRotationAuthorization,
  verifyWitnessHead,
} from "../security-gate-admin-rotation-authorization.js";
import {
  buildRootRotationCandidate,
  commitRootRotationWithWitness,
  rootRotationEventDigest,
  reconstructVerifiedActivationSchedule,
  reconstructVerifiedActivationScheduleTestOnly,
  isVerifiedActivationSchedule,
} from "../security-gate-root-rotation-transaction.js";
import {
  fetchWitnessProof,
  WITNESS_CHECKPOINT_DOMAIN,
} from "../security-gate-witness-protocol.js";
import { createDurableObjectWitnessTransactionJournal } from "../security-gate-witness-transaction-journal.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-r3-root-rotation-event-v1-vectors.json", import.meta.url), "utf8"));
const r2Fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-rotation-statement-v1-vectors.json", import.meta.url), "utf8"));
const encode = value => Buffer.from(value).toString("base64url");

async function legacyBooleanSchedule(...args) {
  const previous = process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER;
  process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER = "1";
  try { return await reconstructVerifiedActivationScheduleTestOnly(...args); }
  finally {
    if (previous === undefined) delete process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER;
    else process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER = previous;
  }
}


function witnessResponse(url, raw) {
  const bytes = new TextEncoder().encode(raw);
  return {
    ok: true, url,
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

const canonical = value => {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
function pair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey: keys.privateKey,
    publicRaw: new Uint8Array(keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32)),
  };
}
async function context() {
  const bundleSigner = pair(), oldRoot = pair(), newRoot = pair(), admin = pair();
  const bundle = {
    bundle_id: "mbreg1-test-bundle", version: 1, protocol: "MBREG1",
    registry_id: "registry-a", trust_domain: "security-gate",
    keys: [
      { key_id: "root-old", algorithm: "Ed25519", public_key: encode(oldRoot.publicRaw), status: "ACTIVE" },
      { key_id: "root-new", algorithm: "Ed25519", public_key: encode(newRoot.publicRaw), status: "PREAUTHORIZED" },
    ],
  };
  const bundleMessage = Buffer.concat([Buffer.from("MBREG1-TRUST-BUNDLE-v1\0"), Buffer.from(canonical(bundle))]);
  const validated = await validateTrustBundle({
    bundle, signer_key_id: "bundle-authority-1", signature: encode(sign(null, bundleMessage, bundleSigner.privateKey)),
  }, {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    pinnedSignerKeyId: "bundle-authority-1", pinnedSignerPublicKey: bundleSigner.publicRaw, minimumVersion: 1,
  }, { requirePreauthorizedKeyId: "root-new" });
  const statement = {
    ...r2Fixture.statement, protocol: validated.protocol, registry_id: validated.registryId,
    trust_domain: validated.trustDomain, bundle_id: validated.bundleId,
    bundle_version: validated.version, bundle_digest: validated.digest,
  };
  const statementMessage = Buffer.concat([
    Buffer.from("MBREG1-ROOT-ROTATION-STATEMENT-v1\0"), Buffer.from(canonical(statement)),
  ]);
  const signedStatement = {
    statement,
    signatures: {
      old_root: { key_id: "root-old", signature: encode(sign(null, statementMessage, oldRoot.privateKey)) },
      new_root: { key_id: "root-new", signature: encode(sign(null, statementMessage, newRoot.privateKey)) },
    },
  };
  const policy = {
    policyId: "admin-policy-v1", adminKeyId: "rotation-admin-1",
    publicKeyBytes: admin.publicRaw, protocol: "MBREG1", registryId: "registry-a",
    trustDomain: "security-gate", enabled: true, revoked: false,
  };
  const rawWitness = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    revision: 10, sequence: 10, checkpointDigest: "c".repeat(64),
    rootKeyId: "root-old", payloadDigest: "d".repeat(64), testSignatureValid: true,
  };
  const witnessHead = await verifyWitnessHead(
    rawWitness, validated,
    async bytes => JSON.parse(new TextDecoder().decode(bytes)).testSignatureValid === true,
  );
  const rotation = await validateRotationStatement(signedStatement, validated);
  const intent = {
    version: 1, protocol: "MBREG1", registry_id: "registry-a", trust_domain: "security-gate",
    policy_id: "admin-policy-v1", admin_key_id: "rotation-admin-1",
    old_root_key_id: "root-old", new_root_key_id: "root-new", activation_revision: 12,
    bundle_digest: validated.digest, rotation_statement_digest: rotation.statementDigest,
    expected_previous_checkpoint_digest: witnessHead.checkpointDigest,
  };
  const requestId = await deriveRotationRequestId(intent);
  const authorization = { ...intent, request_id: requestId };
  const authMessage = Buffer.concat([
    Buffer.from("MBREG1-ROOT-ROTATION-ADMIN-AUTH-v1\0"), Buffer.from(canonical(authorization)),
  ]);
  const signedAuthorization = { authorization, signature: encode(sign(null, authMessage, admin.privateKey)) };
  const verifiedAdmin = await verifyAdminRotationAuthorization(
    signedStatement, validated, policy, witnessHead, signedAuthorization
  );
  const candidate = buildRootRotationCandidate(validated, witnessHead, verifiedAdmin);
  return { validated, witnessHead, verifiedAdmin, candidate, bundleSigner, oldRoot, newRoot, bundle, bundlePolicy: { protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate", pinnedSignerKeyId: "bundle-authority-1", pinnedSignerPublicKey: bundleSigner.publicRaw, minimumVersion: 1 } };
}


class FakeSQLiteDurableObjectStorage {
  constructor() { this.data = new Map(); }
  transactionSync(callback) {
    const original = this.data;
    this.data = new Map(original);
    try { return callback(); }
    catch (error) { this.data = original; throw error; }
  }
  get(key) {
    const value = this.data.get(key);
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }
  put(key, value) { this.data.set(key, JSON.parse(JSON.stringify(value))); }
}

class FakeJournal {
  constructor() { this.state = "NEW"; this.requestId = null; this.candidateJson = null; this.checkpoint = null; }
  async begin(candidate) {
    const serialized = canonical(candidate);
    if (this.requestId === null) {
      this.requestId = candidate.requestId;
      this.candidateJson = serialized;
    } else if (this.requestId !== candidate.requestId || this.candidateJson !== serialized) {
      throw new Error("requestId is already bound to a different candidate");
    }
    return { state: this.state, requestId: this.requestId, checkpoint: this.checkpoint };
  }
  async markPrimaryCommitted(candidate) {
    this.state = "PRIMARY_COMMITTED_WITNESS_PENDING";
    return { state: this.state, requestId: this.requestId };
  }
  async markWitnessPending(candidate) {
    this.state = "PRIMARY_COMMITTED_WITNESS_PENDING";
    return { state: this.state, requestId: this.requestId };
  }
  async markBothCommitted(candidate, checkpoint) {
    this.state = "BOTH_COMMITTED";
    this.checkpoint = checkpoint;
    return { state: this.state, requestId: this.requestId, checkpoint };
  }
}
class Harness {
  constructor(ctx) {
    Object.assign(this, ctx);
    this.primaryCalls = 0;
    this.witnessCalls = 0;
    this.primaryOutcome = "ACCEPTED";
    this.witnessOutcome = "ROTATED";
    this.mutation = null;
    this.currentOverride = null;
    this.journal = new FakeJournal();
    this.checkpoint = this.makeCheckpoint();
  }
  makeCheckpoint() {
    const c = this.candidate;
    return {
      eventType: "ROOT_KEY_ROTATED",
      protocol: c.protocol,
      registryId: c.registryId,
      trustDomain: c.trustDomain,
      revision: c.revision,
      payloadDigest: c.payloadDigest,
      sequence: c.predecessorWitnessSequence + 1,
      checkpointDigest: "f".repeat(64),
      previousCheckpointDigest: c.predecessorCheckpointDigest,
      rootKeyId: c.rootKeyId,
      nextRootKeyId: c.nextRootKeyId,
      activationRevision: c.activationRevision,
      rotationProofDigest: c.rotationProofDigest,
      adminAuthorizationDigest: c.adminAuthorizationDigest,
      policyId: c.policyId,
      requestId: c.requestId,
      testSignatureValid: true,
      ...(this.mutation || {}),
    };
  }
  primaryStore() {
    return { appendRootRotation: async () => {
      this.primaryCalls += 1;
      return { outcome: this.primaryOutcome };
    } };
  }
  witness() {
    return { appendRootRotation: async () => {
      this.witnessCalls += 1;
      if (this.witnessOutcome === "ERROR") throw new Error("Witness offline");
      return { outcome: this.witnessOutcome, checkpoint: this.checkpoint };
    } };
  }
  async verifiedHead(raw) {
    return verifyWitnessHead(
      raw, this.validated,
      async bytes => JSON.parse(new TextDecoder().decode(bytes)).testSignatureValid === true,
    );
  }
  async readCurrentHead() {
    return this.verifiedHead(this.currentOverride || this.checkpoint);
  }
  run() {
    return commitRootRotationWithWitness({
      candidate: this.candidate,
      validatedBundle: this.validated,
      trustedScope: { registryId: "registry-a", trustDomain: "security-gate" },
      primaryStore: this.primaryStore(),
      witness: this.witness(),
      journal: this.journal,
      verifyCheckpoint: async bytes => JSON.parse(new TextDecoder().decode(bytes)).testSignatureValid === true,
      readCurrentHead: () => this.readCurrentHead(),
    });
  }
}



test("legacy Boolean R4 adapter is disabled without explicit test flag", async () => {
  const previous = process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER;
  delete process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER;
  try {
    await assert.rejects(
      reconstructVerifiedActivationScheduleTestOnly(null, null),
      /disabled outside explicit test mode/,
    );
  } finally {
    if (previous === undefined) delete process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER;
    else process.env.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER = previous;
  }
});

test("R4 schedule reconstruction requires a cryptographically verified full Witness history", async () => {
  const { validated, candidate } = await context();
  const witness = pair();
  const issuedAt = new Date().toISOString().replace(/\\.\\d{3}Z$/, "Z");
  const rotationPayload = {
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    requestId: candidate.requestId,
    predecessorCheckpointDigest: candidate.predecessorCheckpointDigest,
    predecessorWitnessSequence: candidate.predecessorWitnessSequence,
    rootKeyId: candidate.rootKeyId,
    nextRootKeyId: candidate.nextRootKeyId,
    activationRevision: candidate.activationRevision,
    rotationProofDigest: candidate.rotationProofDigest,
    adminAuthorizationDigest: candidate.adminAuthorizationDigest,
    policyId: candidate.policyId,
  };
  const events = Array.from({ length: 10 }, (_, index) => ({
    sequence: index + 1, revision: index + 1, eventType: "REGISTRY_EVENT",
    payload: {
      protocol: validated.protocol, registryId: validated.registryId,
      trustDomain: validated.trustDomain, revision: index + 1, payloadDigest: "0".repeat(64),
    },
  }));
  events.push({
    sequence: 11, revision: 10, eventType: "ROOT_KEY_ROTATED", payload: rotationPayload,
  });
  const eventPayload = { events };
  const payloadBytes = Buffer.from(canonical(eventPayload));
  const payloadDigest = createHash("sha256").update(payloadBytes).digest("hex");
  const treeRootHash = createHash("sha256").update(Buffer.concat([Buffer.from([0]), payloadBytes])).digest("hex");
  const checkpoint = {
    protocol: validated.protocol, protocolVersion: 1,
    registryId: validated.registryId, trustDomain: validated.trustDomain,
    witnessId: "witness-prod-a", logId: "mbreg1-log-a",
    treeSize: 1, treeRootHash, sequence: 11, revision: 10,
    issuedAt, previousCheckpointDigest: "a".repeat(64),
    payloadDigest, signingKeyId: "witness-signing-1",
  };
  const signature = sign(null, Buffer.concat([
    Buffer.from(WITNESS_CHECKPOINT_DOMAIN), Buffer.from(canonical(checkpoint)),
  ]), witness.privateKey);
  const envelope = {
    checkpoint: { ...checkpoint, signature: encode(signature) },
    inclusionProof: { leafIndex: 0, auditPath: [] },
    consistencyProof: { fromTreeSize: 0, proof: [] },
    eventPayload,
    serviceIdentity: {
      witnessId: "witness-prod-a", logId: "mbreg1-log-a",
      registryId: validated.registryId, trustDomain: validated.trustDomain,
    },
    correlationId: "r4-proof-correlation",
  };
  const trustPolicy = {
    protocol: validated.protocol, protocolVersion: 1,
    registryId: validated.registryId, trustDomain: validated.trustDomain,
    witnessId: "witness-prod-a", logId: "mbreg1-log-a",
    endpointUrl: "https://witness.example.test/v1/proof",
    signingKeys: {
      "witness-signing-1": {
        keyId: "witness-signing-1", publicKey: witness.publicRaw,
        status: "ACTIVE", notBefore: 0, notAfter: 2_000_000_000,
      },
    },
    maxCheckpointAgeSeconds: 300, maxFutureSkewSeconds: 60,
  };

  const anchorRecord = {
    protocol: validated.protocol, registryId: validated.registryId,
    trustDomain: validated.trustDomain, witnessId: trustPolicy.witnessId,
    logId: trustPolicy.logId, treeSize: 0,
    treeRootHash: createHash("sha256").update(Buffer.alloc(0)).digest("hex"),
    sequence: 0, revision: 0, checkpointDigest: "a".repeat(64),
    issuedAt, token: "anchor-r4-v1",
  };
  const anchor = {
    record: anchorRecord, writes: 0,
    async readAnchor() { return this.record; },
    async compareAndSwap(_scope, token, replacement) {
      this.writes += 1;
      if (this.record.token !== token) return false;
      this.record = replacement;
      return true;
    },
  };
  const provider = {
    async readCurrentProof() {
      const previousFetch = globalThis.fetch;
      globalThis.fetch = async url => witnessResponse(url, canonical(envelope));
      try { return await fetchWitnessProof(trustPolicy.endpointUrl, trustPolicy); }
      finally { globalThis.fetch = previousFetch; }
    },
  };
  const schedule = await reconstructVerifiedActivationSchedule(validated, provider, trustPolicy, anchor);
  assert.equal(isVerifiedActivationSchedule(schedule), true);
  assert.equal(schedule.oldRootKeyId, "root-old");
  assert.equal(schedule.nextRootKeyId, "root-new");
  assert.equal(schedule.currentRevision, 10);
  assert.equal(schedule.eventSequence, 11);
  assert.equal(anchor.writes, 1);
});

test("event fixture canonicalization and digest are stable", async () => {
  assert.equal(canonical(fixture.eventCandidate), fixture.expected.canonicalEventCandidate);
  assert.equal(await rootRotationEventDigest(fixture.eventCandidate), fixture.expected.eventDigest);
});

test("candidate builder binds verified R3 authorization and active Witness head", async () => {
  const ctx = await context();
  assert.equal(ctx.candidate.rootKeyId, "root-old");
  assert.equal(ctx.candidate.nextRootKeyId, "root-new");
  assert.equal(ctx.candidate.revision, 10);
  assert.equal(ctx.candidate.payloadDigest, "d".repeat(64));
  assert.equal(ctx.candidate.activationRevision, 12);
});

test("Primary-first Witness-second commit returns schedule only after BOTH_COMMITTED and final fence", async () => {
  const h = new Harness(await context());
  const result = await h.run();
  assert.equal(result.state, "BOTH_COMMITTED");
  assert.equal(result.authorized, true);
  assert.equal(result.activationSchedule.oldRootKeyId, "root-old");
  assert.equal(result.activationSchedule.nextRootKeyId, "root-new");
  assert.equal(result.activationSchedule.activationRevision, 12);
  assert.equal(h.primaryCalls, 1);
  assert.equal(h.witnessCalls, 1);
});

test("unconfirmed Primary journal state prevents Witness append", async () => {
  const h = new Harness(await context());
  h.journal.markPrimaryCommitted = async () => ({
    state: "NEW",
    requestId: h.journal.requestId,
  });
  await assert.rejects(
    h.run(),
    /journal did not confirm exact PRIMARY_COMMITTED_WITNESS_PENDING/,
  );
  assert.equal(h.primaryCalls, 1);
  assert.equal(h.witnessCalls, 0);
  assert.equal(h.journal.state, "NEW");
});

test("Primary rejection prevents Witness append", async () => {
  const h = new Harness(await context());
  h.primaryOutcome = "REJECTED";
  await assert.rejects(h.run(), /Primary ROOT_KEY_ROTATED append rejected/);
  assert.equal(h.witnessCalls, 0);
  assert.notEqual(h.journal.state, "BOTH_COMMITTED");
});

test("Witness outage leaves pending state and never authorizes", async () => {
  const h = new Harness(await context());
  h.witnessOutcome = "ERROR";
  await assert.rejects(h.run(), /Witness offline/);
  assert.equal(h.journal.state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  assert.equal(h.primaryCalls, 1);
});

test("checkpoint field mismatch leaves pending state", async () => {
  const h = new Harness(await context());
  h.mutation = { nextRootKeyId: "attacker-root" };
  h.checkpoint = h.makeCheckpoint();
  await assert.rejects(h.run(), /checkpoint/);
  assert.equal(h.journal.state, "PRIMARY_COMMITTED_WITNESS_PENDING");
});

test("superseded current Witness head returns no activation schedule", async () => {
  const h = new Harness(await context());
  h.currentOverride = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    revision: 11, payloadDigest: "9".repeat(64), sequence: 12,
    checkpointDigest: "8".repeat(64), rootKeyId: "root-new",
    eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
  };
  const result = await h.run();
  assert.equal(result.state, "SUPERSEDED");
  assert.equal(result.authorized, false);
  assert.equal(result.activationSchedule, null);
});

test("exact retry does not repeat Primary or Witness append", async () => {
  const h = new Harness(await context());
  assert.equal((await h.run()).authorized, true);
  assert.equal((await h.run()).authorized, true);
  assert.equal(h.primaryCalls, 1);
  assert.equal(h.witnessCalls, 1);
});

test("Durable Object journal binds all root rotation fields and rejects conflicting reuse", async () => {
  const ctx = await context();
  const storage = new FakeSQLiteDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(
    storage, { registryId: "registry-a", trustDomain: "security-gate" }
  );
  const record = await journal.begin(ctx.candidate);
  assert.equal(record.state, "NEW");
  await assert.rejects(journal.begin({ ...ctx.candidate, nextRootKeyId: "root-other" }), /different candidate/);
});


test("R4 reconstructs the active schedule from freshly read Witness history", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const rotationEvent = h.checkpoint;
  const currentHead = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    revision: 11, sequence: 12, checkpointDigest: "a".repeat(64),
    rootKeyId: "root-old", payloadDigest: "b".repeat(64),
    eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
  };
  const calls = [];
  const provider = {
    async readCurrentState(scope) {
      calls.push(["read", scope.registryId, scope.trustDomain]);
      return { currentHead, latestRotationEvent: rotationEvent };
    },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw, bundle }) {
      calls.push(["verify", targetRaw, currentRaw, rotationRaw, bundle.digest]);
      const isCurrentTarget = Buffer.from(targetRaw).equals(Buffer.from(currentRaw));
      const isRotationTarget = Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
      const current = JSON.parse(new TextDecoder().decode(currentRaw));
      const event = JSON.parse(new TextDecoder().decode(rotationRaw));
      return (isCurrentTarget || isRotationTarget) &&
        current.testSignatureValid === true &&
        event.testSignatureValid === true &&
        event.eventType === "ROOT_KEY_ROTATED" &&
        event.requestId === ctx.candidate.requestId &&
        event.sequence <= current.sequence;
    },
  };
  const schedule = await legacyBooleanSchedule(ctx.validated, provider);
  assert.equal(schedule.oldRootKeyId, "root-old");
  assert.equal(schedule.nextRootKeyId, "root-new");
  assert.equal(schedule.activationRevision, 12);
  assert.equal(schedule.currentRevision, 11);
  assert.equal(schedule.eventSequence, 11);
  const targets = calls.filter(call => call[0] === "verify").map(call => Buffer.from(call[1]).toString("base64"));
  assert.deepEqual(new Set(targets), new Set([
    Buffer.from(new TextEncoder().encode(canonical(currentHead))).toString("base64"),
    Buffer.from(new TextEncoder().encode(canonical(rotationEvent))).toString("base64"),
  ]));
});

test("R4 reports no schedule only when provider proves no rotation exists in current history", async () => {
  const ctx = await context();
  const provider = {
    async readCurrentState() {
      return { currentHead: {
        protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
        revision: 10, sequence: 10, checkpointDigest: "a".repeat(64),
        rootKeyId: "root-old", payloadDigest: "b".repeat(64),
        eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
      }, latestRotationEvent: null };
    },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) && rotationRaw === null &&
        JSON.parse(new TextDecoder().decode(currentRaw)).testSignatureValid === true;
    },
  };
  const state = await legacyBooleanSchedule(ctx.validated, provider);
  assert.equal(isVerifiedActivationSchedule(state), true);
  assert.equal(state.oldRootKeyId, null);
  assert.equal(state.nextRootKeyId, null);
  assert.equal(state.currentRootKeyId, "root-old");
});

test("R4 rejects a current head whose active root conflicts with the activation revision", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const provider = {
    async readCurrentState() {
      return { currentHead: {
        protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
        revision: 12, sequence: 12, checkpointDigest: "a".repeat(64),
        rootKeyId: "root-old", payloadDigest: "b".repeat(64),
        eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
      }, latestRotationEvent: h.checkpoint };
    },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) || Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
    },
  };
  await assert.rejects(legacyBooleanSchedule(ctx.validated, provider), /active root|root key/i);
});


test("R4 rejects a provider claim of no rotation when the current head is itself a rotation event", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const provider = {
    async readCurrentState() {
      return { currentHead: h.checkpoint, latestRotationEvent: null };
    },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) && rotationRaw === null;
    },
  };
  await assert.rejects(legacyBooleanSchedule(ctx.validated, provider), /reported no active rotation/i);
});

test("R4 rejects same-sequence rotation checkpoint digest equivocation", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const currentHead = { ...h.checkpoint, checkpointDigest: "a".repeat(64) };
  const provider = {
    async readCurrentState() {
      return { currentHead, latestRotationEvent: h.checkpoint };
    },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) || Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
    },
  };
  await assert.rejects(legacyBooleanSchedule(ctx.validated, provider), /stale or incomplete/i);
});


test("R4 requires PREAUTHORIZED next key before activation", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const currentHead = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    revision: 11, sequence: 12, checkpointDigest: "a".repeat(64),
    rootKeyId: "root-old", payloadDigest: "b".repeat(64),
    eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
  };
  const provider = {
    async readCurrentState() { return { currentHead, latestRotationEvent: h.checkpoint }; },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) ||
        Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
    },
  };
  assert.equal((await legacyBooleanSchedule(ctx.validated, provider)).nextRootKeyId, "root-new");
});

test("R4 requires ACTIVE next key at and after activation using a refreshed Trust Bundle", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const futureRoot = pair();
  const updatedBundle = {
    ...ctx.bundle,
    version: 2,
    keys: [
      { ...ctx.bundle.keys[0], status: "RETIRED" },
      { ...ctx.bundle.keys[1], status: "ACTIVE" },
      { key_id: "root-future", algorithm: "Ed25519", public_key: encode(futureRoot.publicRaw), status: "PREAUTHORIZED" },
    ],
  };
  const bytes = Buffer.from(canonical(updatedBundle));
  const signature = sign(null, Buffer.concat([
    Buffer.from("MBREG1-TRUST-BUNDLE-v1\0"), bytes,
  ]), ctx.bundleSigner.privateKey);
  const validatedBundle = await validateTrustBundle({
    bundle: updatedBundle, signer_key_id: "bundle-authority-1", signature: encode(signature),
  }, { ...ctx.bundlePolicy, minimumVersion: 2 }, { requirePreauthorizedKeyId: "root-future" });
  const currentHead = {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    revision: 12, sequence: 12, checkpointDigest: "f".repeat(64),
    rootKeyId: "root-new", payloadDigest: "e".repeat(64),
    eventType: "REGISTRY_SNAPSHOT", testSignatureValid: true,
  };
  const provider = {
    async readCurrentState() { return { currentHead, latestRotationEvent: h.checkpoint }; },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) ||
        Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
    },
  };
  const schedule = await legacyBooleanSchedule(validatedBundle, provider);
  assert.equal(schedule.currentRootKeyId, "root-new");
  assert.equal(schedule.currentRevision, 12);
});

test("R4 rejects a current rotation head that differs from latest rotation identity beyond requestId", async () => {
  const ctx = await context();
  const h = new Harness(ctx);
  const currentHead = { ...h.checkpoint, nextRootKeyId: "root-other" };
  const provider = {
    async readCurrentState() { return { currentHead, latestRotationEvent: h.checkpoint }; },
    async verifyHistory(targetRaw, { currentRaw, rotationRaw }) {
      return Buffer.from(targetRaw).equals(Buffer.from(currentRaw)) ||
        Buffer.from(targetRaw).equals(Buffer.from(rotationRaw));
    },
  };
  await assert.rejects(legacyBooleanSchedule(ctx.validated, provider), /current Witness rotation head does not match/i);
});
