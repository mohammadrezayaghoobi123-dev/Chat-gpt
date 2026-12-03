function reject() {
  return Object.assign(new Error("Execution Start Permit rejected."), {
    code: "EXECUTION_START_PERMIT_INVALID",
  });
}

/**
 * Verify a TenantDirectory-signed, tenant-scoped, one-time execution permit.
 * The Ledger must resolve publicKeySet through its authenticated Directory
 * binding; this input must never come from the task caller or permit payload.
 */
export async function verifyExecutionStartPermit(_publicKeySet, _permit, _expected) {
  throw reject();
}
