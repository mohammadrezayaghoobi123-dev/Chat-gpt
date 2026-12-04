import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("OrchestratorLedger atomic completion review submission", () => {
  it("exposes a dedicated receiver-side submission boundary", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("completion-review-submission-boundary"),
    );
    await runInDurableObject(ledger, async instance => {
      expect(typeof instance.submitCompletionReview).toBe("function");
    });
  });
});
