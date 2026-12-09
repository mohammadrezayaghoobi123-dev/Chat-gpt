import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("SecurityGateLedger isolated staging binding", () => {
  it("exposes a dedicated binding distinct from the business OrchestratorLedger", () => {
    expect(env.SECURITY_GATE_LEDGER).toBeDefined();
    expect(env.ORCHESTRATOR_LEDGER).toBeDefined();
    expect(env.SECURITY_GATE_LEDGER).not.toBe(env.ORCHESTRATOR_LEDGER);
  });
});
