import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createOrchestratorOutboxDeadLetterAssertion,
  TEST_ORCHESTRATOR_PUBLIC_KEYS
} from "./orchestrator-ledger-test-helpers.js";

const NOW = 1_800_000_000_000;
const KEY_SET = JSON.stringify({ test: "d".repeat(64) });
const QUEUE = "orchestrator-outbox-dlq";
const ARCHIVER = "orchestrator-outbox-dlq-archiver";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function deadLetterInput() {
  return {
    queueName: QUEUE,
    messageId: "dead-letter-message-0001",
    messageAttempts: 7,
    messageTimestamp: NOW - 100,
    body: { eventId: "outbox-event-1", failure: "delivery exhausted" },
    now: NOW,
  };
}

describe("OrchestratorLedger Outbox dead-letter authority", () => {
  it("rejects a legacy DLQ Consumer assertion without inserting a dead-letter record", async () => {
    const ledger = ledgerFor("outbox-dlq-legacy-consumer-denied");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const input = deadLetterInput();
      const legacyAssertion = await createScheduledWorkerAssertion(KEY_SET, "test", {
        subject: ARCHIVER,
        role: "consumer",
        operation: "recordOutboxDeadLetter",
        nowMs: NOW,
      });
      const result = await instance.recordOutboxDeadLetter({
        ...input,
        bodySha256: "a".repeat(64),
        archiverId: ARCHIVER,
        workerAssertion: legacyAssertion,
      });
      expect(result).toEqual({ recorded: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_dead_letters",
      ).one().count).toBe(0);
    });
  });

  it("accepts a one-time Runtime capability bound to the DLQ archiver principal", async () => {
    const ledger = ledgerFor("outbox-dlq-runtime-capability");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const input = deadLetterInput();
      const bodySha256 = await sha256Canonical({
        queueName: input.queueName,
        messageId: input.messageId,
        messageAttempts: input.messageAttempts,
        messageTimestamp: input.messageTimestamp,
        body: input.body,
      });
      const workerAssertion = await createOrchestratorOutboxDeadLetterAssertion(KEY_SET, "test", NOW);
      const result = await instance.recordOutboxDeadLetter({
        ...input,
        bodySha256,
        archiverId: ARCHIVER,
        workerAssertion,
      });
      expect(result).toEqual({ recorded: true, messageId: input.messageId });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_dead_letters",
      ).one().count).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ?",
        "orchestrator-runtime",
      ).one().count).toBe(1);
    });
  });
});
