/**
 * Durable Object storage-backed MBREG1 transaction journal.
 *
 * The supplied storage must be a Durable Object storage instance supporting
 * atomic storage.transaction(). This is a journal adapter, not an independent
 * anti-rollback witness or a substitute for separate administrative control.
 */
const DIGEST = /^[0-9a-f]{64}$/;
const CANDIDATE_FIELDS = [
  "protocol", "registryId", "trustDomain", "revision", "payloadDigest",
  "requestId", "predecessorCheckpointDigest", "predecessorWitnessSequence",
  "rootKeyId", "policyId",
];

function compareUtf16CodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort(compareUtf16CodeUnits);
  const wanted = [...expected].sort(compareUtf16CodeUnits);
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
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
  if (!exactKeys(candidate, CANDIDATE_FIELDS) || candidate.protocol !== "MBREG1") {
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
  return Object.freeze(Object.fromEntries(CANDIDATE_FIELDS.map(field => [field, candidate[field]])));
}

function serializeCandidate(candidate) {
  return JSON.stringify(candidate);
}

function transactionKey(candidate) {
  return [
    "mbreg1-witness-transaction-v1",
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

export function createDurableObjectWitnessTransactionJournal(storage, inputScope) {
  if (!storage || typeof storage.transaction !== "function") {
    throw new TypeError("storage.transaction() is required for a durable witness journal.");
  }
  const trustedScope = validateScope(inputScope);

  async function withRecord(candidateInput, operationName, checkpointInput) {
    const candidate = validateCandidate(candidateInput, trustedScope);
    const candidateJson = serializeCandidate(candidate);
    const key = transactionKey(candidate);
    return storage.transaction(async transaction => {
      if (!transaction || typeof transaction.get !== "function" ||
          typeof transaction.put !== "function") {
        throw new TypeError("Durable Object transaction must implement get() and put().");
      }
      const record = await transaction.get(key);
      if (!record) {
        if (operationName !== "begin") {
          throw new Error("transaction must be created with begin() before transition.");
        }
        const created = {
          version: 1,
          requestId: candidate.requestId,
          candidateJson,
          state: "NEW",
          checkpoint: null,
        };
        await transaction.put(key, created);
        return snapshot(created);
      }
      if (record.version !== 1 || record.requestId !== candidate.requestId ||
          record.candidateJson !== candidateJson) {
        throw new Error("requestId is already bound to a different candidate.");
      }

      if (operationName === "begin") return snapshot(record);
      if (record.state === "BOTH_COMMITTED") {
        if (operationName === "markBothCommitted") {
          const requested = normalizeCheckpoint(checkpointInput);
          if (!sameCheckpoint(record.checkpoint, requested)) {
            throw new Error("BOTH_COMMITTED transaction already has a different checkpoint.");
          }
        }
        if (operationName === "markPrimaryCommitted" || operationName === "markWitnessPending") {
          return snapshot(record);
        }
        return snapshot(record);
      }
      if (operationName === "markPrimaryCommitted") {
        if (record.state !== "NEW" &&
            record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
          throw new Error("invalid primary-commit journal state.");
        }
        const updated = { ...record, state: "PRIMARY_COMMITTED_WITNESS_PENDING" };
        await transaction.put(key, updated);
        return snapshot(updated);
      }
      if (operationName === "markWitnessPending") {
        if (record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
          throw new Error("witness pending requires a recorded primary commit.");
        }
        return snapshot(record);
      }
      if (operationName === "markBothCommitted") {
        if (record.state !== "PRIMARY_COMMITTED_WITNESS_PENDING") {
          throw new Error("witness finalization requires a recorded primary commit.");
        }
        const checkpoint = normalizeCheckpoint(checkpointInput);
        const updated = { ...record, state: "BOTH_COMMITTED", checkpoint };
        await transaction.put(key, updated);
        return snapshot(updated);
      }
      throw new TypeError("unknown journal operation.");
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
