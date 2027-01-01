import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const GENESIS_HASH = "0".repeat(64);
const TERMINAL = new Set(["FINALIZED", "QUARANTINED"]);
const TRANSITIONS = Object.freeze({
  PREPARED: "WITNESS_CONFIRMED",
  WITNESS_CONFIRMED: "ANCHOR_CONFIRMED",
  ANCHOR_CONFIRMED: "RECONCILED",
  RECONCILED: "FINALIZED"
});
const EVIDENCE_FIELDS = Object.freeze({
  WITNESS_CONFIRMED: "witness_receipt_digest",
  ANCHOR_CONFIRMED: "anchor_receipt_digest",
  RECONCILED: "third_domain_observation_digest",
  FINALIZED: "finalization_digest"
});
const REQUIRED_FIELDS = Object.freeze([
  "tenant_id",
  "project_id",
  "operation_id",
  "request_digest",
  "authority_id",
  "bootstrap_root_key_id",
  "bootstrap_root_digest",
  "expected_witness_sequence",
  "expected_witness_event_hash",
  "event_envelope_digest",
  "policy_keyset_version",
  "created_at",
  "expires_at"
]);

function clone(value) {
  return structuredClone(value);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function validateIntent(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Consumer intent must be an object.");
  }
  const keys = Object.keys(input).sort();
  if (keys.length !== REQUIRED_FIELDS.length ||
      keys.some((key, index) => key !== [...REQUIRED_FIELDS].sort()[index])) {
    throw new TypeError("Consumer intent fields are incomplete or contain unsupported data.");
  }
  for (const field of ["tenant_id", "project_id", "operation_id", "authority_id", "bootstrap_root_key_id", "policy_keyset_version"]) {
    if (typeof input[field] !== "string" || input[field].trim() === "") {
      throw new TypeError(`Consumer intent ${field} is invalid.`);
    }
  }
  for (const field of ["request_digest", "bootstrap_root_digest", "expected_witness_event_hash", "event_envelope_digest"]) {
    if (typeof input[field] !== "string" || !HASH.test(input[field])) {
      throw new TypeError(`Consumer intent ${field} must be a lowercase SHA-256 digest.`);
    }
  }
  if (!Number.isSafeInteger(input.expected_witness_sequence) || input.expected_witness_sequence < 0) {
    throw new TypeError("Consumer intent expected witness sequence is invalid.");
  }
  if (input.expected_witness_sequence === 0 && input.expected_witness_event_hash !== GENESIS_HASH) {
    throw new TypeError("Consumer intent genesis head must use the genesis hash.");
  }
  if (typeof input.created_at !== "string" || !Number.isFinite(Date.parse(input.created_at)) ||
      typeof input.expires_at !== "string" || !Number.isFinite(Date.parse(input.expires_at)) ||
      Date.parse(input.expires_at) <= Date.parse(input.created_at)) {
    throw new TypeError("Consumer intent time bounds are invalid.");
  }
}

function requireEvidence(nextStatus, evidence) {
  const field = EVIDENCE_FIELDS[nextStatus];
  if (!field || !evidence || typeof evidence[field] !== "string" || !HASH.test(evidence[field])) {
    throw new TypeError(`Consumer transition to ${nextStatus} requires ${field || "valid evidence"}.`);
  }
}

export function createInMemoryConsumerIntentStore() {
  const intents = new Map();

  const consumer = {
    async prepare(input) {
      validateIntent(input);
      const key = JSON.stringify([input.tenant_id, input.project_id, input.operation_id]);
      const immutableDigest = digest(input);
      const existing = intents.get(key);
      if (existing) {
        if (existing.immutable_digest !== immutableDigest) {
          const error = new Error("Consumer operation ID conflicts with an existing immutable intent.");
          error.code = "CONSUMER_OPERATION_CONFLICT";
          throw error;
        }
        return { status: existing.status, revision: existing.revision, intent: clone(existing), idempotent_replay: true };
      }
      const intent = {
        ...clone(input),
        immutable_digest: immutableDigest,
        status: "PREPARED",
        revision: 1,
        evidence: {},
        quarantine_reason: null
      };
      intents.set(key, intent);
      return { status: intent.status, revision: intent.revision, intent: clone(intent), idempotent_replay: false };
    },

    async advance({ tenant_id, project_id, operation_id, expected_revision, expected_status, next_status, evidence }) {
      const key = JSON.stringify([tenant_id, project_id, operation_id]);
      const intent = intents.get(key);
      if (!intent) {
        const error = new Error("Consumer intent was not found.");
        error.code = "CONSUMER_INTENT_NOT_FOUND";
        throw error;
      }
      if (intent.revision !== expected_revision || intent.status !== expected_status) {
        const error = new Error("Consumer intent compare-and-swap failed.");
        error.code = "CONSUMER_STALE_REVISION";
        throw error;
      }
      if (TERMINAL.has(intent.status)) {
        const error = new Error("Consumer terminal intent cannot transition.");
        error.code = "CONSUMER_INVALID_TRANSITION";
        throw error;
      }
      if (next_status === "QUARANTINED") {
        if (typeof evidence?.reason_code !== "string" || evidence.reason_code.trim() === "") {
          throw new TypeError("Quarantine requires a stable reason code.");
        }
        intent.quarantine_reason = evidence.reason_code;
      } else {
        if (TERMINAL.has(intent.status) || TRANSITIONS[intent.status] !== next_status) {
          const error = new Error("Consumer intent transition is not permitted.");
          error.code = "CONSUMER_INVALID_TRANSITION";
          throw error;
        }
        requireEvidence(next_status, evidence);
        const field = EVIDENCE_FIELDS[next_status];
        intent.evidence[field] = evidence[field];
      }
      intent.status = next_status;
      intent.revision += 1;
      return { status: intent.status, revision: intent.revision, intent: clone(intent) };
    },

    async get({ tenant_id, project_id, operation_id }) {
      const intent = intents.get(JSON.stringify([tenant_id, project_id, operation_id]));
      return intent ? clone(intent) : null;
    },

    async listNonTerminal({ limit = 50 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new TypeError("Consumer recovery batch limit must be between 1 and 100.");
      }
      return [...intents.values()]
        .filter(intent => !TERMINAL.has(intent.status))
        .sort((left, right) =>
          left.tenant_id.localeCompare(right.tenant_id) ||
          left.project_id.localeCompare(right.project_id) ||
          left.operation_id.localeCompare(right.operation_id)
        )
        .slice(0, limit)
        .map(clone);
    }
  };

  return Object.freeze({ consumer });
}
