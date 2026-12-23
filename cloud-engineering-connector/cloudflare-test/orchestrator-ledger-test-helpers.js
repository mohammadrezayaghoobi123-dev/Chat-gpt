import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
} from "../orchestrator-worker-identity.js";

export function createLedgerWorkerAssertion(keySet, activeKid, expected) {
  if (expected.operation === "renewLease" || expected.operation === "claimTask") {
    return createOrchestratorWorkerAssertion(keySet, activeKid, {
      ...expected,
      subject: "orchestrator-runtime",
    });
  }
  return createAgentWorkerAssertion(keySet, activeKid, expected);
}
