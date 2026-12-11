import assert from "node:assert/strict";
import test from "node:test";

import registryClaimBridge from "../platform-registry-claim-bridge/worker.js";

test("scheduled Registry Claim Bridge invokes only the Ledger-owned batch API", async () => {
  const calls = [];
  const ledger = {
    async runRegistryClaimBridgeBatch(input) {
      calls.push(input);
      return { found: true, claimed: 2, rejected: 0, cursorAdvanced: true };
    },
  };
  const result = await registryClaimBridge.scheduled(
    { scheduledTime: 1 },
    {
      ORCHESTRATOR_LEDGER: {
        idFromName(name) {
          assert.equal(name, "platform-task-admission-global-v1");
          return name;
        },
        get(name) {
          assert.equal(name, "platform-task-admission-global-v1");
          return ledger;
        },
      },
    },
  );
  assert.deepEqual(calls, [{ limit: 100, leaseMs: 120000 }]);
  assert.equal(result.claimed, 2);
});

test("scheduled Registry Claim Bridge fails closed without the Ledger binding", async () => {
  await assert.rejects(
    () => registryClaimBridge.scheduled({ scheduledTime: 1 }, {}),
    /OrchestratorLedger binding is unavailable/,
  );
});

test("scheduled Registry Claim Bridge surfaces rejected candidates without advancing silently", async () => {
  const ledger = {
    async runRegistryClaimBridgeBatch() {
      return { found: true, claimed: 1, rejected: 1, cursorAdvanced: false };
    },
  };
  await assert.rejects(
    () => registryClaimBridge.scheduled(
      { scheduledTime: 1 },
      { ORCHESTRATOR_LEDGER: { idFromName: name => name, get: () => ledger } },
    ),
    /contains rejected candidates/,
  );
});
