export function registryTerminalReceiptPayload(receipt) {
  return {
    receiptVersion: receipt.receiptVersion,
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
    registryAdmissionProof: receipt.registryAdmissionProof,
  };
}
