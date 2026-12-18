import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission, seedVerifyingTaskForReviewTest } from "./task-admission-test-helper.js";
import { verifyReviewerAssertion } from "../orchestrator-reviewer-identity.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-review-lease";
const PROJECT_ID = "project-review-lease";
const WORKER_ID = "executor-review-lease";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function agentAssertion(operation, taskId, now, extra = {}) {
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

async function signedReviewerAssertion(privateKey, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `r1.reviewer-key-1.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signedInput),
  ));
  return `${signedInput}.${encodeBase64Url(signature)}`;
}

async function signedMembershipAssertion(privateKey, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `m1.membership-key-1.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signedInput),
  ));
  return `${signedInput}.${encodeBase64Url(signature)}`;
}

describe("OrchestratorLedger isolated reviewer lease schema", () => {
  it("exposes a separate reviewer-claim boundary that fails closed without reviewer authority", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("reviewer-authority-required"),
    );
    await runInDurableObject(ledger, async instance => {
      expect(typeof instance.claimCompletionReview).toBe("function");
      const result = await instance.claimCompletionReview({
        reviewRequestId: "review-request-unconfigured",
        reviewerId: "isolated-reviewer",
        now: Date.now(),
      });
      expect(result).toEqual({
        claimed: false,
        reason: "REVIEWER_AUTHORITY_NOT_CONFIGURED",
      });
    });
  });

  it("rejects malformed or executor-format assertions at the Reviewer trust boundary", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("reviewer-signature-required"),
    );
    await runInDurableObject(ledger, async instance => {
      instance.env.COMPLETION_REVIEWER_PUBLIC_KEYS = JSON.stringify({
        "reviewer-key-1": {
          reviewerId: "isolated-reviewer",
          publicKey: "A".repeat(43),
          status: "ACTIVE",
          notBefore: 1,
          notAfter: 4102444800,
        },
      });
      const result = await instance.claimCompletionReview({
        reviewRequestId: "review-request-invalid-assertion",
        reviewerId: "isolated-reviewer",
        reviewerAssertion: "not-a-reviewer-assertion",
        now: Date.now(),
      });
      expect(result).toEqual({
        claimed: false,
        reason: "AUTHENTICATED_REVIEWER_REQUIRED",
      });
    });
  });

  it("verifies a canonical Ed25519 Reviewer assertion and rejects signature tampering", async () => {
    const keyPair = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    );
    const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    const encode = bytes => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
    };
    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    const claims = {
      aud: "orchestrator-ledger",
      authorizationEpoch: 0,
      membershipId: "membership-review-lease",
      membershipVersion: 3,
      challengeNonce: "N".repeat(43),
      commitSha: "c".repeat(40),
      evidenceDigest: "e".repeat(64),
      exp: nowSeconds + 45,
      executorId: "executor-review-test",
      iat: nowSeconds,
      iss: "master-brain-reviewer",
      jti: "review-jti-0123456789abcdef",
      leaseGeneration: 0,
      op: "claimCompletionReview",
      policyVersion: "completion-policy-v1",
      projectId: "project-review-identity-test",
      reviewRequestId: "review-request-ed25519",
      role: "reviewer",
      sub: "isolated-reviewer",
      taskId: "task-review-ed25519",
      taskVersion: 3,
      tenantId: "tenant-review-identity-test",
      v: 1,
    };
    const payload = encode(new TextEncoder().encode(canonicalJson(claims)));
    const signedInput = `r1.reviewer-key-1.${payload}`;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" },
      keyPair.privateKey,
      new TextEncoder().encode(signedInput),
    ));
    const token = `${signedInput}.${encode(signature)}`;
    const registry = canonicalJson({
      "reviewer-key-1": {
        notAfter: nowSeconds + 3600,
        notBefore: nowSeconds - 60,
        publicKey: encode(publicKeyBytes),
        purpose: "completion-review",
        reviewerId: "isolated-reviewer",
        status: "ACTIVE",
      },
    });

    const verified = await verifyReviewerAssertion(registry, token, {
      reviewerId: "isolated-reviewer",
      nowMs,
    });
    expect(verified).toMatchObject({
      reviewRequestId: "review-request-ed25519",
      sub: "isolated-reviewer",
      role: "reviewer",
      op: "claimCompletionReview",
      kid: "reviewer-key-1",
    });

    const tokenParts = token.split(".");
    const signaturePart = tokenParts[3];
    tokenParts[3] = (signaturePart.startsWith("A") ? "B" : "A") + signaturePart.slice(1);
    const tampered = tokenParts.join(".");
    await expect(verifyReviewerAssertion(registry, tampered, {
      reviewerId: "isolated-reviewer",
      nowMs,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_REVIEWER_REQUIRED" });

    const revokedRegistry = canonicalJson({
      "reviewer-key-1": {
        notAfter: nowSeconds + 3600,
        notBefore: nowSeconds - 60,
        publicKey: encode(publicKeyBytes),
        purpose: "completion-review",
        reviewerId: "isolated-reviewer",
        status: "REVOKED",
      },
    });
    await expect(verifyReviewerAssertion(revokedRegistry, token, {
      reviewerId: "isolated-reviewer",
      nowMs,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_REVIEWER_REQUIRED" });
  });

  it("claims a distinct Reviewer Lease with a scoped Ed25519 assertion and recovers idempotently", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("reviewer-lease-claim-atomic"),
    );
    await runInDurableObject(ledger, async instance => {
      instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v1";
      const now = Date.now();
      const taskId = "reviewer-lease-claim-task";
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
        idempotencyKey: "reviewer-lease-claim-admission",
        inputHash: "a".repeat(64),
        now,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created.created).toBe(true);
      const claimOperationId = "reviewer-lease-claim-operation";
      const execution = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: await agentAssertion("claimTask", taskId, now + 1, { claimOperationId }),
        claimOperationId,
        leaseMs: 30_000,
        now: now + 1,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(execution.claimed).toBe(true);
      let current = execution.task;
      const running = await instance.transitionTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: current.version, expectedState: current.state, nextState: "RUNNING",
        actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
        evidence: {}, now: now + 2, workerId: WORKER_ID,
        workerAssertion: await agentAssertion("transitionTask", taskId, now + 2),
        leaseGeneration: execution.leaseGeneration,
      });
      expect(running.updated).toBe(true);
      current = running.task;
      current = seedVerifyingTaskForReviewTest(instance, {
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID, workerId: WORKER_ID, now: now + 3,
      });
      const reviewRequestId = "review-request-lease-claim";
      const started = await instance.beginCompletionReview({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: current.version, workerId: WORKER_ID,
        workerAssertion: await agentAssertion("beginCompletionReview", taskId, now + 4),
        leaseGeneration: execution.leaseGeneration, reviewRequestId,
        evidenceDigest: "b".repeat(64), policyVersion: "completion-policy-v1", now: now + 4,
      });
      expect(started.started).toBe(true);
      const request = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).one();

      const keyPair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const publicKey = encodeBase64Url(
        new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
      );
      const reviewerId = "isolated-reviewer-lease";
      const nowSeconds = Math.floor(Date.now() / 1000);
      instance.env.COMPLETION_REVIEWER_PUBLIC_KEYS = canonicalJson({
        "reviewer-key-1": {
          notAfter: nowSeconds + 3600,
          notBefore: nowSeconds - 60,
          publicKey,
          purpose: "completion-review",
          reviewerId,
          status: "ACTIVE",
        },
      });
      const claims = {
        aud: "orchestrator-ledger",
        authorizationEpoch: 0,
        membershipId: "membership-review-lease",
        membershipVersion: 3,
        challengeNonce: request.challenge_nonce,
        commitSha: request.commit_sha,
        evidenceDigest: request.evidence_digest,
        exp: nowSeconds + 45,
        executorId: request.executor_id,
        iat: nowSeconds,
        iss: "master-brain-reviewer",
        jti: "review-lease-jti-0123456789",
        leaseGeneration: 0,
        op: "claimCompletionReview",
        policyVersion: request.policy_version,
        projectId: request.project_id,
        reviewRequestId,
        role: "reviewer",
        sub: reviewerId,
        taskId: request.task_id,
        taskVersion: request.task_version,
        tenantId: request.tenant_id,
        v: 1,
      };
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
      const membershipAssertion = await signedMembershipAssertion(membershipKeyPair.privateKey, {
        aud: "orchestrator-ledger",
        authorizationEpoch: 0,
        exp: nowSeconds + 45,
        iat: nowSeconds,
        iss: "tenant-directory-membership",
        jti: "tenant-membership-lease-assertion-0123456789",
        membershipId: "membership-review-lease",
        membershipVersion: 3,
        principalId: reviewerId,
        status: "ACTIVE",
        tenantId: TENANT_ID,
        v: 1,
      });
      const staleGenerationToken = await signedReviewerAssertion(keyPair.privateKey, {
        ...claims,
        jti: "review-lease-jti-stale-generation",
        leaseGeneration: 1,
      });
      const staleGeneration = await instance.claimCompletionReview({
        reviewRequestId,
        reviewerId,
        reviewerAssertion: staleGenerationToken,
        membershipAssertion,
        now: Date.now(),
      });
      expect(staleGeneration).toEqual({
        claimed: false,
        reason: "REVIEW_LEASE_GENERATION_MISMATCH",
      });

      const token = await signedReviewerAssertion(keyPair.privateKey, claims);
      const claimed = await instance.claimCompletionReview({
        reviewRequestId,
        reviewerId,
        reviewerAssertion: token,
        membershipAssertion,
        now: now + 5,
      });
      expect(claimed).toMatchObject({
        claimed: true,
        replay: false,
        reviewerId,
        reviewRequestId,
        taskId,
        leaseGeneration: 1,
      });
      expect(claimed.leaseUntil).toBeGreaterThan(now + 5);

      const lease = instance.ctx.storage.sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).one();
      expect(lease).toEqual({
        reviewer_id: reviewerId,
        lease_generation: 1,
        lease_until: claimed.leaseUntil,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).one().status).toBe("IN_PROGRESS");

      const retryNowSeconds = Math.floor(Date.now() / 1000);
      const retryClaims = {
        ...claims,
        exp: retryNowSeconds + 45,
        iat: retryNowSeconds,
        jti: "review-lease-jti-0123456789-retry",
        leaseGeneration: 1,
      };
      const retryToken = await signedReviewerAssertion(keyPair.privateKey, retryClaims);
      const retry = await instance.claimCompletionReview({
        reviewRequestId,
        reviewerId,
        reviewerAssertion: retryToken,
        membershipAssertion,
        now: Date.now(),
      });
      expect(retry).toMatchObject({
        claimed: true,
        replay: true,
        reviewerId,
        reviewRequestId,
        leaseGeneration: 1,
        leaseUntil: claimed.leaseUntil,
      });
      const replayedJti = await instance.claimCompletionReview({
        reviewRequestId,
        reviewerId,
        reviewerAssertion: retryToken,
        membershipAssertion,
        now: Date.now(),
      });
      expect(replayedJti).toEqual({
        claimed: false,
        reason: "AUTHENTICATED_REVIEWER_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).one()).toEqual(lease);
    });
  });


  it("fails closed before VERIFYING when no Ledger-owned Artifact Verifier is configured", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("review-lease-artifact-verifier-required"),
    );
    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const taskId = "review-lease-artifact-verifier-task";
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
        commitSha: "a".repeat(40),
      };
      const created = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "review-lease-artifact-verifier-admission",
        inputHash: "b".repeat(64),
        now,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created.created).toBe(true);

      const claimOperationId = "review-lease-artifact-verifier-claim";
      const execution = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: await agentAssertion("claimTask", taskId, now + 1, { claimOperationId }),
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
        expectedVersion: execution.task.version, expectedState: execution.task.state,
        nextState: "RUNNING",
        actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
        evidence: {}, now: now + 2, workerId: WORKER_ID,
        workerAssertion: await agentAssertion("transitionTask", taskId, now + 2),
        leaseGeneration: execution.leaseGeneration,
      });
      expect(running.updated).toBe(true);

      const rejected = await instance.transitionTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: running.task.version, expectedState: "RUNNING",
        nextState: "VERIFYING",
        actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
        evidence: { artifactDigest: "c".repeat(64) }, now: now + 3, workerId: WORKER_ID,
        workerAssertion: await agentAssertion("transitionTask", taskId, now + 3),
        leaseGeneration: execution.leaseGeneration,
      });
      expect(rejected).toEqual({
        updated: false,
        reason: "ARTIFACT_VERIFICATION_UNAVAILABLE",
      });
      expect(instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID })).toMatchObject({
        taskId, state: "RUNNING", version: running.task.version,
      });
      const lease = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases " +
        "WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();
      expect(lease.worker_id).toBe(WORKER_ID);
      expect(lease.lease_generation).toBe(execution.leaseGeneration);
      expect(lease.lease_until).toBeGreaterThan(now + 3);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_requests WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);
    });
  });

  it("advertises schema v24 only when the dedicated review lease table exists", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("isolated-review-lease-schema"),
    );
    await runInDurableObject(ledger, async instance => {
      const status = instance.ping();
      const tables = instance.ctx.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ).toArray().map(row => row.name);
      expect(status.ok).toBe(true);
      expect(status.schemaVersion).toBe(33);
      expect(status.storage.completionReviewLeases).toBe(true);
      expect(status.storage.completionReviewReceipts).toBe(true);
      expect(status.storage.completionReviewChallengeNonce).toBe(true);
      const reviewRequestColumns = instance.ctx.storage.sql.exec(
        "PRAGMA table_info(orchestrator_completion_review_requests)",
      ).toArray().map(column => column.name);
      expect(reviewRequestColumns).toContain("challenge_nonce");
      expect(tables).toContain("orchestrator_completion_review_leases");
      expect(tables).toContain("orchestrator_completion_review_receipts");
    });
  });
});
