import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { createOrchestratorWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function transitionAssertion(keyPair, claims, kid = "transition-key-1") {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signedInput = `t1.${kid}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(signedInput),
  ));
  return `${signedInput}.${encodeBase64Url(signature)}`;
}

const RUNTIME_WORKER_ASSERTION_KEYS = JSON.stringify({
  "runtime-worker": "a".repeat(64),
});
const RUNTIME_WORKER_ASSERTION_KID = "runtime-worker";
const RUNTIME_SIGNING_KID = "runtime-key-1";

async function configuredLedger(name) {
  const ledger = env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const runtimeKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const runtimePrivateJwk = await crypto.subtle.exportKey("jwk", runtimeKeyPair.privateKey);
  const runtimePublicJwk = await crypto.subtle.exportKey("jwk", runtimeKeyPair.publicKey);
  delete runtimePublicJwk.d;
  const runtimePrivateKeys = JSON.stringify({ [RUNTIME_SIGNING_KID]: runtimePrivateJwk });
  const runtimePublicKeys = JSON.stringify({ [RUNTIME_SIGNING_KID]: runtimePublicJwk });
  const nowSeconds = Math.floor(Date.now() / 1000);
  const publicKey = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));
  await runInDurableObject(ledger, instance => {
    instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = canonicalJson({
      "transition-key-1": {
        notAfter: nowSeconds + 3600,
        notBefore: nowSeconds - 60,
        publicKey,
        purpose: "tenant-authorization-transition",
        status: "ACTIVE",
      },
    });
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = RUNTIME_WORKER_ASSERTION_KEYS;
    instance.env.ORCHESTRATOR_LEDGER_RUNTIME_ASSERTION_PUBLIC_KEYS = runtimePublicKeys;
  });
  const runtimeProofs = async (tenantId, transitionId, now = Date.now()) => {
    const workerAssertion = await createScheduledWorkerAssertion(
      RUNTIME_WORKER_ASSERTION_KEYS,
      RUNTIME_WORKER_ASSERTION_KID,
      {
        subject: "orchestrator-runtime",
        role: "system",
        operation: "applyMembershipRevocationFence",
        nowMs: now,
      },
    );
    const orchestratorAssertion = await createOrchestratorWorkerAssertion(
      runtimePrivateKeys,
      RUNTIME_SIGNING_KID,
      {
        subject: "orchestrator-runtime",
        operation: "applyMembershipRevocationFence",
        actorId: "tenant-directory-control",
        actorRole: "tenant_control",
        jti: "tenant-control-caller-jti-" + crypto.randomUUID(),
        tenantId,
        projectId: null,
        taskId: null,
        transitionId,
        nowMs: now,
      },
    );
    return { workerAssertion, orchestratorAssertion };
  };
  return { ledger, keyPair, runtimeProofs };
}

function claims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: "orchestrator-ledger",
    exp: now + 45,
    iat: now,
    iss: "tenant-directory-authorization",
    jti: "revocation-transition-jti-000001",
    membershipId: "membership-reviewer-01",
    nextAuthorizationEpoch: 1,
    nextMembershipVersion: 4,
    op: "revokeMembership",
    previousAuthorizationEpoch: 0,
    previousMembershipVersion: 3,
    principalId: "reviewer-principal-01",
    tenantId: "tenant-revocation-01",
    transitionId: "revocation-transition-000001",
    v: 1,
    ...overrides,
  };
}

describe("OrchestratorLedger atomic membership revocation fence", () => {
  it("applies a signed membership fence and persists one immutable transition receipt", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-apply");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const result = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      });
      expect(result).toMatchObject({
        applied: true,
        replay: false,
        transitionId: envelope.transitionId,
        fence: {
          tenantId: envelope.tenantId,
          membershipId: envelope.membershipId,
          principalId: envelope.principalId,
          membershipVersion: 4,
          authorizationEpoch: 1,
        },
      });
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT transition_id, tenant_id, membership_id, principal_id, membership_version, authorization_epoch FROM orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        envelope.tenantId, envelope.membershipId,
      ).one()).toMatchObject({
        transition_id: envelope.transitionId,
        tenant_id: envelope.tenantId,
        membership_id: envelope.membershipId,
        principal_id: envelope.principalId,
        membership_version: 4,
        authorization_epoch: 1,
      });
      expect(sql.exec(
        "SELECT transition_id, transition_jti, transition_key_id FROM orchestrator_membership_revocation_receipts WHERE transition_id=?",
        envelope.transitionId,
      ).one()).toEqual({
        transition_id: envelope.transitionId,
        transition_jti: envelope.jti,
        transition_key_id: "transition-key-1",
      });
      expect(() => sql.exec(
        "UPDATE orchestrator_membership_revocation_receipts SET principal_id='forged' WHERE transition_id=?",
        envelope.transitionId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_membership_revocation_receipts WHERE transition_id=?",
        envelope.transitionId,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_membership_revocation_receipts " +
          "SELECT * FROM orchestrator_membership_revocation_receipts WHERE transition_id=?",
        envelope.transitionId,
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_membership_authorization_fences SET membership_version=5, " +
          "authorization_epoch=2, transition_id='unsigned-direct-update', updated_at=updated_at+1 " +
          "WHERE tenant_id=? AND membership_id=?",
        envelope.tenantId, envelope.membershipId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        envelope.tenantId, envelope.membershipId,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_membership_authorization_fences " +
          "SELECT * FROM orchestrator_membership_authorization_fences WHERE tenant_id=? AND membership_id=?",
        envelope.tenantId, envelope.membershipId,
      )).toThrow();

      instance.ensureSchema();
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version=25",
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_revocation_receipts WHERE transition_id=?",
        envelope.transitionId,
      ).one().count).toBe(1);
      expect(instance.ping()).toMatchObject({
        ok: true,
        schemaVersion: 34,
        storage: { membershipFenceIntegrity: true },
      });
    });
  });

  it("replays the same transition receipt and rejects transition-ID payload substitution", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-replay");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const first = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion, expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId, ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      });
      const replay = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion, expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId, ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      });
      expect(first.applied).toBe(true);
      expect(replay).toMatchObject({ applied: true, replay: true, transitionId: envelope.transitionId });
      expect(replay.receipt.receiptId).toBe(first.receipt.receiptId);

      const refreshedIssuedAt = Math.floor(Date.now() / 1000) + 1;
      const refreshedAssertion = await transitionAssertion(keyPair, {
        ...envelope,
        iat: refreshedIssuedAt,
        exp: refreshedIssuedAt + 60,
        jti: "revocation-transition-jti-000009",
      });
      const refreshedReplay = await instance.applyMembershipRevocationFence({
        transitionAssertion: refreshedAssertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      });
      expect(refreshedReplay).toMatchObject({
        applied: true,
        replay: true,
        transitionId: envelope.transitionId,
      });
      expect(refreshedReplay.receipt.receiptId).toBe(first.receipt.receiptId);

      const substituted = await transitionAssertion(keyPair, {
        ...envelope,
        previousAuthorizationEpoch: 1,
        nextAuthorizationEpoch: 2,
        previousMembershipVersion: 4,
        nextMembershipVersion: 5,
      });
      await expect(instance.applyMembershipRevocationFence({
        transitionAssertion: substituted,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      })).resolves.toMatchObject({ applied: false, reason: "TRANSITION_ID_CONFLICT" });
      const reusedJti = await transitionAssertion(keyPair, {
        ...envelope,
        transitionId: "revocation-transition-000003",
        previousMembershipVersion: 4,
        nextMembershipVersion: 5,
        previousAuthorizationEpoch: 1,
        nextAuthorizationEpoch: 2,
      });
      await expect(instance.applyMembershipRevocationFence({
        transitionAssertion: reusedJti,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: "revocation-transition-000003",
        ...(await runtimeProofs(envelope.tenantId, "revocation-transition-000003")),
        now: Date.now(),
      })).resolves.toMatchObject({ applied: false, reason: "TRANSITION_ID_CONFLICT" });
    });
  });

  it("rejects TenantDirectory assertions unless both Runtime proofs are present", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-runtime-required");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const proofs = await runtimeProofs(envelope.tenantId, envelope.transitionId);
      const missingWorkerProof = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        orchestratorAssertion: proofs.orchestratorAssertion,
        now: Date.now(),
      });
      expect(missingWorkerProof).toEqual({
        applied: false, replay: false, reason: "AUTHENTICATED_WORKER_REQUIRED",
      });

      const missingOrchestratorProof = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        workerAssertion: proofs.workerAssertion,
        now: Date.now(),
      });
      expect(missingOrchestratorProof).toEqual({
        applied: false, replay: false, reason: "AUTHENTICATED_WORKER_REQUIRED",
      });

      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: false, reason: "RECEIPT_NOT_FOUND",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_authorization_fences",
      ).one().count).toBe(0);
    });
  });

  it("consumes the exact Runtime HMAC JTI atomically and rejects replay of that assertion pair", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-runtime-jti-once");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const proofs = await runtimeProofs(envelope.tenantId, envelope.transitionId);
      const first = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...proofs,
        now: Date.now(),
      });
      expect(first).toMatchObject({ applied: true, replay: false, transitionId: envelope.transitionId });

      const replay = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...proofs,
        now: Date.now(),
      });
      expect(replay).toEqual({
        applied: false, replay: false, reason: "AUTHENTICATED_WORKER_REQUIRED",
      });
      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: true, receipt: {
          transitionId: envelope.transitionId,
          tenantId: envelope.tenantId,
          membershipId: envelope.membershipId,
          principalId: envelope.principalId,
        },
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_revocation_receipts WHERE transition_id = ?",
        envelope.transitionId,
      ).one().count).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_authorization_fences WHERE tenant_id = ?",
        envelope.tenantId,
      ).one().count).toBe(1);
    });
  });

  it("fails closed when the Runtime-provided tenant or transition scope is absent", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-required-scope");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const missingTenant = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTransitionId: envelope.transitionId,
        now: Date.now(),
      });
      const missingTransition = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        now: Date.now(),
      });
      expect(missingTenant).toEqual({ applied: false, replay: false, reason: "INVALID_TRANSITION_INPUT" });
      expect(missingTransition).toEqual({ applied: false, replay: false, reason: "INVALID_TRANSITION_INPUT" });
      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: false, reason: "RECEIPT_NOT_FOUND",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_authorization_fences",
      ).one().count).toBe(0);
    });
  });

  it("rejects a valid signed assertion outside the Runtime-selected tenant or transition scope before mutation", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-scope-binding");
    const envelope = claims();
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      const wrongTenant = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: "tenant-other-scope",
        expectedTransitionId: envelope.transitionId,
        ...(await runtimeProofs("tenant-other-scope", envelope.transitionId)),
        now: Date.now(),
      });
      expect(wrongTenant).toEqual({ applied: false, replay: false, reason: "TRANSITION_SCOPE_MISMATCH" });

      const wrongTransition = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: "different-transition",
        ...(await runtimeProofs(envelope.tenantId, "different-transition")),
        now: Date.now(),
      });
      expect(wrongTransition).toEqual({ applied: false, replay: false, reason: "TRANSITION_SCOPE_MISMATCH" });

      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: false,
        reason: "RECEIPT_NOT_FOUND",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_membership_authorization_fences",
      ).one().count).toBe(0);
    });
  });

  it("rejects stale or skipped membership and authorization epochs", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-order");
    const first = claims();
    const second = claims({
      jti: "revocation-transition-jti-000002",
      transitionId: "revocation-transition-000002",
      previousMembershipVersion: 3,
      nextMembershipVersion: 4,
      previousAuthorizationEpoch: 0,
      nextAuthorizationEpoch: 1,
    });
    const firstAssertion = await transitionAssertion(keyPair, first);
    const secondAssertion = await transitionAssertion(keyPair, second);
    await runInDurableObject(ledger, async instance => {
      expect((await instance.applyMembershipRevocationFence({
        transitionAssertion: firstAssertion, expectedTenantId: first.tenantId,
        expectedTransitionId: first.transitionId, ...(await runtimeProofs(first.tenantId, first.transitionId)),
        now: Date.now(),
      })).applied).toBe(true);
      await expect(instance.applyMembershipRevocationFence({
        transitionAssertion: secondAssertion, expectedTenantId: second.tenantId,
        expectedTransitionId: second.transitionId, ...(await runtimeProofs(second.tenantId, second.transitionId)),
        now: Date.now(),
      })).resolves.toMatchObject({ applied: false, reason: "AUTHORIZATION_EPOCH_CONFLICT" });
    });
  });

  it("fails closed when the transition authority is not configured or the signature is invalid", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("membership-revocation-fence-no-authority"),
    );
    await runInDurableObject(ledger, async instance => {
      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = "";
      await expect(instance.applyMembershipRevocationFence({
        transitionAssertion: "t1.invalid.payload.signature",
        expectedTenantId: "tenant-revocation-01",
        expectedTransitionId: "revocation-transition-000001",
        now: Date.now(),
      })).resolves.toMatchObject({ applied: false, reason: "TRANSITION_AUTHORITY_NOT_CONFIGURED" });
    });
  });

  it("rejects an invalid Ed25519 signature when the transition authority is configured", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-fence-invalid-signature");
    const assertion = await transitionAssertion(keyPair, claims());
    const parts = assertion.split(".");
    parts[3] = (parts[3].startsWith("A") ? "B" : "A") + parts[3].slice(1);
    await runInDurableObject(ledger, async instance => {
      await expect(instance.applyMembershipRevocationFence({
        transitionAssertion: parts.join("."),
        expectedTenantId: "tenant-revocation-01",
        expectedTransitionId: "revocation-transition-000001",
        ...(await runtimeProofs("tenant-revocation-01", "revocation-transition-000001")),
        now: Date.now(),
      })).resolves.toMatchObject({ applied: false, reason: "AUTHENTICATED_TRANSITION_REQUIRED" });
    });
  });

  it("fails readiness closed when a committed v25 migration is missing an integrity trigger", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("membership-revocation-fence-corrupt-schema"),
    );
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec(
        "DROP TRIGGER orchestrator_membership_revocation_receipts_no_replace",
      );
      expect(() => instance.ensureSchema()).toThrow();
      expect(instance.ping()).toMatchObject({
        ok: false,
        schemaVersion: 34,
        storage: { membershipFenceIntegrity: false },
      });
    });
  });


  it("returns only the immutable receipt persisted for the exact transition ID", async () => {
    const { ledger, keyPair, runtimeProofs } = await configuredLedger("membership-revocation-receipt-lookup");
    const envelope = claims({
      tenantId: "tenant-revocation-receipt-lookup",
      transitionId: "revocation-receipt-lookup-000001",
      jti: "revocation-receipt-lookup-jti-000001",
    });
    const assertion = await transitionAssertion(keyPair, envelope);
    await runInDurableObject(ledger, async instance => {
      expect(instance.getMembershipRevocationReceipt({ transitionId: "" })).toMatchObject({
        found: false,
        reason: "INVALID_TRANSITION_ID",
      });
      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: false,
        reason: "RECEIPT_NOT_FOUND",
      });
      const applied = await instance.applyMembershipRevocationFence({
        transitionAssertion: assertion,
        expectedTenantId: envelope.tenantId,
        expectedTransitionId: envelope.transitionId,
        ...(await runtimeProofs(envelope.tenantId, envelope.transitionId)),
        now: Date.now(),
      });
      expect(applied).toMatchObject({ applied: true, replay: false, transitionId: envelope.transitionId });
      expect(instance.getMembershipRevocationReceipt({ transitionId: envelope.transitionId })).toMatchObject({
        found: true,
        receipt: {
          receiptId: applied.receipt.receiptId,
          transitionId: envelope.transitionId,
          tenantId: envelope.tenantId,
          membershipId: envelope.membershipId,
          principalId: envelope.principalId,
          previousMembershipVersion: envelope.previousMembershipVersion,
          membershipVersion: envelope.nextMembershipVersion,
          previousAuthorizationEpoch: envelope.previousAuthorizationEpoch,
          authorizationEpoch: envelope.nextAuthorizationEpoch,
          payloadDigest: applied.receipt.payloadDigest,
        },
      });
    });
  });

});
