import { beforeAll, describe, expect, it } from "vitest";
import {
  createOrchestratorWorkerAssertion,
  verifyOrchestratorWorkerAssertion,
} from "../orchestrator-worker-identity.js";

let privateKeySet;
let publicKeySet;
let publicKeyOnlyJwk;
let expected;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  publicKeyOnlyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  privateKeySet = JSON.stringify({ test: privateJwk });
  publicKeySet = JSON.stringify({ test: publicKeyOnlyJwk });
  expected = {
    subject: "orchestrator-runtime",
    operation: "recordMessage",
    tenantId: "tenant-alpha",
    projectId: "project-red",
    taskId: "task-42",
    actorId: "agent-alpha",
    nowMs: 1_800_000_000_000,
  };
});

describe("asymmetric Orchestrator-to-Ledger capability", () => {
  it("signs with the Runtime private key and verifies with the Ledger public key", async () => {
    const token = await createOrchestratorWorkerAssertion(privateKeySet, "test", expected);
    expect(token.startsWith("v4.")).toBe(true);
    await expect(verifyOrchestratorWorkerAssertion(publicKeySet, token, {
      ...expected,
      role: "orchestrator",
    })).resolves.toMatchObject({
      subject: "orchestrator-runtime",
      role: "orchestrator",
      actorId: "agent-alpha",
      operation: "recordMessage",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: "task-42",
    });
  });

  it("rejects unscoped Task capabilities for operations that require an exact Task", async () => {
    await expect(createOrchestratorWorkerAssertion(privateKeySet, "test", {
      ...expected,
      operation: "transitionTask",
      taskId: null,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("rejects a public-only key set at the signing boundary", async () => {
    await expect(createOrchestratorWorkerAssertion(publicKeySet, "test", expected))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("rejects private key material in the Ledger verification key set", async () => {
    await expect(verifyOrchestratorWorkerAssertion(privateKeySet, "v4.invalid.invalid.invalid", {
      ...expected,
      role: "orchestrator",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("rejects a different public key and delegated actor substitution", async () => {
    const token = await createOrchestratorWorkerAssertion(privateKeySet, "test", expected);
    const otherPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const otherPublic = await crypto.subtle.exportKey("jwk", otherPair.publicKey);
    await expect(verifyOrchestratorWorkerAssertion(JSON.stringify({ test: otherPublic }), token, {
      ...expected,
      role: "orchestrator",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
    await expect(verifyOrchestratorWorkerAssertion(publicKeySet, token, {
      ...expected,
      role: "orchestrator",
      actorId: "agent-beta",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });
});
