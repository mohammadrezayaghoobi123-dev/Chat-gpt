export function registryTerminalReceiptPayload(receipt, {
  receiptVersion = receipt.receiptVersion ?? 3,
  registryAdmissionProof = receipt.registryAdmissionProof,
} = {}) {
  const payload = {
    receiptVersion,
    taskId: receipt.taskId,
    tenantId: receipt.tenantId,
    projectId: receipt.projectId,
    state: receipt.state,
    version: receipt.version,
    updatedAt: receipt.updatedAt,
    admissionId: receipt.admissionId,
    admissionJti: receipt.admissionJti,
    taskDigest: receipt.taskDigest,
    grantDigest: receipt.grantDigest,
    completionReview: receipt.completionReview,
  };
  if (receiptVersion === 3) payload.registryAdmissionProof = registryAdmissionProof;
  return payload;
}

export async function recomputeRegistryTerminalReceiptDigest(receipt, sha256Canonical) {
  receipt.receiptDigest = await sha256Canonical(registryTerminalReceiptPayload(receipt));
  return receipt;
}
