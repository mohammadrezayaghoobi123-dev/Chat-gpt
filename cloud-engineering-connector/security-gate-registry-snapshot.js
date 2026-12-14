import { verifyMbtg1EnvelopeSignature } from "./security-gate-envelope-consistency.js";
import { acceptMonotonicRevision } from "./security-gate-monotonic-revision-store.js";
import { commitMonotonicRevisionWithWitness } from "./security-gate-witness-transaction.js";
import { isValidatedTrustBundle } from "./security-gate-trust-bundle.js";
import { isVerifiedActivationSchedule } from "./security-gate-root-rotation-transaction.js";

const DOMAIN_SEPARATOR = new TextEncoder().encode("MB-SECURITY-GATE-REGISTRY-SNAPSHOT-V1\0");
const DOMAIN_SEPARATOR_V2 = new TextEncoder().encode("MB-SECURITY-GATE-REGISTRY-SNAPSHOT-V2\0");
const MAX_ENVELOPE_BYTES = 128 * 1024;
const MAX_PAYLOAD_BYTES = 96 * 1024;
const MAX_RECORDS = 256;
const KID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const STATUSES = new Set(["pending", "active", "retired", "revoked"]);
const PAYLOAD_FIELDS = ["schema_version", "revision", "generated_at", "records"];
const RECORD_FIELDS = [
  "kid", "issuer", "purpose", "audience", "algorithm", "public_key",
  "not_before", "not_after", "status", "record_version",
];

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("registry JSON contains an invalid Unicode surrogate sequence.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("registry JSON contains an invalid Unicode surrogate sequence.");
    }
  }
}

function compareUtf16(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("registry JSON numbers must be safe integers.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort(compareUtf16);
    for (const key of keys) assertWellFormedUnicode(key);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError("registry JSON contains an unsupported value.");
}

function decodeBase64Url(value, label, maximum) {
  if (typeof value !== "string" || !value || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw new TypeError(`${label} must use canonical unpadded Base64URL.`);
  }
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - value.length % 4) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new TypeError(`${label} is invalid Base64URL.`);
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (bytes.length === 0 || bytes.length > maximum) {
    throw new TypeError(`${label} is outside its size bound.`);
  }
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const canonical = btoa(raw).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  if (canonical !== value) throw new TypeError(`${label} is not canonical Base64URL.`);
  return bytes;
}

function positiveSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`registry ${field} must be a positive safe integer.`);
  }
  return value;
}

function parseRecords(records) {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) {
    throw new TypeError("registry records must be a bounded array.");
  }
  const seen = new Set();
  return records.map((record) => {
    if (!exactKeys(record, RECORD_FIELDS)) {
      throw new TypeError("registry record has missing or unknown fields.");
    }
    for (const [field, maximum] of [
      ["kid", 64], ["issuer", 256], ["purpose", 128],
      ["audience", 256], ["algorithm", 16], ["status", 16],
    ]) {
      const value = record[field];
      if (typeof value !== "string" || value.length === 0 ||
          value.length > maximum || value.trim() !== value) {
        throw new TypeError(`registry record ${field} is malformed.`);
      }
      assertWellFormedUnicode(value);
    }
    if (!KID.test(record.kid)) throw new TypeError("registry kid syntax is invalid.");
    if (record.algorithm !== "Ed25519") throw new TypeError("registry algorithm must be Ed25519.");
    if (!STATUSES.has(record.status)) throw new TypeError("registry key status is unsupported.");
    const scope = JSON.stringify([record.kid, record.issuer, record.purpose, record.audience]);
    if (seen.has(scope)) throw new TypeError("registry contains a duplicate scoped kid.");
    seen.add(scope);
    const publicKey = decodeBase64Url(record.public_key, "public_key", 32);
    if (publicKey.length !== 32) throw new TypeError("registry Ed25519 public key must be 32 bytes.");
    const notBefore = positiveSafeInteger(record.not_before, "not_before");
    const notAfter = positiveSafeInteger(record.not_after, "not_after");
    const recordVersion = positiveSafeInteger(record.record_version, "record_version");
    if (notAfter <= notBefore) throw new TypeError("registry key validity interval is invalid.");
    return Object.freeze({
      kid: record.kid,
      issuer: record.issuer,
      purpose: record.purpose,
      audience: record.audience,
      algorithm: record.algorithm,
      publicKey: record.public_key,
      notBefore,
      notAfter,
      status: record.status,
      recordVersion,
    });
  });
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

/**
 * Creates an MBREG1 verifier pinned to a locally configured root public key.
 * Never pass a request-supplied key here. This verifies snapshot authenticity,
 * freshness, and monotonic revision/equivocation through the injected store.
 * The injected store must provide durable atomic compare-and-advance; this
 * verifier instance does not persist the floor itself.
 */
export function createAuthenticatedRegistryVerifier({
  rootPublicKeyRaw,
  revisionStore,
  registryId,
  trustDomain,
  witnessTransaction,
  requireIndependentWitness = true,
  maxSnapshotAgeSeconds = 300,
  maxClockSkewSeconds = 60,
  validatedTrustBundle,
  activationScheduleProvider,
}) {
  const rotationAware = validatedTrustBundle !== undefined || activationScheduleProvider !== undefined;
  if (rotationAware) {
    if (!isValidatedTrustBundle(validatedTrustBundle)) {
      throw new TypeError("rotation-aware verifier requires a validator-issued Trust Bundle.");
    }
    if (typeof activationScheduleProvider !== "function") {
      throw new TypeError("rotation-aware verifier requires a fresh activation schedule provider.");
    }
    if (validatedTrustBundle.protocol !== "MBREG1" ||
        validatedTrustBundle.registryId !== registryId ||
        validatedTrustBundle.trustDomain !== trustDomain) {
      throw new TypeError("validated Trust Bundle scope does not match the snapshot verifier.");
    }
  } else if (!(rootPublicKeyRaw instanceof Uint8Array) || rootPublicKeyRaw.byteLength !== 32) {
    throw new TypeError("legacy verifier requires a locally pinned 32-byte registry root key.");
  }
  if (!revisionStore || typeof revisionStore.acceptRevision !== "function") {
    throw new TypeError("an injected monotonic revision store is required.");
  }
  if (typeof registryId !== "string" || !registryId || registryId.trim() !== registryId || registryId.length > 256 ||
      typeof trustDomain !== "string" || !trustDomain || trustDomain.trim() !== trustDomain || trustDomain.length > 256) {
    throw new TypeError("trusted registryId and trustDomain are required.");
  }
  const trustedRegistryScope = Object.freeze({ registryId, trustDomain });
  if (typeof requireIndependentWitness !== "boolean") {
    throw new TypeError("requireIndependentWitness must be a boolean.");
  }
  if (requireIndependentWitness && !witnessTransaction) {
    throw new TypeError("an independent witness transaction is required by verifier policy.");
  }
  if (witnessTransaction) {
    if (typeof witnessTransaction !== "object" ||
        typeof witnessTransaction.createCandidate !== "function" ||
        typeof witnessTransaction.rootKeyId !== "string" || !witnessTransaction.rootKeyId ||
        witnessTransaction.rootKeyId.trim() !== witnessTransaction.rootKeyId ||
        typeof witnessTransaction.policyId !== "string" || !witnessTransaction.policyId ||
        witnessTransaction.policyId.trim() !== witnessTransaction.policyId ||
        !witnessTransaction.witness || typeof witnessTransaction.witness.compareAndAdvance !== "function" ||
        !witnessTransaction.journal || typeof witnessTransaction.verifyCheckpoint !== "function") {
      throw new TypeError("witnessTransaction requires trusted rootKeyId, policyId, createCandidate, witness, journal and verifyCheckpoint.");
    }
  }
  const witnessPolicy = witnessTransaction ? Object.freeze({
    rootKeyId: witnessTransaction.rootKeyId,
    policyId: witnessTransaction.policyId,
    createCandidate: witnessTransaction.createCandidate,
    witness: witnessTransaction.witness,
    journal: witnessTransaction.journal,
    verifyCheckpoint: witnessTransaction.verifyCheckpoint,
  }) : null;
  if (!Number.isSafeInteger(maxSnapshotAgeSeconds) || maxSnapshotAgeSeconds < 1) {
    throw new TypeError("maximum snapshot age must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxClockSkewSeconds) || maxClockSkewSeconds < 0) {
    throw new TypeError("maximum clock skew must be a non-negative safe integer.");
  }
  const pinnedRootKey = rootPublicKeyRaw instanceof Uint8Array ? Uint8Array.from(rootPublicKeyRaw) : null;
  const authenticatedSnapshots = new WeakSet();

  async function verifyRegistrySnapshot(envelope, { nowMs = Date.now() } = {}) {
    if (typeof envelope !== "string") throw new TypeError("registry envelope must be text.");
    if (envelope.length === 0 || envelope.length > MAX_ENVELOPE_BYTES ||
        [...envelope].some(character => character.charCodeAt(0) > 0x7f)) {
      throw new TypeError("registry envelope is outside its ASCII size bound.");
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw new TypeError("registry verifier clock must be a positive safe millisecond timestamp.");
    }
    const parts = envelope.split(".");
    if (parts.length !== 4 || parts[0] !== "mbreg1") {
      throw new TypeError("registry envelope must contain four mbreg1 segments.");
    }
    if (!/^[1-9][0-9]*$/.test(parts[1])) {
      throw new TypeError("registry revision must be canonical positive decimal.");
    }
    const revision = Number(parts[1]);
    positiveSafeInteger(revision, "revision");
    const payloadBytes = decodeBase64Url(parts[2], "payload", MAX_PAYLOAD_BYTES);
    const signature = decodeBase64Url(parts[3], "signature", 64);
    if (signature.length !== 64) throw new TypeError("registry root signature must be 64 bytes.");

    let payloadText;
    let payload;
    try {
      payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
      payload = JSON.parse(payloadText);
    } catch {
      throw new TypeError("registry payload must be valid UTF-8 JSON.");
    }
    if (canonicalJson(payload) !== payloadText) {
      throw new TypeError("registry payload is not canonical JSON or contains duplicate members.");
    }
    const schemaVersion = positiveSafeInteger(payload.schema_version, "schema_version");
    let rootKeyId = null;
    let rootPublicKey;
    let signingDomain;
    if (schemaVersion === 1) {
      if (!exactKeys(payload, PAYLOAD_FIELDS)) {
        throw new TypeError("registry payload has missing or unknown fields.");
      }
      if (rotationAware) {
        throw new TypeError("schema v1 downgrade is forbidden in rotation-aware mode; use the explicit legacy verifier.");
      }
      rootPublicKey = pinnedRootKey;
      signingDomain = DOMAIN_SEPARATOR;
    } else if (schemaVersion === 2) {
      if (!exactKeys(payload, [...PAYLOAD_FIELDS, "root_key_id"])) {
        throw new TypeError("schema v2 payload has missing or unknown fields.");
      }
      if (!rotationAware) {
        throw new TypeError("schema v2 requires a rotation-aware Trust Bundle verifier.");
      }
      rootKeyId = payload.root_key_id;
      if (typeof rootKeyId !== "string" || !KID.test(rootKeyId)) {
        throw new TypeError("schema v2 root_key_id is malformed.");
      }
      // Resolve a candidate only from the validator-issued local Trust Bundle.
      // Do not read mutable Witness state until the candidate authenticates this payload.
      const candidateRecord = validatedTrustBundle.keys[rootKeyId];
      if (!candidateRecord) throw new TypeError("schema v2 root_key_id is absent from the validated Trust Bundle.");
      rootPublicKey = decodeBase64Url(candidateRecord.publicKeyBase64Url, "Trust Bundle root public key", 32);
      if (rootPublicKey.length !== 32) throw new TypeError("candidate Trust Bundle root key is malformed.");
      signingDomain = DOMAIN_SEPARATOR_V2;
    } else {
      throw new TypeError("unsupported registry snapshot schema.");
    }
    if (positiveSafeInteger(payload.revision, "revision") !== revision) {
      throw new TypeError("registry revision segment does not match signed payload.");
    }
    const generatedAt = positiveSafeInteger(payload.generated_at, "generated_at");
    const ageSeconds = nowMs / 1000 - generatedAt;
    if (ageSeconds < -maxClockSkewSeconds || ageSeconds > maxSnapshotAgeSeconds) {
      throw new TypeError("registry snapshot is future-dated or stale.");
    }
    const records = parseRecords(payload.records);

    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("WebCrypto SubtleCrypto is unavailable.");
    const rootKey = await subtle.importKey("raw", rootPublicKey, { name: "Ed25519" }, false, ["verify"]);
    const signedMessage = concatBytes(signingDomain, payloadBytes);
    const valid = await subtle.verify({ name: "Ed25519" }, rootKey, signature, signedMessage);
    if (!valid) throw new TypeError("registry root signature verification failed.");
    if (schemaVersion === 2) {
      const authorizedRoot = await selectV2RootKey(
        revision, rootKeyId, validatedTrustBundle, activationScheduleProvider
      );
      if (authorizedRoot.length !== rootPublicKey.length ||
          authorizedRoot.some((byte, index) => byte !== rootPublicKey[index])) {
        throw new TypeError("verified activation state selected a different root key.");
      }
    }

    const digestBytes = new Uint8Array(await subtle.digest("SHA-256", payloadBytes));
    const payloadDigest = Array.from(digestBytes, byte => byte.toString(16).padStart(2, "0")).join("");
    if (witnessPolicy) {
      const candidateInput = await witnessPolicy.createCandidate(Object.freeze({
        protocol: "MBREG1",
        registryId,
        trustDomain,
        revision,
        payloadDigest,
        rootKeyId: witnessPolicy.rootKeyId,
        policyId: witnessPolicy.policyId,
      }));
      const expectedCandidateFields = [
        "protocol", "registryId", "trustDomain", "revision", "payloadDigest",
        "predecessorCheckpointDigest", "predecessorWitnessSequence", "rootKeyId", "policyId",
      ];
      if (!exactKeys(candidateInput, expectedCandidateFields) ||
          candidateInput.protocol !== "MBREG1" ||
          candidateInput.registryId !== registryId ||
          candidateInput.trustDomain !== trustDomain ||
          candidateInput.revision !== revision ||
          candidateInput.payloadDigest !== payloadDigest ||
          candidateInput.rootKeyId !== witnessPolicy.rootKeyId ||
          candidateInput.policyId !== witnessPolicy.policyId) {
        throw new TypeError("witness candidate does not match authenticated snapshot and trusted verifier configuration.");
      }
      const requestBytes = new TextEncoder().encode(canonicalJson(candidateInput));
      const requestDigest = new Uint8Array(await subtle.digest("SHA-256", requestBytes));
      const requestId = `mbreg1-${Array.from(requestDigest, byte => byte.toString(16).padStart(2, "0")).join("")}`;
      const candidate = Object.freeze({ ...candidateInput, requestId });
      const transactionResult = await commitMonotonicRevisionWithWitness({
        candidate,
        trustedScope: trustedRegistryScope,
        primaryStore: {
          acceptRevision: request => acceptMonotonicRevision(
            revisionStore, trustedRegistryScope, request.revision, request.payloadDigest
          ),
        },
        witness: witnessPolicy.witness,
        journal: witnessPolicy.journal,
        verifyCheckpoint: witnessPolicy.verifyCheckpoint,
      });
      if (transactionResult.state !== "BOTH_COMMITTED" || transactionResult.requestId !== requestId) {
        throw new TypeError("registry witness transaction did not reach exact BOTH_COMMITTED state.");
      }
    } else {
      const revisionDecision = await acceptMonotonicRevision(
        revisionStore, trustedRegistryScope, revision, payloadDigest
      );
      if (revisionDecision.outcome !== "ACCEPTED" && revisionDecision.outcome !== "IDEMPOTENT") {
        throw new TypeError(`registry monotonic revision rejected: ${revisionDecision.outcome}.`);
      }
    }

    const snapshot = Object.freeze({
      revision: String(revision),
      generatedAt,
      integrityVerified: true,
      schemaVersion,
      rootKeyId,
      records: Object.freeze(records),
    });
    authenticatedSnapshots.add(snapshot);
    return snapshot;
  }

  return Object.freeze({
    verifySnapshot: verifyRegistrySnapshot,
    resolveKey: (snapshot, scope, nowSeconds) =>
      resolveAuthenticatedRegistryKey(snapshot, scope, nowSeconds, authenticatedSnapshots),
    verifyMbtg1Signature: (envelope, snapshot, scope, nowSeconds) =>
      verifyMbtg1SignatureWithRegistry(envelope, snapshot, scope, nowSeconds, authenticatedSnapshots),
  });
}


async function selectV2RootKey(revision, rootKeyId, validatedTrustBundle, activationScheduleProvider) {
  let state;
  try {
    state = await activationScheduleProvider();
  } catch {
    throw new TypeError("verified activation state is unavailable.");
  }
  if (!isVerifiedActivationSchedule(state)) {
    throw new TypeError("provider did not return a freshly verified activation state.");
  }
  if (state.bundleDigest !== validatedTrustBundle.digest) {
    throw new TypeError("activation state Trust Bundle digest mismatch.");
  }
  const currentRevision = state.currentRevision;
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1 || revision > currentRevision) {
    throw new TypeError("snapshot revision is outside the verified activation state fence.");
  }

  let selected;
  if (state.oldRootKeyId === null) {
    if (state.nextRootKeyId !== null || state.activationRevision !== null ||
        state.requestId !== null || state.eventSequence !== null ||
        state.eventCheckpointDigest !== null) {
      throw new TypeError("no-rotation activation state contains partial rotation metadata.");
    }
    const active = Object.entries(validatedTrustBundle.keys)
      .filter(([, record]) => record.status === "ACTIVE");
    if (active.length !== 1 || active[0][0] !== rootKeyId || state.currentRootKeyId !== rootKeyId) {
      throw new TypeError("schema v2 root_key_id does not match the verified unique ACTIVE root.");
    }
    selected = active[0][1];
  } else {
    const activationRevision = state.activationRevision;
    if (typeof state.oldRootKeyId !== "string" || typeof state.nextRootKeyId !== "string" ||
        !Number.isSafeInteger(activationRevision) || activationRevision < 1) {
      throw new TypeError("verified activation schedule is incomplete.");
    }
    const expectedCurrentRoot = currentRevision < activationRevision
      ? state.oldRootKeyId
      : state.nextRootKeyId;
    if (state.currentRootKeyId !== expectedCurrentRoot) {
      throw new TypeError("verified activation schedule current root conflicts with its revision fence.");
    }
    const expectedSnapshotRoot = revision < activationRevision
      ? state.oldRootKeyId
      : state.nextRootKeyId;
    if (rootKeyId !== expectedSnapshotRoot) {
      throw new TypeError("schema v2 root_key_id violates the verified activation revision fence.");
    }
    selected = validatedTrustBundle.keys[rootKeyId];
    if (!selected) throw new TypeError("schema v2 root_key_id is absent from the validated Trust Bundle.");
    if (revision < activationRevision) {
      if (selected.status !== "ACTIVE" && selected.status !== "RETIRED") {
        throw new TypeError("old root key is revoked or unavailable for pre-activation snapshots.");
      }
    } else if (selected.status !== "ACTIVE") {
      throw new TypeError("new root key is not ACTIVE at or after activation.");
    }
  }
  const publicKey = decodeBase64Url(selected.publicKeyBase64Url, "Trust Bundle root public key", 32);
  if (publicKey.length !== 32) throw new TypeError("selected Trust Bundle root key is malformed.");
  return publicKey;
}

/** Resolve one active, purpose-scoped key from a snapshot verified by this verifier instance. */
function resolveAuthenticatedRegistryKey(snapshot, scope, nowSeconds, authenticatedSnapshots) {
  const { kid, issuer, purpose, audience } = scope ?? {};
  if (!snapshot || !authenticatedSnapshots.has(snapshot)) {
    throw new TypeError("registry snapshot was not authenticated by this verifier.");
  }
  if (!KID.test(kid ?? "") || [issuer, purpose, audience].some(value =>
    typeof value !== "string" || value.length === 0 || value.trim() !== value)) {
    throw new TypeError("registry key scope is malformed.");
  }
  positiveSafeInteger(nowSeconds, "key resolution time");
  const matches = snapshot.records.filter(record =>
    record.kid === kid && record.issuer === issuer &&
    record.purpose === purpose && record.audience === audience);
  if (matches.length !== 1) throw new TypeError("registry key is unknown or ambiguously scoped.");
  const record = matches[0];
  if (record.status !== "active") throw new TypeError("registry key is not active.");
  if (nowSeconds < record.notBefore || nowSeconds > record.notAfter) {
    throw new TypeError("registry key is outside its validity interval.");
  }
  return Object.freeze({
    kid: record.kid,
    issuer: record.issuer,
    purpose: record.purpose,
    audience: record.audience,
    algorithm: record.algorithm,
    publicKeyRaw: decodeBase64Url(record.publicKey, "public_key", 32),
    notBefore: record.notBefore,
    notAfter: record.notAfter,
    recordVersion: record.recordVersion,
    registryRevision: snapshot.revision,
  });
}

/**
 * Verify only an MBTG1 signature using a purpose-scoped key selected from an
 * authenticated MBREG1 snapshot. Claims, ledger binding, and authorization
 * remain separate checks and are deliberately not asserted here.
 */
async function verifyMbtg1SignatureWithRegistry(envelope, snapshot, scope, nowSeconds, authenticatedSnapshots) {
  if (typeof envelope !== "string") throw new TypeError("MBTG1 envelope must be text.");
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== "mbtg1" || !KID.test(parts[1])) {
    throw new TypeError("MBTG1 envelope must use four segments and a canonical kid.");
  }
  const key = resolveAuthenticatedRegistryKey(snapshot, {
    kid: parts[1],
    issuer: scope?.issuer,
    purpose: scope?.purpose,
    audience: scope?.audience,
  }, nowSeconds, authenticatedSnapshots);
  const valid = await verifyMbtg1EnvelopeSignature(envelope, key.publicKeyRaw);
  if (!valid) throw new TypeError("MBTG1 Ed25519 signature verification failed.");
  return Object.freeze({
    keyId: key.kid,
    registryRevision: key.registryRevision,
    signatureVerified: true,
  });
}
