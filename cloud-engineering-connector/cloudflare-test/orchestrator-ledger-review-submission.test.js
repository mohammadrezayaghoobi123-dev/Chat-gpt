import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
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

async function signCompletionEvidence(privateKey, kid, claims) {
  const signedClaims = { v: 1, ...claims };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(signedClaims)));
  const signedInput = `v1.${kid}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signedInput),
  ));
  return { ...claims, signature: `${signedInput}.${encodeBase64Url(signature)}` };
}

async function submitReview(instance, context, input) {
  const { omitCompletionEvidence, completionEvidence: suppliedEvidence, ...submission } = input;
  return instance.submitCompletionReview({
    ...submission,
    ...(omitCompletionEvidence ? {} : { completionEvidence: suppliedEvidence ?? context.completionEvidence }),
  });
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

async function createReviewContext(instance, suffix, { provisionReviewer = true } = {}) {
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
    acceptanceContract: {
      version: "acceptance-v1",
      criteria: [{ criterionId: "verify-commit-provenance" }],
    },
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
    expect(changed).toMatchObject({ updated: true });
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
  const evidenceKeyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const evidencePublicKey = encodeBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", evidenceKeyPair.publicKey)),
  );
  instance.env.COMPLETION_EVIDENCE_PUBLIC_KEYS = canonicalJson({
    "completion-key-1": { issuer: "completion-evidence-authority", publicKey: evidencePublicKey },
  });
  instance.env.COMPLETION_EVIDENCE_TRUSTED_ISSUERS = JSON.stringify(["completion-evidence-authority"]);
  const evidenceClaims = {
    purpose: "completion-evidence",
    audience: "orchestrator-ledger-completion-review",
    tenantId: request.tenant_id,
    projectId: request.project_id,
    taskId: request.task_id,
    reviewRequestId,
    evidenceId: `evidence-${suffix}`,
    source: { locator: `https://evidence.example/${suffix}`, contentDigest: request.evidence_digest },
    issuer: "completion-evidence-authority",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 120_000,
  };
  const completionEvidence = await signCompletionEvidence(evidenceKeyPair.privateKey, "completion-key-1", evidenceClaims);
  const claimAssertion = await signReviewer(keyPair.privateKey, claimClaims);
  const claimed = await instance.claimCompletionReview({
    reviewRequestId,
    reviewerId: REVIEWER_ID,
    reviewerAssertion: claimAssertion,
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

  if (provisionReviewer) {
    const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, TENANT_ID);
    const reviewerMembership = await directory.membershipStore.getActiveMembership({
      tenantId: TENANT_ID,
      principalId: REVIEWER_ID,
    });
    if (!reviewerMembership) {
      const persistedMembership = await runInDurableObject(
        env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID)),
        instance => instance.ctx.storage.sql.exec(
          "SELECT membership_id, version FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
          TENANT_ID, REVIEWER_ID,
        ).toArray()[0] ?? null,
      );
      const membershipTarget = {
        principalId: REVIEWER_ID,
        membershipId: "membership-" + REVIEWER_ID,
        role: "tenant-reviewer",
        status: "active",
        expectedVersion: persistedMembership?.version ?? 0,
      };
      if (persistedMembership && persistedMembership.membership_id !== membershipTarget.membershipId) {
        throw new Error("Reviewer membership fixture cannot rebind an existing membership ID.");
      }
      const membershipNow = now + 5;
      await directory.provisioningStore.upsertMembership({
        assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
          subject: "tenant-directory-provisioner",
          operation: "upsertMembership",
          tenantId: TENANT_ID,
          projectId: null,
          nowMs: membershipNow,
          target: membershipTarget,
        }),
        tenantId: TENANT_ID,
        ...membershipTarget,
        now: membershipNow,
      });
    }
    const existingPolicy = await runInDurableObject(
      env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID)),
      instance => instance.ctx.storage.sql.exec(
        "SELECT version, status FROM tenant_project_policy_rules WHERE tenant_id = ? AND project_id = ? AND principal_id = ? AND action = ? AND resource_digest = '*'",
        TENANT_ID, PROJECT_ID, REVIEWER_ID, "completion.review",
      ).toArray()[0] ?? null,
    );
    if (!existingPolicy || existingPolicy.status !== "active") {
      const policyTarget = {
        projectId: PROJECT_ID,
        principalId: REVIEWER_ID,
        action: "completion.review",
        resourceDigest: "*",
        effect: "allow",
        policyVersion: "completion-review-test-v1",
        status: "active",
        expectedVersion: existingPolicy?.version ?? 0,
      };
      const policyNow = now + 6;
      await directory.provisioningStore.upsertProjectPolicy({
        assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
          subject: "tenant-directory-provisioner",
          operation: "upsertProjectPolicy",
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          nowMs: policyNow,
          target: policyTarget,
        }),
        tenantId: TENANT_ID,
        ...policyTarget,
        now: policyNow,
      });
    }
  }

  return { keyPair, evidenceKeyPair, request, taskId, reviewRequestId, claimAssertion, completionEvidence, now };
}

const supportedReport = {
  outcome: "SUPPORTED",
  acceptance: {
    contractVersion: "acceptance-v1",
    passed: true,
    criteria: [{ criterionId: "verify-commit-provenance", passed: true }],
  },
  counterEvidence: [{ examined: true, finding: "No disconfirming evidence in the reviewed set." }],
  alternatives: [{ hypothesis: "Alternative execution path", disposition: "tested and rejected" }],
  falsificationConditions: [{ condition: "A conflicting signed receipt exists", test: "receipt uniqueness check" }],
  distinguishingTests: [{ test: "Exact Task/request/commit binding", result: "passed" }],
};

async function submissionAssertion(context, report, jti, leaseGeneration = 1, overrides = {}) {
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
    leaseGeneration,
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
    ...overrides,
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
      const result = await submitReview(instance, context, {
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
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_completion_review_receipts " +
          "SELECT * FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        result.reviewReceipt.receiptId,
      )).toThrow();
    });
  });

  it.each([
    ["UNKNOWN", "REVIEW_PENDING", "IN_PROGRESS"],
    ["DISPUTED", "DISPUTED", "DISPUTED"],
    ["REJECTED", "BLOCKED", "REJECTED"],
  ])("records %s without treating it as successful completion", async (outcome, taskState, requestStatus) => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-" + outcome.toLowerCase()),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, outcome.toLowerCase());
      const report = { ...supportedReport, outcome };
      const jti = "review-submit-" + outcome.toLowerCase() + "-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        reviewReport: report,
        now: Date.now(),
      });
      expect(result.submitted).toBe(true);
      expect(result.task.state).toBe(taskState);
      expect(result.task.state).not.toBe("COMPLETED");
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe(requestStatus);
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual({ reviewer_id: null, lease_generation: 2, lease_until: 0 });
      expect(sql.exec(
        "SELECT review_outcome FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().review_outcome).toBe(outcome);
    });
  });

  it("keeps PROVISIONALLY_SUPPORTED provisional without an explicit matching policy authorization", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-provisional-denied"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "provisional-denied");
      const report = { ...supportedReport, outcome: "PROVISIONALLY_SUPPORTED" };
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, report, "review-submit-provisional-denied-0123456789",
        ),
        reviewReport: report,
        now: Date.now(),
      });
      expect(result.submitted).toBe(true);
      expect(result.task.state).toBe("REVIEW_PENDING");
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe("IN_PROGRESS");
    });
  });

  it("allows PROVISIONALLY_SUPPORTED completion only with explicit permission for the exact policy version", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-provisional-allowed"),
    );
    await runInDurableObject(ledger, async instance => {
      instance.env.COMPLETION_REVIEW_ALLOW_PROVISIONAL_COMPLETION = "true";
      instance.env.COMPLETION_REVIEW_PROVISIONAL_POLICY_VERSION = "completion-policy-v1";
      const context = await createReviewContext(instance, "provisional-allowed");
      const report = { ...supportedReport, outcome: "PROVISIONALLY_SUPPORTED" };
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, report, "review-submit-provisional-allowed-0123456789",
        ),
        reviewReport: report,
        now: Date.now(),
      });
      expect(result.submitted).toBe(true);
      expect(result.task.state).toBe("COMPLETED");
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe("ACCEPTED");
    });
  });

  it("rejects a stale Reviewer Lease generation without consuming its JTI or changing the Lease", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-stale-generation"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "stale-generation");
      const sql = instance.ctx.storage.sql;
      const leaseBefore = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one();
      const jti = "review-submit-stale-generation-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti, 0),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEW_LEASE_GENERATION_MISMATCH",
      });
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual(leaseBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });

  it("rejects a report whose digest differs from the signed Reviewer attestation", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-report-digest"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "report-digest");
      const jti = "review-submit-report-digest-0123456789";
      const alteredReport = {
        ...supportedReport,
        falsificationConditions: [{ condition: "different", test: "tampered report" }],
      };
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        reviewReport: alteredReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });

  it("rolls back receipt, Task, request, Reviewer Lease, and JTI when Outbox insertion conflicts", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-outbox-rollback"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "outbox-rollback");
      const sql = instance.ctx.storage.sql;
      const leaseBefore = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one();
      const taskBefore = instance.getTask({
        taskId: context.taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      });
      const receiptId = "review-receipt-" + await sha256Canonical({
        reviewRequestId: context.reviewRequestId,
        leaseGeneration: 1,
      });
      sql.exec(
        "INSERT INTO orchestrator_outbox_events " +
          "(event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, " +
          "lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'UNRELATED_EVENT', '{}', 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
        receiptId, "collision-" + receiptId, context.taskId,
        Date.now(), Date.now(), TENANT_ID, PROJECT_ID,
      );
      const jti = "review-submit-outbox-rollback-0123456789";
      await expect(submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        reviewReport: supportedReport,
        now: Date.now(),
      })).rejects.toMatchObject({ code: "OUTBOX_CONFLICT" });

      expect(instance.getTask({
        taskId: context.taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      })).toEqual(taskBefore);
      expect(sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe("IN_PROGRESS");
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual(leaseBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT event_type FROM orchestrator_outbox_events WHERE event_id = ?",
        receiptId,
      ).one().event_type).toBe("UNRELATED_EVENT");
    });
  });

  it("replays the exact signed submission idempotently without creating a second receipt or Outbox event", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-exact-replay"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "exact-replay");
      const jti = "review-submit-exact-replay-0123456789";
      const reviewerAssertion = await submissionAssertion(context, supportedReport, jti);
      const input = {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      };
      const first = await submitReview(instance, context, input);
      const replay = await submitReview(instance, context, input);
      expect(first.submitted).toBe(true);
      expect(replay).toMatchObject({
        submitted: true,
        replay: true,
        outcome: "SUPPORTED",
        task: { state: "COMPLETED" },
      });
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_id = ?",
        first.reviewReceipt.receiptId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(1);
    });
  });



  it("does not accept a claim-purpose assertion as a submission attestation", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-purpose-separation"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "purpose-separation");
      const sql = instance.ctx.storage.sql;
      const leaseBefore = sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one();
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: context.claimAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "AUTHENTICATED_REVIEWER_REQUIRED",
      });
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual(leaseBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT operation FROM orchestrator_consumed_assertions WHERE jti = ?",
        "review-submit-claim-purpose-separation-0123456789",
      ).one().operation).toBe("claimCompletionReview");
    });
  });

  it("rejects a correctly signed submission assertion with a mismatched tenant binding", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-tenant-binding"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "tenant-binding");
      const jti = "review-submit-tenant-binding-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, supportedReport, jti, 1, { tenantId: "tenant-substituted" },
        ),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEWER_ASSERTION_SCOPE_MISMATCH",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });

  it("requires explicit counter-evidence, alternatives, falsification conditions, and distinguishing tests", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-evidence-required"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "evidence-required");
      const report = { ...supportedReport, counterEvidence: [] };
      const jti = "review-submit-evidence-required-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        reviewReport: report,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEW_EVIDENCE_INCOMPLETE",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });

  it("recovers a response-lost submission using a fresh JTI for the same immutable receipt", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-fresh-jti-replay"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "fresh-jti-replay");
      const firstJti = "review-submit-first-jti-replay-0123456789";
      const secondJti = "review-submit-second-jti-replay-0123456789";
      const first = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, firstJti),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      const replay = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, secondJti),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(first.submitted).toBe(true);
      expect(replay).toMatchObject({ submitted: true, replay: true, outcome: "SUPPORTED" });
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT operation FROM orchestrator_consumed_assertions WHERE jti = ?",
        secondJti,
      ).one().operation).toBe("submitCompletionReview");
    });
  });



  it("rejects a review submitted under a policy version that is no longer active", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-stale-policy"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "stale-policy");
      instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v2";
      const jti = "review-submit-stale-policy-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEW_POLICY_VERSION_MISMATCH",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });



  it("rejects empty evidence records even when their section arrays are non-empty", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-empty-evidence-record"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "empty-evidence-record");
      const report = { ...supportedReport, counterEvidence: [{}] };
      const jti = "review-submit-empty-evidence-record-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        reviewReport: report,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "REVIEW_EVIDENCE_INCOMPLETE",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count).toBe(0);
    });
  });



  it("enforces receipt immutability against UPDATE, DELETE, and INSERT OR REPLACE", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-receipt-immutable"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "receipt-immutable");
      const jti = "review-submit-receipt-immutable-0123456789";
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result.submitted).toBe(true);
      const sql = instance.ctx.storage.sql;
      const receiptId = result.reviewReceipt.receiptId;
      const receiptBefore = sql.exec(
        "SELECT * FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        receiptId,
      ).one();

      expect(() => sql.exec(
        "UPDATE orchestrator_completion_review_receipts SET review_outcome = 'UNKNOWN' WHERE receipt_id = ?",
        receiptId,
      )).toThrow();

      expect(() => sql.exec(
        "DELETE FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        receiptId,
      )).toThrow();

      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_completion_review_receipts SELECT * " +
          "FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        receiptId,
      )).toThrow();

      expect(sql.exec(
        "SELECT * FROM orchestrator_completion_review_receipts WHERE receipt_id = ?",
        receiptId,
      ).one()).toEqual(receiptBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(1);
    });
  });


});


  it("rejects Reviewer-invented acceptance criteria without consuming JTI or mutating Ledger state", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-invented-acceptance"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "invented-acceptance");
      const forgedReport = {
        ...supportedReport,
        acceptance: {
          passed: true,
          criteria: [{ criterionId: "trivial-invented-criterion", passed: true }],
        },
      };
      const reviewerAssertion = await submissionAssertion(
        context, forgedReport, "review-submit-invented-acceptance-0123456789",
      );
      const sql = instance.ctx.storage.sql;
      const snapshot = () => ({
        task: sql.exec(
          "SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?",
          context.taskId,
        ).one(),
        request: sql.exec(
          "SELECT status, updated_at FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        lease: sql.exec(
          "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        receipts: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one().count,
        outbox: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_id LIKE 'review-receipt-%' AND task_id = ?",
          context.taskId,
        ).one().count,
        consumed: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
          "review-submit-invented-acceptance-0123456789",
        ).one().count,
      });
      const before = snapshot();
      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: forgedReport,
        now: Date.now(),
      });
      const after = snapshot();
      expect(result).toMatchObject({ submitted: false, reason: "ACCEPTANCE_CONTRACT_MISMATCH" });
      expect(after).toEqual(before);
    });
  });


it("rejects a Task projection whose Acceptance Contract diverges from its admitted immutable record", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-task-contract-divergence"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "task-contract-divergence");
    const sql = instance.ctx.storage.sql;
    const taskRow = sql.exec(
      "SELECT task_json FROM orchestrator_tasks WHERE task_id = ?",
      context.taskId,
    ).one();
    const alteredTask = JSON.parse(taskRow.task_json);
    alteredTask.acceptanceContract.criteria = [
      { criterionId: "reviewer-invented-task-criterion" },
    ];
    sql.exec(
      "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ?",
      JSON.stringify(alteredTask), context.taskId,
    );

    const jti = "review-submit-task-contract-divergence-0123456789";
    const result = await submitReview(instance, context, {
      reviewRequestId: context.reviewRequestId,
      reviewerId: REVIEWER_ID,
      reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
      reviewReport: supportedReport,
      now: Date.now(),
    });
    expect(result).toEqual({
      submitted: false,
      reason: "ACCEPTANCE_CONTRACT_MISMATCH",
    });
    expect(sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
      jti,
    ).one().count).toBe(0);
    expect(sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
      context.reviewRequestId,
    ).one().count).toBe(0);
  });
});


it("rejects completion submission without a separately signed evidence attestation before mutating Ledger state", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-missing-attestation-no-mutation"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "missing-attestation-no-mutation");
    const jti = "review-submit-evidence-required-0123456789";
    const sql = instance.ctx.storage.sql;
    const snapshot = () => ({
      task: sql.exec(
        "SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?",
        context.taskId,
      ).one(),
      request: sql.exec(
        "SELECT status, updated_at FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one(),
      lease: sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one(),
      receipts: sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count,
      outbox: sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_id LIKE 'review-receipt-%' AND task_id = ?",
        context.taskId,
      ).one().count,
      consumed: sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      ).one().count,
    });
    const before = snapshot();
    const result = await submitReview(instance, context, {
      reviewRequestId: context.reviewRequestId,
      reviewerId: REVIEWER_ID,
      reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
      omitCompletionEvidence: true,
      reviewReport: supportedReport,
      now: Date.now(),
    });
    expect(result).toEqual({ submitted: false, reason: "COMPLETION_EVIDENCE_REQUIRED" });
    expect(snapshot()).toEqual(before);
  });
});

it("rejects a correctly signed completion attestation whose source digest differs from the persisted request without mutation", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-evidence-digest-mismatch-no-mutation"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "evidence-digest-mismatch");
    const jti = "review-submit-evidence-digest-mismatch-0123456789";
    const { signature: _signature, ...claims } = context.completionEvidence;
    const wrongEvidence = await signCompletionEvidence(
      context.evidenceKeyPair.privateKey,
      "completion-key-1",
      { ...claims, source: { ...claims.source, contentDigest: "c".repeat(64) } },
    );
    const sql = instance.ctx.storage.sql;
    const snapshot = () => ({
      task: sql.exec("SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?", context.taskId).one(),
      request: sql.exec("SELECT status, updated_at FROM orchestrator_completion_review_requests WHERE review_request_id = ?", context.reviewRequestId).one(),
      lease: sql.exec("SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?", context.reviewRequestId).one(),
      receipts: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?", context.reviewRequestId).one().count,
      outbox: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_id LIKE 'review-receipt-%' AND task_id = ?", context.taskId).one().count,
      consumed: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?", jti).one().count,
    });
    const before = snapshot();
    const result = await submitReview(instance, context, {
      reviewRequestId: context.reviewRequestId,
      reviewerId: REVIEWER_ID,
      reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
      completionEvidence: wrongEvidence,
      reviewReport: supportedReport,
      now: Date.now(),
    });
    expect(result).toEqual({ submitted: false, reason: "COMPLETION_EVIDENCE_DIGEST_MISMATCH" });
    expect(snapshot()).toEqual(before);
  });

  });

  it("rejects a cryptographically valid reviewer with no Tenant membership and performs no mutation", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-missing-tenant-membership"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "tenant-auth-missing", { provisionReviewer: false });
      const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, TENANT_ID);
      const existingMembership = await directory.membershipStore.getActiveMembership({
        tenantId: TENANT_ID,
        principalId: REVIEWER_ID,
      });
      if (existingMembership) {
        const revokeNow = Date.now();
        const revokeTarget = { principalId: REVIEWER_ID, expectedVersion: existingMembership.version };
        await directory.provisioningStore.revokeMembership({
          assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
            subject: "tenant-directory-provisioner",
            operation: "revokeMembership",
            tenantId: TENANT_ID,
            projectId: null,
            nowMs: revokeNow,
            target: revokeTarget,
          }),
          tenantId: TENANT_ID,
          ...revokeTarget,
          now: revokeNow,
        });
      }
      const jti = "review-submit-tenant-auth-missing-0123456789";
      const reviewerAssertion = await submissionAssertion(
        context, supportedReport, jti,
      );
      const sql = instance.ctx.storage.sql;
      const before = {
        task: sql.exec(
          "SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?",
          context.taskId,
        ).one(),
        request: sql.exec(
          "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        lease: sql.exec(
          "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        receipts: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one().count,
        outbox: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'TASK_REVIEW_SUBMITTED'",
          context.taskId,
        ).one().count,
        consumedJti: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
          jti,
        ).one().count,
      };

      const result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });

      expect(result).toEqual({
        submitted: false,
        reason: "TENANT_REVIEW_AUTHORIZATION_REQUIRED",
      });
      const after = {
        task: sql.exec(
          "SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?",
          context.taskId,
        ).one(),
        request: sql.exec(
          "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        lease: sql.exec(
          "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one(),
        receipts: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
          context.reviewRequestId,
        ).one().count,
        outbox: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'TASK_REVIEW_SUBMITTED'",
          context.taskId,
        ).one().count,
        consumedJti: sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
          jti,
        ).one().count,
      };
      expect(after).toEqual(before);
    });
  });


it("rejects a completion review when membership revocation linearizes after authorization and before Ledger commit", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-tenant-revocation-race"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "tenant-revocation-race");
    const jti = "review-submit-tenant-revocation-race-0123456789";
    const reviewerAssertion = await submissionAssertion(context, supportedReport, jti);
    const originalNamespace = instance.env.TENANT_DIRECTORY;
    let revokeResult;
    instance.env.TENANT_DIRECTORY = {
      idFromName: name => originalNamespace.idFromName(name),
      get: id => {
        const directory = originalNamespace.get(id);
        return {
          reserveCompletionReviewAuthorization: async input => {
            const reservation = await directory.reserveCompletionReviewAuthorization(input);
            const membership = await directory.getActiveMembership({
              tenantId: TENANT_ID,
              principalId: REVIEWER_ID,
            });
            if (membership) {
              const revokeNow = Date.now();
              const revokeTarget = {
                principalId: REVIEWER_ID,
                expectedVersion: membership.version,
              };
              revokeResult = await directory.revokeMembership({
                assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
                  subject: "tenant-directory-provisioner",
                  operation: "revokeMembership",
                  tenantId: TENANT_ID,
                  projectId: null,
                  nowMs: revokeNow,
                  target: revokeTarget,
                }),
                tenantId: TENANT_ID,
                ...revokeTarget,
                now: revokeNow,
              });
            }
            return reservation;
          },
          beginCompletionReviewAuthorization: input => directory.beginCompletionReviewAuthorization(input),
          resolveCompletionReviewAuthorization: input => directory.resolveCompletionReviewAuthorization(input),
        };
      },
    };

    const sql = instance.ctx.storage.sql;
    const before = {
      task: sql.exec("SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?", context.taskId).one(),
      request: sql.exec("SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?", context.reviewRequestId).one(),
      lease: sql.exec("SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?", context.reviewRequestId).one(),
      receipts: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?", context.reviewRequestId).one().count,
      outbox: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'TASK_REVIEW_SUBMITTED'", context.taskId).one().count,
      consumedJti: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?", jti).one().count,
    };
    let result;
    try {
      result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
    } finally {
      instance.env.TENANT_DIRECTORY = originalNamespace;
    }

    expect(revokeResult).toMatchObject({ revoked: true });
    expect(result).toEqual({
      submitted: false,
      reason: "TENANT_REVIEW_AUTHORIZATION_REQUIRED",
    });
    const after = {
      task: sql.exec("SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?", context.taskId).one(),
      request: sql.exec("SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?", context.reviewRequestId).one(),
      lease: sql.exec("SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?", context.reviewRequestId).one(),
      receipts: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?", context.reviewRequestId).one().count,
      outbox: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'TASK_REVIEW_SUBMITTED'", context.taskId).one().count,
      consumedJti: sql.exec("SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?", jti).one().count,
    };
    expect(after).toEqual(before);
  });
});


it("keeps revocation pending while a completion review is COMMITTING, then permits acknowledgement", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-committing-revocation"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "committing-revocation");
    const reviewerAssertion = await submissionAssertion(
      context, supportedReport, "review-submit-committing-revocation-0123456789",
    );
    const originalNamespace = instance.env.TENANT_DIRECTORY;
    const directoryStub = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
    const membership = await directoryStub.getActiveMembership({
      tenantId: TENANT_ID,
      principalId: REVIEWER_ID,
    });
    let pendingRevoke;
    instance.env.TENANT_DIRECTORY = {
      idFromName: name => originalNamespace.idFromName(name),
      get: id => {
        const directory = originalNamespace.get(id);
        return {
          reserveCompletionReviewAuthorization: input =>
            directory.reserveCompletionReviewAuthorization(input),
          beginCompletionReviewAuthorization: async input => {
            const begun = await directory.beginCompletionReviewAuthorization(input);
            if (begun.begun) {
              const revokeNow = Date.now();
              const target = { principalId: REVIEWER_ID, expectedVersion: membership.version };
              pendingRevoke = await directory.revokeMembership({
                assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
                  subject: "tenant-directory-provisioner",
                  operation: "revokeMembership",
                  tenantId: TENANT_ID,
                  projectId: null,
                  nowMs: revokeNow,
                  target,
                }),
                tenantId: TENANT_ID,
                ...target,
                now: revokeNow,
              });
            }
            return begun;
          },
          resolveCompletionReviewAuthorization: input =>
            directory.resolveCompletionReviewAuthorization(input),
        };
      },
    };

    let result;
    try {
      result = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
    } finally {
      instance.env.TENANT_DIRECTORY = originalNamespace;
    }
    expect(pendingRevoke).toMatchObject({
      revoked: false,
      pending: true,
      reason: "COMPLETION_REVIEW_RESERVATIONS_PENDING",
    });
    expect(result).toMatchObject({ submitted: true, outcome: "SUPPORTED" });

    const retryNow = Date.now();
    const retryTarget = { principalId: REVIEWER_ID, expectedVersion: membership.version };
    const finalized = await directoryStub.revokeMembership({
      assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
        subject: "tenant-directory-provisioner",
        operation: "revokeMembership",
        tenantId: TENANT_ID,
        projectId: null,
        nowMs: retryNow,
        target: retryTarget,
      }),
      tenantId: TENANT_ID,
      ...retryTarget,
      now: retryNow,
    });
    expect(finalized).toMatchObject({ revoked: true });
    expect(await directoryStub.getActiveMembership({
      tenantId: TENANT_ID,
      principalId: REVIEWER_ID,
    })).toBeNull();
  });
});

it("recovers a committed review after the Directory resolution acknowledgement is lost", async () => {
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName("completion-review-directory-ack-loss"),
  );
  await runInDurableObject(ledger, async instance => {
    const context = await createReviewContext(instance, "directory-ack-loss");
    const jti = "review-submit-directory-ack-loss-0123456789";
    const reviewerAssertion = await submissionAssertion(context, supportedReport, jti);
    const originalNamespace = instance.env.TENANT_DIRECTORY;
    let simulatedLoss = false;
    instance.env.TENANT_DIRECTORY = {
      idFromName: name => originalNamespace.idFromName(name),
      get: id => {
        const directory = originalNamespace.get(id);
        return {
          reserveCompletionReviewAuthorization: input =>
            directory.reserveCompletionReviewAuthorization(input),
          beginCompletionReviewAuthorization: input =>
            directory.beginCompletionReviewAuthorization(input),
          resolveCompletionReviewAuthorization: async input => {
            if (!simulatedLoss) {
              simulatedLoss = true;
              throw new Error("simulated Directory acknowledgement loss");
            }
            return directory.resolveCompletionReviewAuthorization(input);
          },
        };
      },
    };
    let first;
    try {
      first = await submitReview(instance, context, {
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
    } finally {
      instance.env.TENANT_DIRECTORY = originalNamespace;
    }
    expect(first).toEqual({
      submitted: false,
      reason: "TENANT_REVIEW_AUTHORIZATION_UNCERTAIN",
    });

    const recovered = await submitReview(instance, context, {
      reviewRequestId: context.reviewRequestId,
      reviewerId: REVIEWER_ID,
      reviewerAssertion,
      reviewReport: supportedReport,
      now: Date.now(),
    });
    expect(recovered).toMatchObject({ submitted: true, replay: true, outcome: "SUPPORTED" });
    const sql = instance.ctx.storage.sql;
    expect(sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
      context.reviewRequestId,
    ).one().count).toBe(1);
    expect(sql.exec(
      "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'TASK_REVIEW_SUBMITTED'",
      context.taskId,
    ).one().count).toBe(1);
  });
});
