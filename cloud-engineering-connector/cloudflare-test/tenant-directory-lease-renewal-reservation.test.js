import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { configureMembershipRevocationTransitionSigner } from "./membership-revocation-test-helper.js";

const KEY_SET = JSON.stringify({ test: "e".repeat(64) });

function adaptersFor(tenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
}

async function configureDirectory(tenantId) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = KEY_SET;
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
  });
  await configureMembershipRevocationTransitionSigner(tenantId, "td-lease-renewal-test-key");
  return stub;
}

async function adminAssertion(operation, tenantId, nowMs, target) {
  return createTenantDirectoryAdminAssertion(KEY_SET, "test", {
    subject: "tenant-directory-provisioner",
    operation,
    tenantId,
    projectId: null,
    nowMs,
    target,
  });
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function provisionMembership(tenantId, principalId) {
  await configureDirectory(tenantId);
  const adapters = adaptersFor(tenantId);
  const membershipId = "membership-" + principalId;
  const now = Date.now();
  const result = await adapters.provisioningStore.upsertMembership({
    assertion: await adminAssertion("upsertMembership", tenantId, now, {
      principalId,
      membershipId,
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
    }),
    tenantId,
    principalId,
    membershipId,
    role: "tenant-member",
    status: "active",
    expectedVersion: 0,
    now,
  });
  expect(result).toMatchObject({ status: "active", version: 1, membershipId });
  return { adapters, stub: env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId)), membershipId };
}

function expectExactPermitReplay(replay, first) {
  expect(replay).toMatchObject({
    reserved: true,
    replay: true,
    leaseRenewalReservationId: first.leaseRenewalReservationId,
    requestDigest: first.requestDigest,
    createdAt: first.createdAt,
    permitIssued: true,
    leaseRenewalPermitKey: { keyId: first.leaseRenewalPermitKey.keyId },
  });
  expect(replay.leaseRenewalPermit).toBe(first.leaseRenewalPermit);
  expect(replay.leaseRenewalPermitJti).toBe(first.leaseRenewalPermitJti);
}

async function makeRenewalInput({
  tenantId,
  projectId,
  taskId,
  principalId,
  membershipId,
  membershipVersion = 1,
  workerId = "worker-renewal-a",
  action = "task.execute",
  taskDigest,
  taskVersion = 4,
  taskState = "RUNNING",
  leaseWorkerId = workerId,
  leaseGeneration = 3,
  leaseUntil = Date.now() + 120_000,
  leaseMs = 30_000,
  renewalOperationId = "renewal-operation-a",
  leaseRenewalReservationId = "lease-renewal-reservation-a",
}) {
  const normalizedTaskDigest = taskDigest ?? await sha256("task:" + taskId);
  const request = {
    tenantId,
    projectId,
    taskId,
    principalId,
    membershipId,
    membershipVersion,
    workerId,
    action,
    taskDigest: normalizedTaskDigest,
    taskVersion,
    taskState,
    leaseWorkerId,
    leaseGeneration,
    leaseUntil,
    leaseMs,
    renewalOperationId,
    leaseRenewalReservationId,
  };
  const requestDigest = await sha256Canonical(request);
  const assertion = await createAgentWorkerAssertion(KEY_SET, "test", {
    subject: "orchestrator-ledger",
    operation: "reserveLeaseRenewal",
    tenantId,
    projectId,
    taskId,
    requestDigest,
    leaseRenewalReservationId,
    nowMs: Date.now(),
  });
  return { ...request, assertion, requestDigest };
}

async function beginRevocation(adapters, tenantId, principalId, transitionId) {
  const now = Date.now();
  return adapters.provisioningStore.beginMembershipRevocation({
    assertion: await adminAssertion("beginMembershipRevocation", tenantId, now, {
      principalId,
      expectedVersion: 1,
      transitionId,
    }),
    tenantId,
    principalId,
    expectedVersion: 1,
    transitionId,
    now,
  });
}

describe("TenantDirectory serialized Lease-renewal reservations", () => {
  it("persists one immutable reservation and returns the same snapshot on exact retry", async () => {
    const tenantId = "tenant-renew-reservation-a";
    const projectId = "project-renew-reservation-a";
    const taskId = "task-renew-reservation-a";
    const principalId = "principal-renew-reservation-a";
    const { adapters, stub, membershipId } = await provisionMembership(tenantId, principalId);
    const input = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
    });

    const first = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(first).toMatchObject({
      reserved: true,
      replay: false,
      tenantId,
      projectId,
      taskId,
      principalId,
      membershipId,
      membershipVersion: 1,
      workerId: input.workerId,
      leaseWorkerId: input.leaseWorkerId,
      leaseGeneration: input.leaseGeneration,
      leaseUntil: input.leaseUntil,
      leaseMs: input.leaseMs,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
      requestDigest: input.requestDigest,
    });
    expect(first.createdAt).toEqual(expect.any(Number));
    expect(first).toMatchObject({
      permitIssued: true,
      leaseRenewalPermitKey: {
        algorithm: "Ed25519",
        status: "active",
        keyId: expect.any(String),
        publicKey: expect.any(String),
      },
      leaseRenewalPermitIssuedAt: expect.any(Number),
      leaseRenewalPermitExpiresAt: expect.any(Number),
      leaseRenewalPermitJti: expect.stringMatching(/^lrp-/),
    });
    expect(first.leaseRenewalPermit).toMatch(/^lrp1\.[A-Za-z0-9._-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const permitParts = first.leaseRenewalPermit.split(".");
    const claimsText = new TextDecoder().decode(decodeBase64Url(permitParts[2]));
    const claims = JSON.parse(claimsText);
    expect(claims).toMatchObject({
      v: 1,
      iss: "tenant-directory",
      aud: "orchestrator-ledger",
      sub: principalId,
      tenantId,
      projectId,
      taskId,
      taskDigest: input.taskDigest,
      membershipId,
      membershipVersion: 1,
      workerId: input.workerId,
      action: input.action,
      taskVersion: input.taskVersion,
      taskState: input.taskState,
      leaseWorkerId: input.leaseWorkerId,
      leaseGeneration: input.leaseGeneration,
      leaseUntil: input.leaseUntil,
      leaseMs: input.leaseMs,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
      requestDigest: input.requestDigest,
    });
    expect(claims.jti).toBe(first.leaseRenewalPermitJti);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(30);
    expect(claims.exp * 1000).toBeLessThanOrEqual(first.expiresAt);
    const publicKeyBytes = Uint8Array.from(
      atob(first.leaseRenewalPermitKey.publicKey),
      character => character.charCodeAt(0),
    );
    const publicKey = await crypto.subtle.importKey(
      "raw", publicKeyBytes, { name: "Ed25519" }, false, ["verify"],
    );
    const signatureBytes = decodeBase64Url(permitParts[3]);
    const validSignature = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signatureBytes,
      new TextEncoder().encode(permitParts.slice(0, 3).join(".")),
    );
    expect(validSignature).toBe(true);
    publicKeyBytes.fill(0);
    signatureBytes.fill(0);

    // Cross a wall-clock second so a re-signing implementation would change
    // iat/exp and therefore the token bytes. Replay must return the persisted
    // original signed token, not mint a second permit for the same operation.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    const exactRetry = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil,
      leaseMs: input.leaseMs,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
    });
    const concurrentRetry = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil,
      leaseMs: input.leaseMs,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
    });
    const [replay, concurrentReplay] = await Promise.all([
      adapters.leaseRenewalStore.reserveLeaseRenewal(exactRetry),
      adapters.leaseRenewalStore.reserveLeaseRenewal(concurrentRetry),
    ]);
    expect(replay.leaseRenewalPermit).toMatch(/^lrp1\./);
    expectExactPermitReplay(replay, first);
    expectExactPermitReplay(concurrentReplay, first);

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const persistedPermits = sql.exec(
        "SELECT lease_renewal_reservation_id, request_digest, permit_token, key_id, algorithm, " +
        "issued_at, expires_at, permit_jti FROM tenant_directory_lease_renewal_permits " +
        "WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      ).toArray();
      expect(persistedPermits).toHaveLength(1);
      expect(persistedPermits[0]).toMatchObject({
        lease_renewal_reservation_id: input.leaseRenewalReservationId,
        request_digest: input.requestDigest,
        permit_token: first.leaseRenewalPermit,
        key_id: first.leaseRenewalPermitKey.keyId,
        algorithm: "Ed25519",
        permit_jti: first.leaseRenewalPermitJti,
      });
      expect(() => sql.exec(
        "UPDATE tenant_directory_lease_renewal_permits SET permit_token='tampered' " +
        "WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_directory_lease_renewal_permits WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      )).toThrow();
      const rows = sql.exec(
        "SELECT lease_renewal_reservation_id, renewal_operation_id, request_digest, lease_until, lease_generation " +
        "FROM tenant_directory_lease_renewal_reservations WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      ).toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        lease_renewal_reservation_id: input.leaseRenewalReservationId,
        renewal_operation_id: input.renewalOperationId,
        request_digest: input.requestDigest,
        lease_until: input.leaseUntil,
        lease_generation: input.leaseGeneration,
      });
      expect(() => sql.exec(
        "UPDATE tenant_directory_lease_renewal_reservations SET lease_worker_id='attacker' " +
        "WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_directory_lease_renewal_reservations WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      )).toThrow();
    });
  });

  it("recovers a committed renewal reservation after the Admission Signer becomes available", async () => {
    const tenantId = "tenant-renew-signer-outage";
    const projectId = "project-renew-signer-outage";
    const taskId = "task-renew-signer-outage";
    const principalId = "principal-renew-signer-outage";
    const { adapters, stub, membershipId } = await provisionMembership(tenantId, principalId);
    const input = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
    });

    let originalSigner;
    await runInDurableObject(stub, instance => {
      originalSigner = instance.env.ADMISSION_SIGNER;
      expect(typeof originalSigner?.fetch).toBe("function");
      instance.env.ADMISSION_SIGNER = {
        fetch: async () => { throw new Error("synthetic renewal signer outage"); },
      };
    });

    const unavailable = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(unavailable).toMatchObject({
      reserved: true,
      replay: false,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
      permitIssued: false,
      leaseRenewalPermit: null,
      permitErrorCode: "LEASE_RENEWAL_SIGNER_UNAVAILABLE",
    });

    await runInDurableObject(stub, instance => {
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_lease_renewal_reservations WHERE lease_renewal_reservation_id=?",
        input.leaseRenewalReservationId,
      ).one().count).toBe(1);
      instance.env.ADMISSION_SIGNER = originalSigner;
    });

    const recovered = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(recovered).toMatchObject({
      reserved: true,
      replay: true,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
      requestDigest: input.requestDigest,
      permitIssued: true,
      leaseRenewalPermitJti: expect.stringMatching(/^lrp-/),
    });
    expect(recovered.leaseRenewalPermit).toMatch(/^lrp1\./);
  });

  it("denies a first reservation when membership revocation has already entered its serialized transition", async () => {
    const tenantId = "tenant-renew-revoke-first";
    const projectId = "project-renew-revoke-first";
    const taskId = "task-renew-revoke-first";
    const principalId = "principal-renew-revoke-first";
    const { adapters, membershipId } = await provisionMembership(tenantId, principalId);
    const pending = await beginRevocation(
      adapters, tenantId, principalId, "transition-renew-revoke-first",
    );
    expect(pending).toMatchObject({ pending: true });

    const input = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
    });
    const result = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(result).toMatchObject({
      reserved: false,
      reason: "LEASE_RENEWAL_AUTHORIZATION_STALE",
    });
  });

  it("preserves a reserve-first authorization on exact replay but denies every new post-revocation reservation", async () => {
    const tenantId = "tenant-renew-reserve-first";
    const projectId = "project-renew-reserve-first";
    const taskId = "task-renew-reserve-first";
    const principalId = "principal-renew-reserve-first";
    const { adapters, membershipId } = await provisionMembership(tenantId, principalId);
    const input = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
    });

    const first = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(first).toMatchObject({ reserved: true, replay: false });
    await beginRevocation(
      adapters, tenantId, principalId, "transition-renew-reserve-first",
    );

    const exactRetry = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil,
      leaseMs: input.leaseMs,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
    });
    const replay = await adapters.leaseRenewalStore.reserveLeaseRenewal(exactRetry);
    expect(replay).toMatchObject({
      reserved: true,
      replay: true,
      requestDigest: first.requestDigest,
      createdAt: first.createdAt,
    });

    const nextOperation = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil,
      renewalOperationId: "renewal-operation-after-revoke",
      leaseRenewalReservationId: "lease-renewal-reservation-after-revoke",
    });
    const denied = await adapters.leaseRenewalStore.reserveLeaseRenewal(nextOperation);
    expect(denied).toMatchObject({
      reserved: false,
      reason: "LEASE_RENEWAL_AUTHORIZATION_STALE",
    });
  });

  it("rejects reservation-ID substitution and operation-ID reuse with a different reservation", async () => {
    const tenantId = "tenant-renew-reservation-conflict";
    const projectId = "project-renew-reservation-conflict";
    const taskId = "task-renew-reservation-conflict";
    const principalId = "principal-renew-reservation-conflict";
    const { adapters, membershipId } = await provisionMembership(tenantId, principalId);
    const input = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
    });
    const first = await adapters.leaseRenewalStore.reserveLeaseRenewal(input);
    expect(first).toMatchObject({ reserved: true, replay: false });

    const substitutedSnapshot = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil + 1,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: input.leaseRenewalReservationId,
    });
    expect(await adapters.leaseRenewalStore.reserveLeaseRenewal(substitutedSnapshot))
      .toMatchObject({
        reserved: false,
        conflict: true,
        reason: "LEASE_RENEWAL_RESERVATION_CONFLICT",
      });

    const substitutedReservation = await makeRenewalInput({
      tenantId, projectId, taskId, principalId, membershipId,
      leaseUntil: input.leaseUntil,
      renewalOperationId: input.renewalOperationId,
      leaseRenewalReservationId: "lease-renewal-reservation-substituted",
    });
    expect(await adapters.leaseRenewalStore.reserveLeaseRenewal(substitutedReservation))
      .toMatchObject({
        reserved: false,
        conflict: true,
        reason: "LEASE_RENEWAL_OPERATION_CONFLICT",
      });
  });
});
