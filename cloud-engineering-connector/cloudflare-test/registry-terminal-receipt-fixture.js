import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import { createOrchestratorRegistryTerminalReceiptAssertion } from "../identity/orchestrator-registry-terminal-receipt.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

async function sha256Text(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function makeSignedRegistryTerminalReceiptFixture(rootInput = {}, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const root = {
    tenant_id: rootInput.tenant_id ?? "tenant-permit-001",
    environment: rootInput.environment ?? "staging",
    operation_id: rootInput.operation_id ?? "op-" + "f".repeat(64),
    operation_type: rootInput.operation_type ?? "execution_start",
    scheduler_namespace: rootInput.scheduler_namespace ?? "scheduler-default",
    scheduled_window: rootInput.scheduled_window ?? "window-001",
    project_id: rootInput.project_id ?? "project-001",
    task_id: rootInput.task_id ?? "task-001",
    attempt_number: rootInput.attempt_number ?? 1,
    request_digest: rootInput.request_digest ?? "d".repeat(64),
  };
  const tenantId = root.tenant_id;
  const version = options.version ?? 3;
  const updatedAt = options.updatedAt ?? nowMs + 1000;
  const admissionId = options.admissionId ?? "admission-" + root.task_id;
  const linkage = {
    admissionId,
    attemptNumber: root.attempt_number,
    claimAssertionJti: "claim-jti-" + root.task_id,
    claimGeneration: 1,
    claimLeaseUntil: nowMs + 120_000,
    claimPrincipal: "orchestrator-ledger",
    claimRequestId: "claim-" + root.task_id,
    environment: root.environment,
    linkageVersion: 1,
    operationId: root.operation_id,
    outboxId: "outbox-" + root.task_id,
    projectId: root.project_id,
    registryAcceptanceReceiptDigest: "b".repeat(64),
    registryOperationDigest: root.request_digest,
    taskId: root.task_id,
    tenantId,
  };
  const registryLinkageDigest = await sha256Canonical(linkage);

  const reservationPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const reservationPrivateExport = await crypto.subtle.exportKey("jwk", reservationPair.privateKey);
  const reservationPublicExport = await crypto.subtle.exportKey("jwk", reservationPair.publicKey);
  const reservationPrivateJwk = {
    kty: "OKP", crv: "Ed25519", x: reservationPrivateExport.x, d: reservationPrivateExport.d,
    ext: true, key_ops: ["sign"],
  };
  const reservationPublicJwk = {
    kty: "OKP", crv: "Ed25519", x: reservationPublicExport.x,
    ext: true, key_ops: ["verify"],
  };
  const reservationKeyId = "registry-key-1";
  const reservationAssertionJti = "reservation-jti-" + root.task_id;
  const reservationClaims = {
    v: 1,
    iss: "platform-admission-directory-signer",
    aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer",
    operation: "reserveRegistryAdmission",
    admissionId: linkage.admissionId,
    attemptNumber: linkage.attemptNumber,
    claimAssertionJti: linkage.claimAssertionJti,
    claimGeneration: linkage.claimGeneration,
    claimLeaseUntil: linkage.claimLeaseUntil,
    claimPrincipal: linkage.claimPrincipal,
    claimRequestId: linkage.claimRequestId,
    environment: linkage.environment,
    operationId: linkage.operationId,
    outboxId: linkage.outboxId,
    projectId: linkage.projectId,
    registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
    registryLinkageDigest,
    registryOperationDigest: linkage.registryOperationDigest,
    taskId: linkage.taskId,
    tenantId: linkage.tenantId,
    jti: reservationAssertionJti,
    iat: nowSeconds,
    exp: nowSeconds + 30,
  };
  const reservationAssertion = await createRegistryAdmissionReservationAssertion(
    reservationPrivateJwk, reservationKeyId, reservationClaims,
  );
  const reservationAssertionDigest = await sha256Text(reservationAssertion);
  const proof = {
    ...linkage,
    registryLinkageDigest,
    reservationAssertion,
    reservationAssertionDigest,
    reservationAssertionJti,
    reservationKeyId,
    reservedAt: nowMs,
  };

  const completionReview = {
    reviewRequestId: "review-request-" + root.task_id,
    completionReviewReceiptId: "completion-review-receipt-" + root.task_id,
    reviewOutcome: "SUPPORTED",
    reviewReportDigest: "e".repeat(64),
    reviewerId: "reviewer-1",
    reviewerJti: "reviewer-jti-" + root.task_id,
    reviewerKeyId: "reviewer-key-1",
    reviewerRole: "reviewer",
    reviewerOperation: "submitCompletionReview",
    reviewerIssuedAt: nowSeconds,
    reviewerExpiresAt: nowSeconds + 60,
    reviewerConsumedAt: nowSeconds + 20,
    reviewerAssertionDigest: "f".repeat(64),
    reviewerLeaseGeneration: 1,
    commitSha: "1".repeat(40),
    evidenceDigest: "2".repeat(64),
    policyVersion: "policy-v1",
    provisionalCompletionAuthorized: false,
    provisionalCompletionPolicyVersion: "",
    taskVersionBefore: version - 1,
    taskVersionAfter: version,
    reviewReceiptCreatedAt: updatedAt,
  };
  const taskReceipt = {
    found: true,
    valid: true,
    terminal: true,
    receiptVersion: 2,
    taskId: root.task_id,
    tenantId,
    projectId: root.project_id,
    state: "COMPLETED",
    version,
    updatedAt,
    admissionId,
    admissionJti: "admission-jti-" + root.task_id,
    taskDigest: "a".repeat(64),
    grantDigest: "c".repeat(64),
    completionReview,
  };
  const taskReceiptPayload = {
    receiptVersion: 2,
    taskId: taskReceipt.taskId,
    tenantId: taskReceipt.tenantId,
    projectId: taskReceipt.projectId,
    state: taskReceipt.state,
    version: taskReceipt.version,
    updatedAt: taskReceipt.updatedAt,
    admissionId: taskReceipt.admissionId,
    admissionJti: taskReceipt.admissionJti,
    taskDigest: taskReceipt.taskDigest,
    grantDigest: taskReceipt.grantDigest,
    completionReview,
  };
  taskReceipt.receiptDigest = await sha256Canonical(taskReceiptPayload);

  const registryReceiptPayload = {
    receiptVersion: 1,
    taskReceiptVersion: 2,
    taskReceiptDigest: taskReceipt.receiptDigest,
    taskReceipt,
    registryAdmissionProof: proof,
    taskId: taskReceipt.taskId,
    tenantId: taskReceipt.tenantId,
    projectId: taskReceipt.projectId,
    environment: proof.environment,
    admissionId: proof.admissionId,
    operationId: proof.operationId,
    outboxId: proof.outboxId,
    attemptNumber: proof.attemptNumber,
    registryOperationDigest: proof.registryOperationDigest,
    registryLinkageDigest: proof.registryLinkageDigest,
    registryAcceptanceReceiptDigest: proof.registryAcceptanceReceiptDigest,
    claimRequestId: proof.claimRequestId,
    claimPrincipal: proof.claimPrincipal,
    claimGeneration: proof.claimGeneration,
    claimAssertionJti: proof.claimAssertionJti,
    claimLeaseUntil: proof.claimLeaseUntil,
    terminalState: taskReceipt.state,
    taskVersion: taskReceipt.version,
    taskUpdatedAt: taskReceipt.updatedAt,
    completionReviewReceiptId: completionReview.completionReviewReceiptId,
    completionReviewDigest: completionReview.reviewReportDigest,
    reservationAssertionDigest: proof.reservationAssertionDigest,
  };
  const receiptDigest = await sha256Canonical(registryReceiptPayload);
  const receiptId = "ort-" + receiptDigest;
  const jti = "ort-jti-" + receiptDigest.slice(0, 40);
  const issuedAt = nowSeconds;
  const expiresAt = issuedAt + 120;

  const ledgerPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const ledgerPrivateExport = await crypto.subtle.exportKey("jwk", ledgerPair.privateKey);
  const ledgerPublicExport = await crypto.subtle.exportKey("jwk", ledgerPair.publicKey);
  const ledgerPrivateJwk = {
    kty: "OKP", crv: "Ed25519", x: ledgerPrivateExport.x, d: ledgerPrivateExport.d,
    ext: true, key_ops: ["sign"],
  };
  const ledgerPublicJwk = {
    kty: "OKP", crv: "Ed25519", x: ledgerPublicExport.x,
    ext: true, key_ops: ["verify"],
  };
  const ledgerKeyId = "ledger-terminal-key-1";
  const claims = {
    v: 1,
    iss: "orchestrator-ledger",
    aud: "tenant-directory",
    sub: "service:orchestrator-ledger",
    operation: "registryTerminalReceipt",
    receiptDigest,
    taskReceiptDigest: taskReceipt.receiptDigest,
    tenantId,
    projectId: root.project_id,
    taskId: root.task_id,
    environment: proof.environment,
    admissionId: proof.admissionId,
    operationId: proof.operationId,
    outboxId: proof.outboxId,
    attemptNumber: proof.attemptNumber,
    registryOperationDigest: proof.registryOperationDigest,
    registryLinkageDigest: proof.registryLinkageDigest,
    registryAcceptanceReceiptDigest: proof.registryAcceptanceReceiptDigest,
    claimRequestId: proof.claimRequestId,
    claimPrincipal: proof.claimPrincipal,
    claimGeneration: proof.claimGeneration,
    claimAssertionJti: proof.claimAssertionJti,
    claimLeaseUntil: proof.claimLeaseUntil,
    terminalState: taskReceipt.state,
    taskVersion: taskReceipt.version,
    taskUpdatedAt: taskReceipt.updatedAt,
    completionReviewDigest: completionReview.reviewReportDigest,
    reservationAssertionDigest: proof.reservationAssertionDigest,
    jti,
    iat: issuedAt,
    exp: expiresAt,
  };
  const assertion = await createOrchestratorRegistryTerminalReceiptAssertion(
    ledgerPrivateJwk, ledgerKeyId, claims,
  );
  const assertionDigest = await sha256Canonical({ assertion });
  const receipt = {
    found: true,
    valid: true,
    integrityValid: true,
    signatureVerified: false,
    terminal: true,
    receiptVersion: 1,
    taskReceiptVersion: 2,
    receiptId,
    receiptDigest,
    assertion,
    assertionDigest,
    keyId: ledgerKeyId,
    jti,
    issuedAt,
    expiresAt,
    recordedAt: nowMs,
    taskReceiptDigest: taskReceipt.receiptDigest,
    ...registryReceiptPayload,
  };
  return {
    receipt,
    root,
    tenantId,
    proof,
    verification: {
      reservationPublicKeys: { [reservationKeyId]: reservationPublicJwk },
      reservationKeyStatus: { [reservationKeyId]: { status: "active" } },
      ledgerTerminalPublicKeys: { [ledgerKeyId]: ledgerPublicJwk },
      ledgerTerminalKeyStatus: { [ledgerKeyId]: { status: "active" } },
    },
  };
}
