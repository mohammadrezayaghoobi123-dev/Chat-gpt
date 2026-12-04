import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyCompletionEvidence } from "../orchestrator-completion-evidence.js";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function fixture() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const keySet = JSON.stringify({
    completionKey1: {
      issuer: "trusted-evidence-authority",
      publicKey: encodeBase64Url(publicKey),
    },
  });
  const issuerPolicy = JSON.stringify(["trusted-evidence-authority"]);
  const claims = {
    purpose: "completion-evidence",
    audience: "orchestrator-ledger-completion-review",
    tenantId: "tenant-a",
    projectId: "project-a",
    taskId: "task-a",
    reviewRequestId: "review-a",
    evidenceId: "evidence-0001",
    source: {
      locator: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      contentDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    issuer: "trusted-evidence-authority",
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_800_000_060_000,
  };
  async function signed(overrides = {}) {
    const payloadClaims = { ...claims, ...overrides };
    const encoded = encodeBase64Url(new TextEncoder().encode(canonicalJson({ v: 1, ...payloadClaims })));
    const input = "v1.completionKey1." + encoded;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(input),
    ));
    return { ...payloadClaims, signature: input + "." + encodeBase64Url(signature) };
  }
  return { keySet, issuerPolicy, claims, signed };
}

const EXPECTED = {
  tenantId: "tenant-a",
  projectId: "project-a",
  taskId: "task-a",
  reviewRequestId: "review-a",
  nowMs: 1_800_000_030_000,
};

describe("completion evidence verifier", () => {
  it("accepts only a valid Ed25519 attestation bound to the exact review scope", async () => {
    const f = await fixture();
    const evidence = await f.signed();
    expect(evidence.signature.length).toBeGreaterThan(512);
    const verified = await verifyCompletionEvidence(f.keySet, f.issuerPolicy, evidence, EXPECTED);
    expect(verified).toMatchObject({
      purpose: "completion-evidence",
      audience: "orchestrator-ledger-completion-review",
      tenantId: EXPECTED.tenantId,
      projectId: EXPECTED.projectId,
      taskId: EXPECTED.taskId,
      reviewRequestId: EXPECTED.reviewRequestId,
      evidenceId: "evidence-0001",
      issuer: "trusted-evidence-authority",
      kid: "completionKey1",
    });
    expect(Object.isFrozen(verified)).toBe(true);
  });

  it("rejects cross-tenant, cross-project, cross-task, and cross-review substitution", async () => {
    const f = await fixture();
    const evidence = await f.signed();
    for (const expected of [
      { ...EXPECTED, tenantId: "tenant-b" },
      { ...EXPECTED, projectId: "project-b" },
      { ...EXPECTED, taskId: "task-b" },
      { ...EXPECTED, reviewRequestId: "review-b" },
    ]) {
      expect(await verifyCompletionEvidence(f.keySet, f.issuerPolicy, evidence, expected)).toBeNull();
    }
  });

  it("rejects invalid signatures, expired claims, excessive lifetime, and wrong purpose", async () => {
    const f = await fixture();
    const evidence = await f.signed();
    const tampered = { ...evidence, evidenceId: "evidence-substituted" };
    expect(await verifyCompletionEvidence(f.keySet, f.issuerPolicy, tampered, EXPECTED)).toBeNull();
    expect(await verifyCompletionEvidence(
      f.keySet, f.issuerPolicy,
      await f.signed({ expiresAt: EXPECTED.nowMs }),
      EXPECTED,
    )).toBeNull();
    expect(await verifyCompletionEvidence(
      f.keySet, f.issuerPolicy,
      await f.signed({ expiresAt: 1_800_001_000_000 }),
      EXPECTED,
    )).toBeNull();
    expect(await verifyCompletionEvidence(
      f.keySet, f.issuerPolicy,
      await f.signed({ purpose: "lease-reconciliation" }),
      EXPECTED,
    )).toBeNull();
  });

  it("fails closed for malformed key policy, duplicate JSON keys, unauthorized issuer, and unknown KID", async () => {
    const f = await fixture();
    const evidence = await f.signed();
    expect(await verifyCompletionEvidence(
      '{"completionKey1":{"issuer":"trusted-evidence-authority","issuer":"attacker","publicKey":"x"}}',
      f.issuerPolicy, evidence, EXPECTED,
    )).toBeNull();
    expect(await verifyCompletionEvidence(f.keySet, '["unapproved-authority"]', evidence, EXPECTED)).toBeNull();
    const unknownKid = { ...evidence, signature: evidence.signature.replace("completionKey1", "unknownKey1") };
    expect(await verifyCompletionEvidence(f.keySet, f.issuerPolicy, unknownKid, EXPECTED)).toBeNull();
  });

  it("rejects escaped duplicate JSON keys and malformed trailing policy content", async () => {
    const f = await fixture();
    const evidence = await f.signed();
    const duplicateEscapedIssuer =
      '{"completionKey1":{"issuer":"trusted-evidence-authority","\\u0069ssuer":"attacker","publicKey":"' +
      JSON.parse(f.keySet).completionKey1.publicKey + '"}}';
    expect(await verifyCompletionEvidence(
      duplicateEscapedIssuer, f.issuerPolicy, evidence, EXPECTED,
    )).toBeNull();
    expect(await verifyCompletionEvidence(
      f.keySet + " true", f.issuerPolicy, evidence, EXPECTED,
    )).toBeNull();
  });

  it("rejects unexpected claim fields and invalid source digests", async () => {
    const f = await fixture();
    expect(await verifyCompletionEvidence(
      f.keySet, f.issuerPolicy, await f.signed({ extra: "unbound" }), EXPECTED,
    )).toBeNull();
    expect(await verifyCompletionEvidence(
      f.keySet, f.issuerPolicy,
      await f.signed({ source: { locator: "mutable://latest", contentDigest: "not-a-digest" } }),
      EXPECTED,
    )).toBeNull();
  });
});
