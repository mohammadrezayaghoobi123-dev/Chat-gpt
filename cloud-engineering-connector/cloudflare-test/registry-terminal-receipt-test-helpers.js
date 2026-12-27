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

export function makeCompletionReview(overrides = {}) {
  return {
    reviewRequestId: "review-request-001",
    completionReviewReceiptId: "review-receipt-001",
    reviewOutcome: "SUPPORTED",
    reviewReportDigest: "c".repeat(64),
    reviewerId: "reviewer-001",
    reviewerJti: "review-jti-001",
    reviewerKeyId: "reviewer-key-001",
    reviewerRole: "reviewer",
    reviewerOperation: "submitCompletionReview",
    reviewerIssuedAt: 100,
    reviewerExpiresAt: 145,
    reviewerConsumedAt: 110,
    reviewerAssertionDigest: "d".repeat(64),
    reviewerLeaseGeneration: 1,
    commitSha: "f".repeat(40),
    evidenceDigest: "e".repeat(64),
    policyVersion: "completion-policy-v1",
    provisionalCompletionAuthorized: false,
    provisionalCompletionPolicyVersion: "",
    taskVersionBefore: 2,
    taskVersionAfter: 3,
    reviewReceiptCreatedAt: 123456,
    ...overrides,
  };
}

export async function recomputeRegistryTerminalReceiptDigest(receipt, sha256Canonical) {
  receipt.receiptDigest = await sha256Canonical(registryTerminalReceiptPayload(receipt));
  return receipt;
}
