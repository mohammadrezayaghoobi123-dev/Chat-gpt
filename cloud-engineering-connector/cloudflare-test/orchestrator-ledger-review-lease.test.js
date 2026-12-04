import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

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
      expect(tables).toContain("orchestrator_completion_review_leases");
    });
  });
});
