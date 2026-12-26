import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Canonical } from "../orchestrator-protocol.js";
import {
  createAgentWorkerAssertion,
} from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import {
  configureMembershipRevocationRuntimeProofs,
  configureMembershipRevocationTransitionSigner,
} from "./membership-revocation-test-helper.js";

let NOW;
beforeEach(() => { NOW = Date.now(); });
const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-alpha";
const PROJECT_ID = "project-red";
const WORKER_ID = "worker-a";
const SCHEDULER_ID = "orchestrator-scheduler";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function createScheduledTask(instance, taskId) {
  return createTaskWithAdmission(instance, {
    task: {
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      state: "SCHEDULED", version: 1, createdAt: NOW, updatedAt: NOW,
      executorId: WORKER_ID, agentRound: 0,
    },
    idempotencyKey: "idempotency-" + taskId,
    inputHash: "d".repeat(64),
    now: NOW,
    workerKeySet: KEY_SET,
    provisionExecutionStart: true,
  });
}

async function assertionFor(operation, taskId, now, claimOperationId = "claim-" + taskId + "-" + now) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    ...(operation === "claimTask" ? { claimOperationId } : {}),
    nowMs: now,
  });
}

async function claim(instance, taskId, now) {
  const claimOperationId = "claim-" + taskId + "-" + now;
  const workerAssertion = await assertionFor("claimTask", taskId, now, claimOperationId);
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    return await instance.claimTask({
      taskId,
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workerId: WORKER_ID,
      workerAssertion,
      claimOperationId,
      leaseMs: 30_000,
      now,
    });
  } finally {
    wallClock.mockRestore();
  }
}

function persistedLease(instance, taskId) {
  return instance.ctx.storage.sql.exec(
    "SELECT task_id, worker_id, lease_generation, lease_until, updated_at FROM orchestrator_execution_leases WHERE task_id = ?",
    taskId,
  ).toArray()[0] ?? null;
}


describe("OrchestratorLedger Lease renewal eligibility and fencing", () => {

  it("consumes a Directory-signed renewal Permit once and replays the persisted result without extending twice", async () => {
    const ledger = ledgerFor("lease-renewal-permit-consumption");
    await runInDurableObject(ledger, async instance => {
      const taskId = "permit-consumption-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 1;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const before = persistedLease(instance, taskId);
      const renewNow = claimNow + 2;
      const workerAssertion = await assertionFor("renewLease", taskId, renewNow);
      const renewalOperationId = "renewal-operation-permit-consumption-001";
      const first = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        renewalOperationId,
        now: renewNow,
      });

      expect(first, JSON.stringify(first)).toMatchObject({
        renewed: true,
        replay: false,
        leaseGeneration: 1,
        renewalOperationId,
      });
      expect(first.leaseRenewalReservationId).toMatch(/^lr-/);
      expect(first.permitJti).toMatch(/^lrp-/);
      expect(first.leaseUntil).toBeGreaterThan(before.lease_until);
      const committed = persistedLease(instance, taskId);
      expect(committed.lease_until).toBe(first.leaseUntil);

      const replay = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        renewalOperationId,
        now: renewNow,
      });
      expect(replay).toMatchObject({
        renewed: true,
        replay: true,
        leaseGeneration: 1,
        renewalOperationId,
        leaseRenewalReservationId: first.leaseRenewalReservationId,
        permitJti: first.permitJti,
        leaseUntil: first.leaseUntil,
      });
      expect(persistedLease(instance, taskId)).toEqual(committed);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts WHERE lease_renewal_reservation_id = ?",
        first.leaseRenewalReservationId,
      ).one().count).toBe(1);
    });
  });

  it("consumes a reserve-first renewal Permit after revocation and Ledger fence projection", async () => {
    const ledger = ledgerFor("lease-renewal-reserve-first-revocation");
    const { registry } = await configureMembershipRevocationTransitionSigner(
      TENANT_ID,
      "renewal-reserve-first-key",
      { configureLedger: false },
    );
    await runInDurableObject(ledger, async instance => {
      const taskId = "reserve-first-revocation-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 1;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = registry;
      const renewalNow = Date.now() + 1_000;
      const renewalClock = vi.spyOn(Date, "now").mockReturnValue(renewalNow);
      try {
        const task = instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID });
        const admission = instance.ctx.storage.sql.exec(
          "SELECT principal_id, membership_id, membership_version, action, task_digest " +
            "FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
          taskId, TENANT_ID, PROJECT_ID,
        ).one();
        const lease = persistedLease(instance, taskId);
        const leaseMs = 60_000;
        const renewalOperationId = "renewal-operation-reserve-first-revocation-0001";
        const requestIdentity = {
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          taskId,
          principalId: admission.principal_id,
          membershipId: admission.membership_id,
          membershipVersion: admission.membership_version,
          workerId: WORKER_ID,
          action: admission.action,
          taskDigest: admission.task_digest,
          taskVersion: task.version,
          taskState: task.state,
          leaseWorkerId: lease.worker_id,
          leaseGeneration: lease.lease_generation,
          leaseUntil: lease.lease_until,
          leaseMs,
          renewalOperationId,
        };
        const leaseRenewalReservationId = "lr-" + await sha256Canonical(requestIdentity);
        const request = { ...requestIdentity, leaseRenewalReservationId };
        const requestDigest = await sha256Canonical(request);
        const directoryAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
          subject: "orchestrator-ledger",
          operation: "reserveLeaseRenewal",
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          taskId,
          requestDigest,
          leaseRenewalReservationId,
          nowMs: renewalNow,
        });
        const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, TENANT_ID);
        const initialReservation = await directory.leaseRenewalStore.reserveLeaseRenewal({
          ...request,
          assertion: directoryAssertion,
          requestDigest,
        });
        expect(initialReservation).toMatchObject({
          reserved: true,
          replay: false,
          permitIssued: true,
          leaseRenewalReservationId,
          requestDigest,
        });
        expect(typeof initialReservation.leaseRenewalPermit).toBe("string");

        // The Directory reservation is the authorization linearization point.
        // Revoke only after it commits, then project the revocation to Ledger.
        const transitionId = "renewal-reserve-first-transition-0001";
        const target = {
          principalId: admission.principal_id,
          expectedVersion: admission.membership_version,
          transitionId,
        };
        const pending = await directory.provisioningStore.beginMembershipRevocation({
          tenantId: TENANT_ID,
          ...target,
          now: renewalNow,
          assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
            subject: "tenant-directory-provisioner",
            operation: "beginMembershipRevocation",
            tenantId: TENANT_ID,
            projectId: null,
            nowMs: renewalNow,
            target,
          }),
        });
        expect(pending).toMatchObject({
          pending: true,
          replay: false,
          principalId: admission.principal_id,
          membershipId: admission.membership_id,
          transitionId,
        });
        const runtimeProofs = await configureMembershipRevocationRuntimeProofs(instance);
        const applied = await instance.applyMembershipRevocationFence({
          transitionAssertion: pending.transitionAssertion,
          expectedTenantId: TENANT_ID,
          expectedTransitionId: transitionId,
          ...(await runtimeProofs(TENANT_ID, transitionId, renewalNow)),
          now: renewalNow,
        });
        expect(applied).toMatchObject({ applied: true, replay: false, transitionId });
        expect(instance.ctx.storage.sql.exec(
          "SELECT membership_version FROM orchestrator_membership_authorization_fences " +
            "WHERE tenant_id=? AND membership_id=?",
          TENANT_ID, admission.membership_id,
        ).one().membership_version).toBe(admission.membership_version + 1);

        // A retry must replay the immutable Directory reservation before
        // checking current membership, then consume its Permit exactly once.
        const workerAssertion = await assertionFor("renewLease", taskId, renewalNow);
        const renewalInput = {
          taskId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          workerId: WORKER_ID,
          workerAssertion,
          leaseGeneration: 1,
          leaseMs,
          renewalOperationId,
          now: renewalNow,
        };
        const renewed = await instance.renewLease(renewalInput);
        expect(renewed, JSON.stringify(renewed)).toMatchObject({
          renewed: true,
          replay: false,
          leaseGeneration: 1,
          leaseRenewalReservationId,
          requestDigest,
        });
        expect(renewed.leaseUntil).toBeGreaterThan(lease.lease_until);
        expect(persistedLease(instance, taskId).lease_until).toBe(renewed.leaseUntil);
        expect(instance.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts " +
            "WHERE lease_renewal_reservation_id=?",
          leaseRenewalReservationId,
        ).one().count).toBe(1);

        const exactReplay = await instance.renewLease(renewalInput);
        expect(exactReplay).toEqual({ ...renewed, replay: true });
        expect(persistedLease(instance, taskId).lease_until).toBe(renewed.leaseUntil);
      } finally {
        renewalClock.mockRestore();
      }
    });
  });

  it("rejects Lease renewal after TenantDirectory commits membership revocation and Ledger applies its fence", async () => {
    const ledger = ledgerFor("lease-renewal-membership-revoked");
    const { registry } = await configureMembershipRevocationTransitionSigner(
      TENANT_ID,
      "renewal-revocation-key",
      { configureLedger: false },
    );
    await runInDurableObject(ledger, async instance => {
      const taskId = "revoked-membership-renewal-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 1;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.env.TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS = registry;
      const principalId = "principal-admission-" + taskId;
      const transitionId = "renewal-revocation-transition-000001";
      const transitionNow = Date.now();
      const target = { principalId, expectedVersion: 1, transitionId };
      const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, TENANT_ID);
      const pending = await directory.provisioningStore.beginMembershipRevocation({
        tenantId: TENANT_ID,
        ...target,
        now: transitionNow,
        assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
          subject: "tenant-directory-provisioner",
          operation: "beginMembershipRevocation",
          tenantId: TENANT_ID,
          projectId: null,
          nowMs: transitionNow,
          target,
        }),
      });
      expect(pending).toMatchObject({
        pending: true,
        replay: false,
        tenantId: TENANT_ID,
        principalId,
        membershipId: "membership-admission-" + taskId,
        previousMembershipVersion: 1,
        nextMembershipVersion: 2,
        transitionId,
      });
      expect(typeof pending.transitionAssertion).toBe("string");

      const runtimeProofs = await configureMembershipRevocationRuntimeProofs(instance);
      const revocationNow = Date.now();
      const applied = await instance.applyMembershipRevocationFence({
        transitionAssertion: pending.transitionAssertion,
        expectedTenantId: TENANT_ID,
        expectedTransitionId: transitionId,
        ...(await runtimeProofs(TENANT_ID, transitionId, revocationNow)),
        now: revocationNow,
      });
      expect(applied).toMatchObject({
        applied: true,
        replay: false,
        transitionId,
      });

      const before = persistedLease(instance, taskId);
      const renewNow = Date.now();
      const workerAssertion = await assertionFor("renewLease", taskId, renewNow);
      const result = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        now: renewNow,
      });

      expect(result, JSON.stringify(result)).toMatchObject({ renewed: false, reason: "MEMBERSHIP_REVOKED" });
      expect(persistedLease(instance, taskId)).toEqual(before);
      const directoryMembership = await runInDurableObject(
        env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID)),
        directoryInstance => directoryInstance.ctx.storage.sql.exec(
          "SELECT status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
          TENANT_ID,
          principalId,
        ).toArray()[0],
      );
      expect(directoryMembership).toEqual({ status: "suspended", version: 2 });
    });
  });


  it("rejects renewal after the Task becomes terminal without extending its active Lease", async () => {
    const ledger = ledgerFor("lease-renewal-terminal-task");
    await runInDurableObject(ledger, async instance => {
      const taskId = "terminal-renewal-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 1;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET state = 'COMPLETED', version = 2, task_json = json_set(task_json, '$.state', 'COMPLETED', '$.version', 2, '$.updatedAt', ?), updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        claimNow + 1, claimNow + 1, taskId, TENANT_ID, PROJECT_ID,
      );
      const before = persistedLease(instance, taskId);
      const renewNow = claimNow + 2;
      const workerAssertion = await assertionFor("renewLease", taskId, renewNow);
      const result = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        now: renewNow,
      });

      expect(result).toMatchObject({ renewed: false, reason: "TASK_NOT_LEASE_ELIGIBLE" });
      expect(persistedLease(instance, taskId)).toEqual(before);
      expect(instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID }))
        .toMatchObject({ state: "COMPLETED", version: 2 });
    });
  });

  it("rejects renewal by a former assignee even while its old Lease generation remains active", async () => {
    const ledger = ledgerFor("lease-renewal-former-assignee");
    await runInDurableObject(ledger, async instance => {
      const taskId = "reassigned-renewal-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 3;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.executorId', 'worker-b') WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );
      const before = persistedLease(instance, taskId);
      const renewNow = claimNow + 1;
      const workerAssertion = await assertionFor("renewLease", taskId, renewNow);
      const result = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        now: renewNow,
      });

      expect(result).toMatchObject({ renewed: false, reason: "ASSIGNEE_MISMATCH" });
      expect(persistedLease(instance, taskId)).toEqual(before);
    });
  });

  it("rejects a Task transition by a former assignee even while its old Lease generation remains active", async () => {
    const ledger = ledgerFor("lease-transition-former-assignee");
    await runInDurableObject(ledger, async instance => {
      const taskId = "reassigned-transition-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 7;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.executorId', 'worker-b') WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );
      const transitionNow = claimNow + 1;
      const workerAssertion = await assertionFor("transitionTask", taskId, transitionNow);
      const result = await instance.transitionTask({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: 1,
        expectedState: "SCHEDULED",
        nextState: "RUNNING",
        actor: {
          id: WORKER_ID,
          role: "agent",
          authenticated: true,
          identityVerified: true,
        },
        evidence: {},
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        now: transitionNow,
      });

      expect(result).toMatchObject({ updated: false, reason: "ASSIGNEE_MISMATCH" });
      expect(instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID }))
        .toMatchObject({ state: "SCHEDULED", version: 1, executorId: "worker-b" });
    });
  });

  it("rejects both renewal and release from a superseded Lease generation while the newer Lease is active", async () => {
    const ledger = ledgerFor("lease-active-generation-fence");
    await runInDurableObject(ledger, async instance => {
      const taskId = "superseded-generation-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 5;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_execution_leases SET lease_generation = 2, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        claimNow + 1, taskId, TENANT_ID, PROJECT_ID,
      );
      const before = persistedLease(instance, taskId);

      const renewNow = claimNow + 2;
      const renewAssertion = await assertionFor("renewLease", taskId, renewNow);
      const renewed = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: renewAssertion,
        leaseGeneration: 1,
        leaseMs: 60_000,
        now: renewNow,
      });
      expect(renewed).toMatchObject({ renewed: false, reason: "LEASE_FENCE_MISMATCH" });

      const releaseNow = claimNow + 3;
      const releaseAssertion = await assertionFor("releaseLease", taskId, releaseNow);
      const released = await instance.releaseLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: releaseAssertion,
        leaseGeneration: 1,
        now: releaseNow,
      });
      expect(released).toMatchObject({ released: false, reason: "LEASE_FENCE_MISMATCH" });
      expect(persistedLease(instance, taskId)).toEqual(before);
    });
  });

  it("rejects release by a former assignee without mutating the active Lease", async () => {
    const ledger = ledgerFor("lease-release-former-assignee");
    await runInDurableObject(ledger, async instance => {
      const taskId = "reassigned-release-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 9;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.executorId', 'worker-b') WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );
      const before = persistedLease(instance, taskId);
      const releaseNow = claimNow + 1;
      const workerAssertion = await assertionFor("releaseLease", taskId, releaseNow);
      const result = await instance.releaseLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion,
        leaseGeneration: 1,
        now: releaseNow,
      });

      expect(result).toMatchObject({ released: false, reason: "ASSIGNEE_MISMATCH" });
      expect(persistedLease(instance, taskId)).toEqual(before);
    });
  });

  it("atomically invalidates the execution Lease and Claim Candidate when a Task becomes terminal", async () => {
    const ledger = ledgerFor("lease-terminalization-atomicity");
    await runInDurableObject(ledger, async instance => {
      const taskId = "terminalization-atomic-task";
      await createScheduledTask(instance, taskId);
      const claimNow = NOW + 11;
      expect(await claim(instance, taskId, claimNow))
        .toMatchObject({ claimed: true, leaseGeneration: 1 });

      const runningNow = claimNow + 1;
      const runningAssertion = await assertionFor("transitionTask", taskId, runningNow);
      const running = await instance.transitionTask({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: 1,
        expectedState: "SCHEDULED",
        nextState: "RUNNING",
        actor: {
          id: WORKER_ID,
          role: "agent",
          authenticated: true,
          identityVerified: true,
        },
        evidence: {},
        workerId: WORKER_ID,
        workerAssertion: runningAssertion,
        leaseGeneration: 1,
        now: runningNow,
      });
      expect(running).toMatchObject({ updated: true, task: { state: "RUNNING", version: 2 } });

      const terminalNow = runningNow + 1;
      const terminalAssertion = await assertionFor("transitionTask", taskId, terminalNow);
      const terminal = await instance.transitionTask({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: 2,
        expectedState: "RUNNING",
        nextState: "FAILED",
        actor: {
          id: WORKER_ID,
          role: "agent",
          authenticated: true,
          identityVerified: true,
        },
        evidence: {},
        workerId: WORKER_ID,
        workerAssertion: terminalAssertion,
        leaseGeneration: 1,
        now: terminalNow,
      });

      expect(terminal).toMatchObject({ updated: true, task: { state: "FAILED", version: 3 } });
      expect(persistedLease(instance, taskId)).toMatchObject({
        task_id: taskId,
        worker_id: null,
        lease_generation: 1,
        lease_until: 0,
      });
      const candidateCount = instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_claim_candidates WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0].count;
      expect(candidateCount).toBe(0);
    });
  });

});
