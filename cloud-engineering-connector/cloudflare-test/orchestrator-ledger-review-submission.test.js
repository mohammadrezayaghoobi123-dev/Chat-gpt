import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { verifyOrchestratorRegistryTerminalReceiptAssertion } from "../identity/orchestrator-registry-terminal-receipt.js";
import { createTaskWithAdmission, seedVerifyingTaskForReviewTest } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-review-submit";
const PROJECT_ID = "project-review-submit";
const WORKER_ID = "executor-review-submit";
const REVIEWER_ID = "isolated-reviewer-submit";
const REVIEWER_MEMBERSHIP_ID = "membership-reviewer-submit";
const REVIEWER_MEMBERSHIP_VERSION = 3;
const REVIEWER_AUTHORIZATION_EPOCH = 0;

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

async function signMembershipRevocationTransition(privateKey, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `t1.revocation-key-1.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signedInput),
  ));
  return `${signedInput}.${encodeBase64Url(signature)}`;
}

async function signTenantMembership(privateKey, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `m1.membership-key-1.${payload}`;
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

async function createReviewContext(instance, suffix, { registryBound = false } = {}) {
  instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v1";
  const now = Date.now();
  const taskId = `review-submit-task-${suffix}`;
  const reviewRequestId = `review-submit-request-${suffix}`;
  const registryLinkage = registryBound ? {
    admissionId: `review-registry-admission-${suffix}`,
    attemptNumber: 1,
    claimAssertionJti: `review-registry-claim-jti-${suffix}`,
    claimGeneration: 1,
    claimLeaseUntil: now + 120_000,
    claimPrincipal: "orchestrator-ledger",
    claimRequestId: `review-registry-claim-${suffix}`,
    environment: "staging",
    linkageVersion: 1,
    operationId: `review-registry-operation-${suffix}`,
    outboxId: `review-registry-outbox-${suffix}`,
    projectId: PROJECT_ID,
    registryAcceptanceReceiptDigest: "a".repeat(64),
    registryOperationDigest: "b".repeat(64),
    taskId,
    tenantId: TENANT_ID,
  } : null;
  const registryLinkageDigest = registryLinkage
    ? await sha256Canonical(registryLinkage)
    : undefined;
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
    ...(registryLinkage ? {
      admissionId: registryLinkage.admissionId,
      registryLinkageDigest,
    } : {}),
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

  const running = await instance.transitionTask({
    taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
    expectedVersion: execution.task.version, expectedState: execution.task.state, nextState: "RUNNING",
    actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
    evidence: {}, now: now + 2, workerId: WORKER_ID,
    workerAssertion: await workerAssertion("transitionTask", taskId, now + 2),
    leaseGeneration: execution.leaseGeneration,
  });
  expect(running.updated).toBe(true);
  const current = seedVerifyingTaskForReviewTest(instance, {
    taskId, tenantId: TENANT_ID, projectId: PROJECT_ID, workerId: WORKER_ID, now: now + 3,
  });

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
  const membershipKeyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const membershipPublicKey = encodeBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", membershipKeyPair.publicKey)),
  );
  instance.env.TENANT_MEMBERSHIP_AUTHORITY_PUBLIC_KEYS = canonicalJson({
    "membership-key-1": {
      notAfter: nowSeconds + 3600,
      notBefore: nowSeconds - 60,
      publicKey: membershipPublicKey,
      purpose: "tenant-membership-authority",
      status: "ACTIVE",
    },
  });
  const membershipAssertion = await signTenantMembership(membershipKeyPair.privateKey, {
    aud: "orchestrator-ledger",
    authorizationEpoch: REVIEWER_AUTHORIZATION_EPOCH,
    exp: nowSeconds + 45,
    iat: nowSeconds,
    iss: "tenant-directory-membership",
    jti: `tenant-membership-${suffix}-0123456789`,
    membershipId: REVIEWER_MEMBERSHIP_ID,
    membershipVersion: REVIEWER_MEMBERSHIP_VERSION,
    principalId: REVIEWER_ID,
    status: "ACTIVE",
    tenantId: TENANT_ID,
    v: 1,
  });
  const claimClaims = {
    aud: "orchestrator-ledger",
    authorizationEpoch: REVIEWER_AUTHORIZATION_EPOCH,
    membershipId: REVIEWER_MEMBERSHIP_ID,
    membershipVersion: REVIEWER_MEMBERSHIP_VERSION,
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
  const claimAssertion = await signReviewer(keyPair.privateKey, claimClaims);
  const claimed = await instance.claimCompletionReview({
    reviewRequestId,
    reviewerId: REVIEWER_ID,
    reviewerAssertion: claimAssertion,
    membershipAssertion,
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
  return { keyPair, membershipAssertion, request, taskId, reviewRequestId, claimAssertion, now, registryLinkage, registryLinkageDigest };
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

async function submissionAssertion(context, report, jti, leaseGeneration = 1, overrides = {}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const claims = {
    aud: "orchestrator-ledger",
    authorizationEpoch: REVIEWER_AUTHORIZATION_EPOCH,
    membershipId: REVIEWER_MEMBERSHIP_ID,
    membershipVersion: REVIEWER_MEMBERSHIP_VERSION,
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
  it("rejects completion submission without a TenantDirectory-signed active membership assertion", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-membership-assertion-required"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "membership-assertion-required");
      const claimWithoutMembership = await instance.claimCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: context.claimAssertion,
        now: Date.now(),
      });
      expect(claimWithoutMembership).toEqual({
        claimed: false,
        reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED",
      });
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, supportedReport, "review-submit-missing-membership-assertion-0001",
        ),
        membershipAssertion: undefined,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id=?",
        context.reviewRequestId,
      ).one().count).toBe(0);
    });
  });

  it("rejects a tampered TenantDirectory membership signature before consuming Reviewer JTI", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-membership-signature-tamper"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "membership-signature-tamper");
      const parts = context.membershipAssertion.split(".");
      parts[3] = (parts[3].startsWith("A") ? "B" : "A") + parts[3].slice(1);
      const jti = "review-submit-membership-signature-tamper-0001";
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: parts.join("."),
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti=?",
        jti,
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id=?",
        context.reviewRequestId,
      ).one().count).toBe(0);
    });
  });

  it("exposes a dedicated receiver-side submission boundary", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-boundary"),
    );
    await runInDurableObject(ledger, async instance => {
      expect(typeof instance.submitCompletionReview).toBe("function");
    });
  });


  it("allows Registry-bound Task completion while leaving Registry ACK as a separate gate", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-registry-terminalization-required"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "registry-terminalization-required");
      const sql = instance.ctx.storage.sql;
      const now = Date.now();
      const claimRequestId = "registry-terminalization-claim-" + context.taskId;
      const claimAssertionJti = "registry-terminalization-jti-" + context.taskId;
      sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (" +
        "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, " +
        "operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, " +
        "lease_ms, status, claim_generation, claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'scheduler-v1', ?, ?, 1, ?, ?, ?, " +
        "30000, 'CLAIMED', 1, ?, ?, NULL, ?, ?)",
        claimRequestId,
        context.request.tenant_id,
        context.request.project_id,
        context.taskId,
        "registry-operation-" + context.taskId,
        "registry-outbox-" + context.taskId,
        "d".repeat(64),
        "test-signed-registry-claim",
        claimAssertionJti,
        "registry-event-" + context.taskId,
        now + 30_000,
        now,
        now,
      );

      const jti = "review-submit-registry-terminalization-0123456789";
      const reviewerAssertion = await submissionAssertion(context, supportedReport, jti);
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion,
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now,
      });
      expect(result).toMatchObject({
        submitted: true,
        replay: false,
        outcome: "SUPPORTED",
        task: { taskId: context.taskId, state: "COMPLETED" },
        reviewReceipt: {
          reviewRequestId: context.reviewRequestId,
          reviewerId: REVIEWER_ID,
          outcome: "SUPPORTED",
        },
      });
      expect(instance.getTask({
        taskId: context.taskId,
        tenantId: context.request.tenant_id,
        projectId: context.request.project_id,
      })).toMatchObject({
        taskId: context.taskId,
        state: "COMPLETED",
        version: context.request.task_version + 1,
      });
      expect(sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().status).toBe("ACCEPTED");
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one()).toEqual({ reviewer_id: null, lease_generation: 2, lease_until: 0 });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id = ?",
        context.reviewRequestId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT operation FROM orchestrator_consumed_assertions WHERE jti = ? AND subject = ?",
        jti, REVIEWER_ID,
      ).one().operation).toBe("submitCompletionReview");
    });
  });

  it("issues an immutable signed Registry terminal receipt after Task-level v2 completion", async () => {
    const suffix = "registry-terminal-receipt";
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-registry-terminal-receipt-" + suffix),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, suffix, { registryBound: true });
      const completion = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, supportedReport, "review-submit-registry-terminal-receipt-0123456789",
        ),
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(completion).toMatchObject({
        submitted: true,
        task: { taskId: context.taskId, state: "COMPLETED" },
        reviewReceipt: { outcome: "SUPPORTED" },
      });

      const reservationAssertion = "tdra1.registryA.registry-terminal-receipt.signature";
      const assertionBytes = new TextEncoder().encode(reservationAssertion);
      const reservationDigestBytes = await crypto.subtle.digest("SHA-256", assertionBytes);
      const reservationDigest = Array.from(new Uint8Array(reservationDigestBytes), byte =>
        byte.toString(16).padStart(2, "0")).join("");
      const historical = {
        found: true,
        valid: true,
        ...context.registryLinkage,
        registryLinkageDigest: context.registryLinkageDigest,
        reservationAssertion,
        reservationDigest,
        reservationAssertionJti: "reservation-jti-registry-terminal-receipt",
        reservationKeyId: "registryA",
        reservedAt: context.now + 5,
      };
      const originalTenantDirectory = instance.env.TENANT_DIRECTORY;
      try {
        let currentHistorical = historical;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => name,
        get: name => ({
          getHistoricalRegistryAdmissionReservation: async input => {
            expect(name).toBe(TENANT_ID);
            expect(input).toEqual({
              admissionId: context.registryLinkage.admissionId,
              tenantId: TENANT_ID,
            });
            return currentHistorical;
          },
        }),
      };

      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const exportedPrivate = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const exportedPublic = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const privateJwk = {
        kty: "OKP", crv: "Ed25519", x: exportedPrivate.x, d: exportedPrivate.d,
        ext: true, key_ops: ["sign"],
      };
      const publicJwk = {
        kty: "OKP", crv: "Ed25519", x: exportedPublic.x,
        ext: true, key_ops: ["verify"],
      };
      instance.env.ORCHESTRATOR_LEDGER_REGISTRY_TERMINAL_PRIVATE_JWK = JSON.stringify(privateJwk);
      instance.env.ORCHESTRATOR_LEDGER_REGISTRY_TERMINAL_KEY_ID = "ledger-terminal-key-01";

      const scope = {
        taskId: context.taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      };
      expect(await instance.getRegistryTerminalReceipt(scope)).toMatchObject({
        found: false,
        valid: false,
        terminal: false,
        reason: "TASK_REGISTRY_TERMINAL_RECEIPT_NOT_FOUND",
      });

      const taskReceipt = await instance.getTerminalTaskReceipt(scope);
      expect(taskReceipt).toMatchObject({
        found: true,
        valid: true,
        terminal: true,
        receiptVersion: 2,
      });
      expect(taskReceipt).not.toHaveProperty("registryAdmissionProof");

      const issuanceResults = await Promise.all([
        instance.issueRegistryTerminalReceipt(scope),
        instance.issueRegistryTerminalReceipt(scope),
      ]);
      const issued = issuanceResults.find(result => result.issued === true && result.replay === false);
      const concurrentReplay = issuanceResults.find(result => result.issued === true && result.replay === true);
      expect(issuanceResults).toHaveLength(2);
      expect(concurrentReplay).toMatchObject({
        issued: true,
        replay: true,
        receiptDigest: issued?.receiptDigest,
        assertion: issued?.assertion,
      });

      expect(issued).toMatchObject({
        issued: true,
        replay: false,
        valid: true,
        terminal: true,
        receiptVersion: 1,
        taskReceiptDigest: taskReceipt.receiptDigest,
        registryLinkageDigest: context.registryLinkageDigest,
        terminalState: "COMPLETED",
      });
      expect(issued.assertion).toMatch(/^ort1\.ledger-terminal-key-01\./);

      const expectedClaims = {
        admissionId: context.registryLinkage.admissionId,
        attemptNumber: context.registryLinkage.attemptNumber,
        claimAssertionJti: context.registryLinkage.claimAssertionJti,
        claimGeneration: context.registryLinkage.claimGeneration,
        claimLeaseUntil: context.registryLinkage.claimLeaseUntil,
        claimPrincipal: context.registryLinkage.claimPrincipal,
        claimRequestId: context.registryLinkage.claimRequestId,
        completionReviewDigest: completion.reviewReceipt.reviewReportDigest,
        environment: context.registryLinkage.environment,
        operationId: context.registryLinkage.operationId,
        outboxId: context.registryLinkage.outboxId,
        projectId: PROJECT_ID,
        receiptDigest: issued.receiptDigest,
        registryAcceptanceReceiptDigest: context.registryLinkage.registryAcceptanceReceiptDigest,
        registryLinkageDigest: context.registryLinkageDigest,
        registryOperationDigest: context.registryLinkage.registryOperationDigest,
        reservationAssertionDigest: reservationDigest,
        taskId: context.taskId,
        taskReceiptDigest: taskReceipt.receiptDigest,
        taskUpdatedAt: completion.task.updatedAt,
        taskVersion: completion.task.version,
        tenantId: TENANT_ID,
        terminalState: "COMPLETED",
      };
      const verified = await verifyOrchestratorRegistryTerminalReceiptAssertion(
        issued.assertion,
        { "ledger-terminal-key-01": publicJwk },
        { "ledger-terminal-key-01": { status: "active" } },
        expectedClaims,
      );
      expect(verified).toMatchObject({
        keyId: "ledger-terminal-key-01",
        receiptDigest: issued.receiptDigest,
        taskReceiptDigest: taskReceipt.receiptDigest,
        registryLinkageDigest: context.registryLinkageDigest,
      });

      const retrieved = await instance.getRegistryTerminalReceipt(scope);
      expect(retrieved).toMatchObject({
        found: true,
        valid: true,
        terminal: true,
        receiptVersion: 1,
        receiptDigest: issued.receiptDigest,
        assertion: issued.assertion,
        assertionDigest: issued.assertionDigest,
      });
      expect(retrieved.taskReceipt.receiptVersion).toBe(2);
      expect(retrieved.registryAdmissionProof.registryLinkageDigest).toBe(context.registryLinkageDigest);

      const replay = await instance.issueRegistryTerminalReceipt(scope);
      expect(replay).toMatchObject({
        issued: true,
        replay: true,
        receiptDigest: issued.receiptDigest,
        assertion: issued.assertion,
        assertionDigest: issued.assertionDigest,
      });
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_registry_terminal_receipts WHERE task_id=?",
        context.taskId,
      ).one().count).toBe(1);
      expect(() => sql.exec(
        "UPDATE orchestrator_registry_terminal_receipts SET terminal_state='FAILED' WHERE receipt_id=?",
        issued.receiptId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_registry_terminal_receipts WHERE receipt_id=?",
        issued.receiptId,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_registry_terminal_receipts SELECT * FROM orchestrator_registry_terminal_receipts WHERE receipt_id=?",
        issued.receiptId,
      )).toThrow();

      currentHistorical = { ...historical, claimGeneration: historical.claimGeneration + 1 };
      const conflict = await instance.issueRegistryTerminalReceipt(scope);
      expect(conflict).toEqual({
        issued: false,
        replay: false,
        reason: "REGISTRY_TERMINAL_RECEIPT_CONFLICT",
      });
      expect((await instance.getRegistryTerminalReceipt(scope)).assertion).toBe(issued.assertion);
      } finally {
        instance.env.TENANT_DIRECTORY = originalTenantDirectory;
      }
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
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, report, "review-submit-provisional-denied-0123456789",
        ),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, report, "review-submit-provisional-allowed-0123456789",
        ),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti, 0),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: context.membershipAssertion,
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
      await expect(instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: context.membershipAssertion,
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
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      };
      const first = await instance.submitCompletionReview(input);
      const replay = await instance.submitCompletionReview(input);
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: context.claimAssertion,
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, supportedReport, jti, 1, { tenantId: "tenant-substituted" },
        ),
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(result).toEqual({
        submitted: false,
        reason: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED",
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        membershipAssertion: context.membershipAssertion,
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
      const first = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, firstJti),
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      const replay = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, secondJti),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, report, jti),
        membershipAssertion: context.membershipAssertion,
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
      const result = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: context.membershipAssertion,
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


  it("fences an active Reviewer Lease and rejects stale assertions after the Ledger revocation commit", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-membership-revocation-fence"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "membership-revoked");
      const transitionKeyPair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const nowSeconds = Math.floor(Date.now() / 1000);
      const transitionPublicKey = encodeBase64Url(
        new Uint8Array(await crypto.subtle.exportKey("raw", transitionKeyPair.publicKey)),
      );
      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = canonicalJson({
        "revocation-key-1": {
          notAfter: nowSeconds + 3600,
          notBefore: nowSeconds - 60,
          publicKey: transitionPublicKey,
          purpose: "tenant-authorization-transition",
          status: "ACTIVE",
        },
      });
      const transition = {
        aud: "orchestrator-ledger",
        exp: nowSeconds + 45,
        iat: nowSeconds,
        iss: "tenant-directory-authorization",
        jti: "reviewer-revocation-transition-jti-0001",
        membershipId: REVIEWER_MEMBERSHIP_ID,
        nextAuthorizationEpoch: 1,
        nextMembershipVersion: REVIEWER_MEMBERSHIP_VERSION + 1,
        op: "revokeMembership",
        previousAuthorizationEpoch: REVIEWER_AUTHORIZATION_EPOCH,
        previousMembershipVersion: REVIEWER_MEMBERSHIP_VERSION,
        principalId: REVIEWER_ID,
        tenantId: TENANT_ID,
        transitionId: "reviewer-revocation-transition-0001",
        v: 1,
      };
      const transitionAssertion = await signMembershipRevocationTransition(
        transitionKeyPair.privateKey, transition,
      );
      const applied = await instance.applyMembershipRevocationFence({
        transitionAssertion,
        now: Date.now(),
      });
      expect(applied).toMatchObject({
        applied: true,
        replay: false,
        fence: {
          tenantId: TENANT_ID,
          membershipId: REVIEWER_MEMBERSHIP_ID,
          principalId: REVIEWER_ID,
          membershipVersion: REVIEWER_MEMBERSHIP_VERSION + 1,
          authorizationEpoch: 1,
        },
        receipt: { fencedLeaseCount: 1 },
      });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id=?",
        context.reviewRequestId,
      ).one()).toEqual({ reviewer_id: null, lease_generation: 2, lease_until: 0 });

      const staleClaim = await instance.claimCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: context.claimAssertion,
membershipAssertion: context.membershipAssertion,
        now: Date.now(),
      });
      expect(staleClaim).toEqual({ claimed: false, reason: "REVIEWER_MEMBERSHIP_REVOKED" });

      const staleSubmissionJti = "review-submit-after-membership-revocation-0001";
      const staleSubmission = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(
          context, supportedReport, staleSubmissionJti,
        ),
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(staleSubmission).toEqual({
        submitted: false,
        reason: "REVIEWER_MEMBERSHIP_REVOKED",
      });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_receipts WHERE review_request_id=?",
        context.reviewRequestId,
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT jti FROM orchestrator_consumed_assertions WHERE jti=?",
        staleSubmissionJti,
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id=?",
        context.reviewRequestId,
      ).one().status).toBe("IN_PROGRESS");
    });
  });

  it("keeps terminal completion proof valid after the short-lived reviewer replay row is pruned", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-terminal-proof-after-prune"),
    );
    await runInDurableObject(ledger, async instance => {
      const context = await createReviewContext(instance, "terminal-proof-after-prune");
      const jti = "review-submit-terminal-proof-after-prune-012345";
      const submitted = await instance.submitCompletionReview({
        reviewRequestId: context.reviewRequestId,
        reviewerId: REVIEWER_ID,
        reviewerAssertion: await submissionAssertion(context, supportedReport, jti),
        membershipAssertion: context.membershipAssertion,
        reviewReport: supportedReport,
        now: Date.now(),
      });
      expect(submitted).toMatchObject({ submitted: true, task: { state: "COMPLETED" } });

      const provenance = instance.ctx.storage.sql.exec(
        "SELECT reviewer_role, reviewer_operation, reviewer_issued_at, reviewer_expires_at, reviewer_consumed_at " +
        "FROM orchestrator_completion_review_receipts WHERE reviewer_jti = ?",
        jti,
      ).one();
      expect(provenance.reviewer_role).toBe("reviewer");
      expect(provenance.reviewer_operation).toBe("submitCompletionReview");
      expect(Number.isSafeInteger(provenance.reviewer_issued_at)).toBe(true);
      expect(provenance.reviewer_expires_at).toBeGreaterThan(provenance.reviewer_issued_at);
      expect(Number.isSafeInteger(provenance.reviewer_consumed_at)).toBe(true);

      const scope = {
        taskId: context.taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      };
      const beforePrune = await instance.getTerminalTaskReceipt(scope);
      expect(beforePrune).toMatchObject({ found: true, valid: true, terminal: true });

      instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_consumed_assertions WHERE jti = ?",
        jti,
      );
      const afterPrune = await instance.getTerminalTaskReceipt(scope);
      expect(afterPrune).toMatchObject({ found: true, valid: true, terminal: true });
    });
  });



});
