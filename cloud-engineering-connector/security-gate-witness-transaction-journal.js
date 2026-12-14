/**
 * Durable Object storage-backed MBREG1 transaction journal.
 *
 * Uses transactionSync plus synchronous KV methods for SQLite-backed Durable
 * Objects (the recommended new namespace type), with an async transaction()
 * fallback for legacy KV-backed Durable Objects. This is a journal adapter,
 * not an independent anti-rollback witness or a substitute for separate
 * administrative control.
 */
const DIGEST = /^[0-9a-f]{64}$/;
const CANDIDATE_FIELDS = [
  "protocol", "registryId", "trustDomain", "revision", "payloadDigest",
  "requestId", "predecessorCheckpointDigest", "predecessorWitnessSequence",
  "rootKeyId", "policyId",
];
const ROOT_ROTATION_FIELDS = [
  "eventType", "nextRootKeyId", "activationRevision",
  "rotationProofDigest", "adminAuthorizationDigest",
];
const ROOT_ROTATION_FIELDS = [
  "eventType", "nextRootKeyId", "activationRevision",
  "rotationProofDigest", "adminAuthorizationDigest",
];

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === expected.length &&
    expected.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function validateScope(scope) {
  if (!scope || typeof scope.registryId !== "string" || !scope.registryId ||
      scope.registryId.trim() !== scope.registryId ||
      typeof scope.trustDomain !== "string" || !scope.trustDomain ||
      scope.trustDomain.trim() !== scope.trustDomain) {
    throw new TypeError("trusted journal scope requires registryId and trustDomain.");
  }
  return Object.freeze({ registryId: scope.registryId, trustDomain: scope.trustDomain });
}

function validateCandidate(candidate, trustedScope) {
  const isBase = exactKeys(candidate, CANDIDATE_FIELDS);
  const isRootRotation = exactKeys(candidate, [...CANDIDATE_FIELDS, ...ROOT_ROTATION_FIELDS]);
  if ((!isBase && !isRootRotation) || candidate.protocol !== "MBREG1") {
    throw new TypeError("journal candidate must be a canonical MBREG1 transaction tuple.");
  }
  if (candidate.registryId !== trustedScope.registryId ||
      candidate.trustDomain !== trustedScope.trustDomain) {
    throw new TypeError("candidate does not match trusted journal scope.");
  }
  if (!Number.isSafeInteger(candidate.revision) || candidate.revision < 1 ||
      typeof candidate.payloadDigest !== "string" || !DIGEST.test(candidate.payloadDigest) ||
      typeof candidate.requestId !== "string" || !candidate.requestId ||
      candidate.requestId.trim() !== candidate.requestId ||
      typeof candidate.rootKeyId !== "string" || !candidate.rootKeyId ||
      candidate.rootKeyId.trim() !== candidate.rootKeyId ||
      typeof candidate.policyId !== "string" || !candidate.policyId ||
      candidate.policyId.trim() !== candidate.policyId ||
      !Number.isSafeInteger(candidate.predecessorWitnessSequence) ||
      candidate.predecessorWitnessSequence < 0 ||
      (candidate.predecessorCheckpointDigest !== null &&
       (typeof candidate.predecessorCheckpointDigest !== "string" ||
        !DIGEST.test(candidate.predecessorCheckpointDigest)))) {
    throw new TypeError("journal candidate contains malformed transaction fields.");
  }
  if (isRootRotation) {
    if (candidate.eventType !== "ROOT_KEY_ROTATED" ||
        typeof candidate.nextRootKeyId !== "string" || !candidate.nextRootKeyId ||
        candidate.nextRootKeyId.trim() !== candidate.nextRootKeyId ||
        candidate.nextRootKeyId === candidate.rootKeyId ||
        !Number.isSafeInteger(candidate.activationRevision) ||
        candidate.activationRevision <= candidate.revision ||
        typeof candidate.rotationProofDigest !== "string" || !DIGEST.test(candidate.rotationProofDigest) ||
        typeof candidate.adminAuthorizationDigest !== "string" || !DIGEST.test(candidate.adminAuthorizationDigest) ||
        candidate.predecessorCheckpointDigest === null) {
      throw new TypeError("journal ROOT_KEY_ROTATED candidate contains malformed event fields.");
    }
  }
  const fields = isRootRotation ? [...CANDIDATE_FIELDS, ...ROOT_ROTATION_FIELDS] : CANDIDATE_FIELDS;
  return Object.freeze(Object.fromEntries(fields.map(field => [field, candidate[field]])));
}

function transactionKey(candidate) {
  return [
    candidate.eventType === "ROOT_KEY_ROTATED" ? "mbreg1-root-rotation-transaction-v1" : "mbreg1-witness-transaction-v1",
    encodeURIComponent(candidate.registryId),
    encodeURIComponent(candidate.trustDomain),
    encodeURIComponent(candidate.requestId),
  ].join(":");
}

function normalizeCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) ||
      !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 1 ||
      typeof checkpoint.digest !== "string" || !DIGEST.test(checkpoint.digest)) {
    throw new TypeError("journal checkpoint must contain a positive sequence and lowercase SHA-256 digest.");
  }
  return Object.freeze({ sequence: checkpoint.sequence, digest: checkpoint.digest });
}

function sameCheckpoint(left, right) {
  return Boolean(left && right &&
    left.sequence === right.sequence && left.digest === right.digest);
}

function snapshot(record) {
  return Object.freeze({
    state: record.state,
    requestId: record.requestId,
    checkpoint: record.checkpoint ? Object.freeze({ ...record.checkpoint }) : null,
  });
}

function applyOperation(record, candidate, candidateJson, operationName, checkpointInput) {
  if (!record) {
    if (operationName !== "begin") {
      throw new Error("transaction must be created with begin() before transition.");
    }
    return {
      write: true,
      record: {
        version: 1,
        requestId: candidate.requestId,
        candidateJson,
        state: "NEW",
        checkpoint: null,
      },
    };
  }
  if (record.version !== 1 || record.requestId !== candidate.requestId ||
      record.candidateJson !== candidateJson) {
    throw new Error("requestId is already bound to a different candidate.");
  }
  if (operationName === "begin") return { write: false, record };

  if (record.state === "BOTH_COMMITTED") {
    if (operationName === "markBothCommitted" &&
        !sameCheckpoint(record.checkpoint, normalizeCheckpoint(checkpointInput))) {
      throw new Error("BOTH_COMMITTED transaction already has a different checkpoint.");
    }
    if (operationName === "markPrimaryCommitted" || operationName === "markWitnessPending" ||
        operationName === "markBothCommitted") {
      return { write: false, record };
    }
    throw new TypeError("unknown journal operation.");
  }

  if (operationName === "markPrimaryCommitted") {
    if (record.state !== "NEW" &&
        record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
      throw new Error("invalid primary-commit journal state.");
    }
    return {
      write: true,
      record: { ...record, state: "PRIMARY_COMMITTED_WITNESS_PENDING" },
    };
  }
  if (operationName === "markWitnessPending") {
    if (record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
      throw new Error("witness pending requires a recorded primary commit.");
    }
    return { write: false, record };
  }
  if (operationName === "markBothCommitted") {
    if (record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
      throw new Error("witness finalization requires a recorded primary commit.");
    }
    return {
      write: true,
      record: {
        ...record,
        state: "BOTH_COMMITTED",
        checkpoint: normalizeCheckpoint(checkpointInput),
      },
    };
  }
  throw new TypeError("unknown journal operation.");
}

export function createDurableObjectWitnessTransactionJournal(storage, inputScope) {
  const hasSyncTransaction = storage &&
    typeof storage.transactionSync === "function" &&
    typeof storage.get === "function" &&
    typeof storage.put === "function";
  const hasAsyncTransaction = storage && typeof storage.transaction === "function";
  if (!hasSyncTransaction && !hasAsyncTransaction) {
    throw new TypeError("SQLite Durable Object transactionSync() or legacy storage.transaction() is required.");
  }
  const trustedScope = validateScope(inputScope);

  async function withRecord(candidateInput, operationName, checkpointInput) {
    const candidate = validateCandidate(candidateInput, trustedScope);
    const candidateJson = JSON.stringify(candidate);
    const key = transactionKey(candidate);

    if (hasSyncTransaction) {
      return storage.transactionSync(() => {
        const record = storage.get(key);
        const result = applyOperation(record, candidate, candidateJson, operationName, checkpointInput);
        if (result.write) storage.put(key, result.record);
        return snapshot(result.record);
      });
    }

    return storage.transaction(async transaction => {
      if (!transaction || typeof transaction.get !== "function" ||
          typeof transaction.put !== "function") {
        throw new TypeError("Durable Object transaction must implement get() and put().");
      }
      const record = await transaction.get(key);
      const result = applyOperation(record, candidate, candidateJson, operationName, checkpointInput);
      if (result.write) await transaction.put(key, result.record);
      return snapshot(result.record);
    });
  }

  return Object.freeze({
    begin: candidate => withRecord(candidate, "begin"),
    markPrimaryCommitted: candidate => withRecord(candidate, "markPrimaryCommitted"),
    markWitnessPending: candidate => withRecord(candidate, "markWitnessPending"),
    markBothCommitted: (candidate, checkpoint) =>
      withRecord(candidate, "markBothCommitted", checkpoint),
  });
}
