import assert from "node:assert/strict";
import test from "node:test";

import { createInMemoryConsumerIntentStore } from "./helpers/consumer-intent-fake.js";
import { registerConsumerIntentContractSuite } from "./helpers/consumer-intent-contract-suite.js";

const intent = (overrides = {}) => ({
  tenant_id: "tenant-a",
  project_id: "project-a",
  operation_id: "operation-001",
  request_digest: "a".repeat(64),
  authority_id: "replay-registry",
  bootstrap_root_key_id: "root-key-01",
  bootstrap_root_digest: "b".repeat(64),
  expected_witness_sequence: 0,
  expected_witness_event_hash: "0".repeat(64),
  event_envelope_digest: "c".repeat(64),
  policy_keyset_version: "keyset-v1",
  created_at: "2027-01-02T00:00:00.000Z",
  expires_at: "2027-01-02T01:00:00.000Z",
  ...overrides
});

test("Consumer intent fake is explicitly an in-memory L0 test provider", () => {
  const store = createInMemoryConsumerIntentStore();
  assert.equal(typeof store.consumer.prepare, "function");
  assert.equal(typeof store.consumer.advance, "function");
  assert.equal(typeof store.consumer.listNonTerminal, "function");
});

registerConsumerIntentContractSuite({
  test,
  createConsumer: createInMemoryConsumerIntentStore,
  createIntent: intent
});
