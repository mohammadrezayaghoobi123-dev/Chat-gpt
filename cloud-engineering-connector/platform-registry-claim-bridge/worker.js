export default {
  async scheduled(_controller, env) {
    const binding = env?.ORCHESTRATOR_LEDGER;
    if (!binding || typeof binding.idFromName !== "function" ||
        typeof binding.get !== "function") {
      throw new Error("OrchestratorLedger binding is unavailable.");
    }
    const ledger = binding.get(binding.idFromName("platform-task-admission-global-v1"));
    if (typeof ledger.runRegistryClaimBridgeBatch !== "function") {
      throw new Error("Ledger-owned Registry Claim Bridge batch method is unavailable.");
    }
    const result = await ledger.runRegistryClaimBridgeBatch({
      limit: 100,
      leaseMs: 120000,
    });
    if (!result || result.found !== true) {
      throw new Error("Registry Claim Bridge batch could not be completed.");
    }
    if (result.rejected > 0) {
      throw new Error("Registry Claim Bridge batch contains rejected candidates.");
    }
    if (result.cursorPersisted === false) {
      throw new Error("Registry Claim Bridge scan cursor could not be persisted.");
    }
    return result;
  },
};
