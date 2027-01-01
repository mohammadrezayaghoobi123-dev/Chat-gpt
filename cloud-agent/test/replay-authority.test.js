import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTHORITY_ERROR_CODES,
  ReplayAuthorityError,
  assertAnchorAuthority,
  assertWitnessAuthority
} from "../src/replay-authority.js";
import { registerReplayAuthorityContractSuite } from "./helpers/replay-authority-contract-suite.js";
import { createInMemoryAuthorities } from "./helpers/replay-authority-fakes.js";

const identity = "replay-registry-v1:issuer/repo/123/456/1";
const request = (overrides = {}) => ({
  operation_id: "operation-001",
  request_hash: "a".repeat(64),
  identity_key: identity,
  record_sha256: "b".repeat(64),
  namespace: "staging",
  shard_map_version: "v1",
  shard_id: "shard-07",
  expected_sequence: 0,
  expected_event_hash: "0".repeat(64),
  ...overrides
});

test("authority adapters fail closed when a required protocol method is absent", () => {
  assert.throws(() => assertWitnessAuthority({ append() {} }), error =>
    error instanceof ReplayAuthorityError &&
    error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER
  );
  assert.throws(() => assertAnchorAuthority({ append() {} }), error =>
    error instanceof ReplayAuthorityError &&
    error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER
  );
  assert.throws(() => assertWitnessAuthority({
    append() {}, lookupByOperation() {}, getHead() {}, readEvents() {}
  }), error => error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER);
});

test("authority errors expose stable codes and retryability without leaking provider details", () => {
  const error = new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness unavailable", {
    retryable: true
  });
  assert.equal(error.code, "AUTHORITY_UNAVAILABLE");
  assert.equal(error.retryable, true);
  assert.equal(error.name, "ReplayAuthorityError");
});

registerReplayAuthorityContractSuite({
  test,
  createAuthorities: createInMemoryAuthorities,
  createRequest: request
});
