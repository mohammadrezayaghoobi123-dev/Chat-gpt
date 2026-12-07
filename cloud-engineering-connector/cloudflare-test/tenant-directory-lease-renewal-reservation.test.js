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
      leaseRenewalReservationId: first.leaseRenewalReservationId,
      requestDigest: first.requestDigest,
      createdAt: first.createdAt,
    });

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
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

  it("denies a first reservation when membership revocation has already entered its serialized transition", async () => {
    const tenantId = "tenant-renew-revoke-first";
    const projectId = "project-renew-revoke-first";
    const taskId = "task-renew-revoke-first";
    const principalId = "principal-renew-revoke-first";
    const { adapters, membershipId } = await provisionMembership(tenantId, principalId);
    const pending = await beginRevocation(
      adapters, tenantId, principalId, "transition-renew-revoke-first",
    );
    expect(pending).toMatchObject({ pending: true, finalized: false });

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
