import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyReviewerAssertion } from "../orchestrator-reviewer-identity.js";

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
        reviewerId: "isolated-reviewer",
        status: "REVOKED",
      },
    });
    await expect(verifyReviewerAssertion(revokedRegistry, token, {
      reviewerId: "isolated-reviewer",
      nowMs,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_REVIEWER_REQUIRED" });
  });

  it("advertises schema v23 only when the dedicated review lease table exists", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("isolated-review-lease-schema"),
    );
    await runInDurableObject(ledger, async instance => {
      const status = instance.ping();
      const tables = instance.ctx.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ).toArray().map(row => row.name);
      expect(status.ok).toBe(true);
      expect(status.schemaVersion).toBe(23);
      expect(status.storage.completionReviewLeases).toBe(true);
      expect(status.storage.completionReviewChallengeNonce).toBe(true);
      const reviewRequestColumns = instance.ctx.storage.sql.exec(
        "PRAGMA table_info(orchestrator_completion_review_requests)",
      ).toArray().map(column => column.name);
      expect(reviewRequestColumns).toContain("challenge_nonce");
      expect(tables).toContain("orchestrator_completion_review_leases");
    });
  });
});
