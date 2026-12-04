import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-review-submit";
const PROJECT_ID = "project-review-submit";
const WORKER_ID = "executor-review-submit";
const REVIEWER_ID = "isolated-reviewer-submit";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function signReviewer(privateKey, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `r1.reviewer-key-1.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signedInput),
  ));
  return `${signedInput}.${encodeBase64Url(signature)}`;
}

async function workerAssertion(operation, taskId, now, extra = {}) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    nowMs: now,
    ...extra,
  });
}

async function createReviewContext(instance, suffix) {
  instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v1";
  const now = Date.now();
  const taskId = `review-submit-task-${suffix}`;
  const reviewRequestId = `review-submit-request-${suffix}`;
  const task = {
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: WORKER_ID,
    agentRound: 0,
    commitSha: "f".repeat(40),
  };
  const created = await createTaskWithAdmission(instance, {
    task,
    idempotencyKey: `review-submit-admission-${suffix}`,
    inputHash: "a".repeat(64),
    now,
    workerKeySet: KEY_SET,
    provisionExecutionStart: true,
  });
  expect(created.created).toBe(true);

  const claimOperationId = `review-submit-execution-${suffix}`;
  const execution = await instance.claimTask({
    workerId: WORKER_ID,
    workerAssertion: await workerAssertion("claimTask", taskId, now + 1, { claimOperationId }),
    claimOperationId,
    leaseMs: 30_000,
    now: now + 1,
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
  });
  expect(execution.claimed).toBe(true);

  let current = execution.task;
  for (const [index, nextState] of ["RUNNING", "VERIFYING"].entries()) {
    const changed = await instance.transitionTask({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      expectedVersion: current.version, expectedState: current.state, nextState,
      actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
      evidence: {}, now: now + index + 2, workerId: WORKER_ID,
      workerAssertion: await workerAssertion("transitionTask", taskId, now + index + 2),
      leaseGeneration: execution.leaseGeneration,
    });
    expect(changed.updated).toBe(true);
    current = changed.task;
  }

  const started = await instance.beginCompletionReview({
    taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
    expectedVersion: current.version, workerId: WORKER_ID,
    workerAssertion: await workerAssertion("beginCompletionReview", taskId, now + 4),
    leaseGeneration: execution.leaseGeneration,
    reviewRequestId,
    evidenceDigest: "b".repeat(64),
    policyVersion: "completion-policy-v1",
    now: now + 4,
  });
  expect(started.started).toBe(true);
  const request = instance.ctx.storage.sql.exec(
    "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
    reviewRequestId,
  ).one();

  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const nowSeconds = Math.floor(Date.now() / 1000);
  const publicKey = encodeBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
  );
  instance.env.COMPLETION_REVIEWER_PUBLIC_KEYS = canonicalJson({
    "reviewer-key-1": {
      notAfter: nowSeconds + 3600,
      notBefore: nowSeconds - 60,
      publicKey,
      purpose: "completion-review",
      reviewerId: REVIEWER_ID,
      status: "ACTIVE",
    },
  });
  const claimClaims = {
    aud: "orchestrator-ledger",
    challengeNonce: request.challenge_nonce,
    commitSha: request.commit_sha,
    evidenceDigest: request.evidence_digest,
    exp: nowSeconds + 45,
    executorId: request.executor_id,
    iat: nowSeconds,
    iss: "master-brain-reviewer",
    jti: `review-submit-claim-${suffix}-0123456789`,
    leaseGeneration: 0,
    op: "claimCompletionReview",
    policyVersion: request.policy_version,
    projectId: request.project_id,
    reviewRequestId,
    role: "reviewer",
    sub: REVIEWER_ID,
    taskId: request.task_id,
    taskVersion: request.task_version,
    tenantId: request.tenant_id,
    v: 1,
  };
  const claimed = await instance.claimCompletionReview({
    reviewRequestId,
    reviewerId: REVIEWER_ID,
    reviewerAssertion: await signReviewer(keyPair.privateKey, claimClaims),
    now: Date.now(),
  });
  expect(claimed).toMatchObject({
    claimed: true,
    replay: false,
    reviewerId: REVIEWER_ID,
    reviewRequestId,
    taskId,
    leaseGeneration: 1,
  });
  return { keyPair, request, taskId, reviewRequestId, now };
}

const supportedReport = {
  outcome: "SUPPORTED",
  acceptance: {
    passed: true,
    criteria: [{ criterionId: "contract-integrity", passed: true }],
  },
  counterEvidence: [{ examined: true, finding: "No disconfirming evidence in the reviewed set." }],
  alternatives: [{ hypothesis: "Alternative execution path", disposition: "tested and rejected" }],
  falsificationConditions: [{ condition: "A conflicting signed receipt exists", test: "receipt uniqueness check" }],
  distinguishingTests: [{ test: "Exact Task/request/commit binding", result: "passed" }],
};

async function submissionAssertion(context, report, jti) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const claims = {
    aud: "orchestrator-ledger",
    challengeNonce: context.request.challenge_nonce,
    commitSha: context.request.commit_sha,
    evidenceDigest: context.request.evidence_digest,
    exp: nowSeconds + 45,
    executorId: context.request.executor_id,
    iat: nowSeconds,
    iss: "master-brain-reviewer",
    jti,
    leaseGeneration: 1,
    op: "submitCompletionReview",
    policyVersion: context.request.policy_version,
    projectId: context.request.project_id,
    reviewOutcome: report.outcome,
    reviewReportDigest: await sha256Canonical(report),
    reviewRequestId: context.reviewRequestId,
    role: "reviewer",
    sub: REVIEWER_ID,
    taskId: context.request.task_id,
    taskVersion: context.request.task_version,
    tenantId: context.request.tenant_id,
    v: 1,
  };
  return signReviewer(context.keyPair.privateKey, claims);
}

describe("OrchestratorLedger atomic completion review submission", () => {
  it("exposes a dedicated receiver-side submission boundary", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-boundary"),
    );
    await runInDurableObject(ledger, async instance => {
      expect(typeof instance.submitCompletionReview).toBe("function");
    });
  });

  it("accepts a distinct signed SUPPORTED report and atomically completes Task with an immutable receipt", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-supported"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "supported");
      const reviewerAssertion = await submissionAssertion(
        context, supportedReport, "review-submit-supported-0123456789",
      );
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });

      expect(result).toMatchObject({
        submitted: true,
        replay: false,
        outcome: "SUPPORTED",
        task: { taskId: context.taskId, state: "COMPLETED" },
        reviewReceipt: {
          reviewRequestId: context.reviewRequestId,
          reviewerId: REVIEWER_ID,
          leaseGeneration: 1,
          outcome: "SUPPORTED",
        },
      });
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe("ACCEPTED");
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual({ reviewer_id: null, lease_generation: 2, lease_until: 0 });
      expect(sql.exec(
        "SELECT review_outcome, review_report_digest, reviewer_id, lease_generation FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toMatchObject({
        review_outcome: "SUPPORTED",
        review_report_digest: await sha256Canonical(supportedReport),
        reviewer_id: REVIEWER_ID,
        lease_generation: 1,
      });
      expect(sql.exec(
        "SELECT event_type, status FROM orchestrator_outbox_events WHERE event_id = ?",
        result.reviewReceipt.receiptId,
      ).one()).toEqual({ event_type: "TASK_REVIEW_SUBMITTED", status: "PENDING" });
      expect(sql.exec(
        "SELECT operation FROM orchestrator_consumed_assertions WHERE jti = ?",
        "review-submit-supported-0123456789",
      ).one().operation).toBe("submitCompletionReview");
      expect(() => sql.exec(
        "UPDATE orchestrator_completion_review_receipts SET review_outcome = 'REJECTED' WHERE receipt_id = ?",
        result.reviewReceipt.receiptId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        result.reviewReceipt.receiptId,
      )).toThrow();
    });
  });
});
