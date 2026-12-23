import { TEST_ORCHESTRATOR_PUBLIC_KEYS, TEST_ORCHESTRATOR_PRIVATE_KEYS } from "./orchestrator-ledger-test-helpers.js";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";

const NOW = 1_800_000_000_000;
const KEY_SET = JSON.stringify({ test: "b".repeat(64) });
const SCOPE = {
  tenantId: "platform",
  projectId: "github-webhook-ingress",
  taskId: null,
};

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function delivery(overrides = {}) {
  return {
    deliveryId: "github-delivery-0001",
    bodySha256: "a".repeat(64),
    eventName: "pull_request",
    receivedAt: NOW,
    now: NOW,
    ...overrides,
  };
}

async function ingressAssertion(instance, overrides = {}) {
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, "test", {
    subject: "orchestrator-runtime",
    operation: "claimGitHubDelivery",
    ...SCOPE,
    actorId: "github-webhook-ingress",
    nowMs: NOW,
    ...overrides,
  });
}

describe("OrchestratorLedger GitHub delivery receipt authority", () => {
  it("rejects an unauthenticated direct receipt claim without writing or pruning rows", async () => {
    const ledger = ledgerFor("github-delivery-requires-orchestrator");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const result = await instance.claimGitHubDelivery(delivery());
      expect(result).toEqual({
        claimed: false,
        replay: false,
        reason: "ORCHESTRATOR_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_github_webhook_deliveries",
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_github_business_idempotency",
      ).one().count).toBe(0);
    });
  });

  it("accepts only the dedicated webhook-ingress actor and consumes the Runtime capability once", async () => {
    const ledger = ledgerFor("github-delivery-runtime-assertion");
    await runInDurableObject(ledger, async instance => {
      const wrongActor = await ingressAssertion(instance, { actorId: "agent-alpha" });
      const denied = await instance.claimGitHubDelivery({ ...delivery(), workerAssertion: wrongActor });
      expect(denied).toEqual({
        claimed: false,
        replay: false,
        reason: "ORCHESTRATOR_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_github_webhook_deliveries",
      ).one().count).toBe(0);

      const assertion = await ingressAssertion(instance);
      const accepted = await instance.claimGitHubDelivery({
        ...delivery(),
        workerAssertion: assertion,
      });
      expect(accepted).toMatchObject({
        claimed: true,
        replay: false,
        deliveryId: "github-delivery-0001",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ?",
        "orchestrator-runtime",
      ).one().count).toBe(1);

      const replayAssertion = await ingressAssertion(instance);
      const replay = await instance.claimGitHubDelivery({
        ...delivery(),
        workerAssertion: replayAssertion,
      });
      expect(replay).toMatchObject({
        claimed: false,
        replay: true,
        reason: "DELIVERY_REPLAY",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_github_webhook_deliveries",
      ).one().count).toBe(1);
    });
  });
});
