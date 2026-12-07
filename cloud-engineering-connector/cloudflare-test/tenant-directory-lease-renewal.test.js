import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { runInDurableObject } from "cloudflare:test";
import { configureMembershipRevocationTransitionSigner } from "./membership-revocation-test-helper.js";

const KEY_SET = JSON.stringify({ test: "f".repeat(64) });

function adaptersFor(tenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
}

async function configureDirectory(tenantId) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = KEY_SET;
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
  });
  await configureMembershipRevocationTransitionSigner(tenantId, "td-lease-renewal-key");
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

async function provisionMembership(tenantId, principalId) {
  const adapters = adaptersFor(tenantId);
  const now = Date.now();
  const membershipId = "membership-" + principalId;
  const target = {
    principalId,
    membershipId,
    role: "tenant-member",
    status: "active",
    expectedVersion: 0,
  };
  return adapters.provisioningStore.upsertMembership({
    tenantId,
    ...target,
    now,
    assertion: await adminAssertion("upsertMembership", tenantId, now, target),
  });
}

async function makeRenewalReservationInput({
  tenantId,
  projectId,
  principalId,
  taskId,
  workerId = "worker-" + taskId,
  membershipId = "membership-" + principalId,
  membershipVersion = 1,
  taskDigest = "a".repeat(64),
  taskVersion = 3,
  taskState = "RUNNING",
  leaseGeneration = 2,
  leaseWorkerId = workerId,
  observedLeaseUntil = Date.now() + 120_000,
  requestedLeaseMs = 60_000,
  renewalOperationId = "renewal-operation-" + taskId,
  leaseRenewalReservationId = "lease-renewal-reservation-" + taskId,
  now = Date.now(),
} = {}) {
  const request = {
    tenantId,
    projectId,
    principalId,
    taskId,
    membershipId,
    membershipVersion,
    workerId,
    action: "task.execute",
    taskDigest,
    taskVersion,
    taskState,
    leaseGeneration,
    leaseWorkerId,
    observedLeaseUntil,
    requestedLeaseMs,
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
    nowMs: now,
  });
  return { ...request, requestDigest, assertion, now };
}

async function beginRevocation(tenantId, principalId, transitionId) {
  const adapters = adaptersFor(tenantId);
  const now = Date.now();
  const target = { principalId, expectedVersion: 1, transitionId };
  return adapters.provisioningStore.beginMembershipRevocation({
    tenantId,
    ...target,
    now,
    assertion: await adminAssertion("beginMembershipRevocation", tenantId, now, target),
  });
}

describe("TenantDirectory Lease-renewal reservation authority", () => {
  it("denies a new Lease-renewal reservation when membership revocation commits first", async () => {
    const tenantId = "tenant-renewal-revoke-first";
    const projectId = "project-renewal-revoke-first";
    const principalId = "principal-renewal-revoke-first";
    const taskId = "task-renewal-revoke-first";
    await configureDirectory(tenantId);
    await provisionMembership(tenantId, principalId);

    const revoked = await beginRevocation(tenantId, principalId, "transition-renewal-revoke-first");
    expect(revoked).toMatchObject({ pending: true, replay: false });

    const input = await makeRenewalReservationInput({
      tenantId, projectId, principalId, taskId,
    });
    const directory = adaptersFor(tenantId);
    const result = await directory.leaseRenewalStore.reserveLeaseRenewal(input);

    expect(result).toMatchObject({
      reserved: false,
      reason: "LEASE_RENEWAL_AUTHORIZATION_STALE",
    });
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const rows = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT lease_renewal_reservation_id FROM tenant_directory_lease_renewal_reservations WHERE tenant_id=?",
      tenantId,
    ).toArray());
    expect(rows).toEqual([]);
  });

  it("replays the exact immutable Lease-renewal reservation after a later revocation", async () => {
    const tenantId = "tenant-renewal-reserve-first";
    const projectId = "project-renewal-reserve-first";
    const principalId = "principal-renewal-reserve-first";
    const taskId = "task-renewal-reserve-first";
    await configureDirectory(tenantId);
    await provisionMembership(tenantId, principalId);

    const directory = adaptersFor(tenantId);
    const firstInput = await makeRenewalReservationInput({
      tenantId, projectId, principalId, taskId,
    });
    const first = await directory.leaseRenewalStore.reserveLeaseRenewal(firstInput);
    expect(first).toMatchObject({
      reserved: true,
      replay: false,
      leaseRenewalReservationId: firstInput.leaseRenewalReservationId,
      requestDigest: firstInput.requestDigest,
    });

    const revoked = await beginRevocation(
      tenantId, principalId, "transition-renewal-reserve-first",
    );
    expect(revoked).toMatchObject({ pending: true, replay: false });

    const retryInput = await makeRenewalReservationInput({
      tenantId,
      projectId,
      principalId,
      taskId,
      workerId: firstInput.workerId,
      membershipId: firstInput.membershipId,
      membershipVersion: firstInput.membershipVersion,
      taskDigest: firstInput.taskDigest,
      taskVersion: firstInput.taskVersion,
      taskState: firstInput.taskState,
      leaseGeneration: firstInput.leaseGeneration,
      leaseWorkerId: firstInput.leaseWorkerId,
      observedLeaseUntil: firstInput.observedLeaseUntil,
      requestedLeaseMs: firstInput.requestedLeaseMs,
      renewalOperationId: firstInput.renewalOperationId,
      leaseRenewalReservationId: firstInput.leaseRenewalReservationId,
    });
    expect(retryInput.requestDigest).toBe(firstInput.requestDigest);

    const replay = await directory.leaseRenewalStore.reserveLeaseRenewal(retryInput);
    expect(replay).toMatchObject({
      reserved: true,
      replay: true,
      leaseRenewalReservationId: firstInput.leaseRenewalReservationId,
      requestDigest: firstInput.requestDigest,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const rows = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT lease_renewal_reservation_id, request_digest FROM tenant_directory_lease_renewal_reservations WHERE tenant_id=?",
      tenantId,
    ).toArray());
    expect(rows).toEqual([{
      lease_renewal_reservation_id: firstInput.leaseRenewalReservationId,
      request_digest: firstInput.requestDigest,
    }]);
  });
});
