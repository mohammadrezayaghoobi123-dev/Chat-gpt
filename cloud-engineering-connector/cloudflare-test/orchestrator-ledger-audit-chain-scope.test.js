import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { canonicalJson } from "../orchestrator-protocol.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function configureOwnerCommandEnvironment(instance, keySet) {
  instance.env.LEDGER_OWNER_ASSERTION_KEYS = keySet;
  instance.env.GITHUB_WEBHOOK_OWNER_ID = "42";
  instance.env.GITHUB_WEBHOOK_REPOSITORY_ID = "123";
  instance.env.GITHUB_WEBHOOK_REPOSITORY = "org/repo";
}

function insertScheduledTask(sql, task, now, inputHash) {
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 'SCHEDULED', 1, ?, ?, ?, ?, ?)",
    task.taskId, "idem-" + task.taskId, inputHash, JSON.stringify({
      ...task, state: "SCHEDULED", version: 1, createdAt: now - 10, updatedAt: now - 10,
    }), now - 10, now - 10, task.tenantId, task.projectId,
  );
}

function insertExecutionLease(sql, task, workerId, leaseUntil, now) {
  sql.exec(
    "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, ?)",
    task.taskId, workerId, leaseUntil, now, task.tenantId, task.projectId,
  );
}

function insertRegistryClaimAttempt(sql, task, registryClaim, now) {
  sql.exec(
    "INSERT INTO orchestrator_registry_claim_attempts (" +
    "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, " +
    "operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, " +
    "lease_ms, status, claim_generation, claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
    ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'scheduler-v1', ?, ?, 1, ?, ?, ?, " +
    "30000, 'CLAIMED', 1, ?, ?, NULL, ?, ?)",
    "claim-request-" + task.taskId, task.tenantId, task.projectId, task.taskId,
    registryClaim.operationId, registryClaim.outboxId, registryClaim.requestDigest,
    registryClaim.assertion, registryClaim.jti, registryClaim.eventId,
    registryClaim.leaseUntil, now, now,
  );
}

async function ownerCommandRequest({ command, keySet, now, deliveryId, commentId, issueNumber }) {
  const commandHashBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(command)),
  );
  const commandHash = Array.from(new Uint8Array(commandHashBytes), byte =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const assertionContext = {
    actorId: "42",
    repositoryId: 123,
    taskId: command.taskId,
    operation: command.operation,
    deliveryId,
    commentId,
    commandHash,
  };
  const assertion = await createOwnerAssertion(keySet, "test", assertionContext, now);
  return {
    assertion,
    assertionContext,
    command,
    bodySha256: "f".repeat(64),
    provenance: {
      eventName: "issue_comment.created",
      repository: "org/repo",
      issueNumber,
      commentCreatedAt: now - 10,
    },
    now,
  };
}

async function runOwnerCommandScenario(instance, {
  task, taskAlreadyInserted = false, inputHash = "a".repeat(64),
  lease = null, registryClaim = null, admissionReceipt = null, outbox = null,
  command, keySet, now, deliveryId, commentId, issueNumber,
}) {
  configureOwnerCommandEnvironment(instance, keySet);
  const sql = instance.ctx.storage.sql;
  if (!taskAlreadyInserted) insertScheduledTask(sql, task, now, inputHash);
  if (lease) insertExecutionLease(sql, task, lease.workerId, lease.leaseUntil, now);
  if (admissionReceipt) {
    sql.exec(
      "INSERT INTO orchestrator_task_admission_receipts (" +
      "admission_id, jti, task_id, tenant_id, project_id, principal_id, action, resource_digest, " +
      "task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, " +
      "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
      "issued_at, expires_at, key_id, grant_digest, registry_linkage_digest, created_at" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "admission-" + task.taskId, "admission-jti-" + task.taskId,
      task.taskId, task.tenantId, task.projectId, "principal-" + task.taskId,
      "task_submit", "", "a".repeat(64), "b".repeat(64), "c".repeat(64),
      "membership-" + task.taskId, 1, 0, 1, "policy-resource-" + task.taskId,
      "policy-decision-" + task.taskId, Math.floor(now / 1000),
      Math.floor(now / 1000) + 3600, "test-key", "e".repeat(64),
      admissionReceipt.registryLinkageDigest, now,
    );
  }
  if (registryClaim) insertRegistryClaimAttempt(sql, task, registryClaim, now);
  if (outbox) {
    sql.exec(
      "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, 1, ?, ?, ?, ?, ?)",
      outbox.eventId, outbox.idempotencyKey, task.taskId, outbox.eventType,
      JSON.stringify(outbox.payload), outbox.workerId, outbox.leaseUntil,
      now, now, task.tenantId, task.projectId,
    );
  }
  const ownerRequest = await ownerCommandRequest({
    command, keySet, now, deliveryId, commentId, issueNumber,
  });
  return { sql, result: await instance.executeOwnerCommand(ownerRequest) };
}

function expectOwnerCancelRejected(sql, task, workerId, leaseUntil, command, result) {
  expect(result).toEqual({
    applied: false,
    conflict: true,
    reason: "REGISTRY_TERMINALIZATION_NOT_READY",
  });
  expect(sql.exec(
    "SELECT state, version FROM orchestrator_tasks WHERE task_id=?",
    task.taskId,
  ).one()).toEqual({ state: "SCHEDULED", version: 1 });
  expect(sql.exec(
    "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id=?",
    task.taskId,
  ).one()).toEqual({ worker_id: workerId, lease_generation: 1, lease_until: leaseUntil });
  expect(sql.exec(
    "SELECT event_type FROM orchestrator_audit_events WHERE event_id=?",
    "owner-rejected-" + command.eventId,
  ).one().event_type).toBe("OWNER_COMMAND_REJECTED");
}

describe("OrchestratorLedger tenant/project audit hash chains", () => {
  it("does not link one tenant's audit head into another tenant/project chain", async () => {
    const ledger = ledgerFor("audit-chain-per-tenant-project");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "5".repeat(64) });
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;
      const sql = instance.ctx.storage.sql;
      const tasks = [
        { taskId: "audit-task-alpha", tenantId: "tenant-alpha", projectId: "project-red" },
        { taskId: "audit-task-beta", tenantId: "tenant-beta", projectId: "project-blue" },
      ];
      for (const task of tasks) insertScheduledTask(sql, task, now, "a".repeat(64));
      sql.exec(
        "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
        "audit-alpha-head", "audit-task-alpha", "worker-a", "agent", "TASK_NOTE",
        JSON.stringify({ note: "tenant alpha private audit detail" }), "c".repeat(64), now - 5,
        "tenant-alpha", "project-red",
      );

      const workerAssertion = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-b",
        operation: "appendAuditEvent",
        tenantId: "tenant-beta",
        projectId: "project-blue",
        taskId: "audit-task-beta",
        nowMs: now,
      });
      const result = await instance.appendAuditEvent({
        eventId: "audit-beta-first",
        taskId: "audit-task-beta",
        tenantId: "tenant-beta",
        projectId: "project-blue",
        actor: { id: "worker-b", role: "agent" },
        workerId: "worker-b",
        workerAssertion,
        eventType: "TASK_NOTE",
        details: { note: "tenant beta starts an independent chain" },
        now,
      });

      expect(result.appended).toBe(true);
      expect(result.event.previousHash).toBeNull();
      const betaRow = sql.exec(
        "SELECT previous_hash, tenant_id, project_id FROM orchestrator_audit_events WHERE event_id = ?",
        "audit-beta-first",
      ).one();
      expect(betaRow).toEqual({
        previous_hash: null,
        tenant_id: "tenant-beta",
        project_id: "project-blue",
      });
      expect(sql.exec(
        "SELECT event_hash FROM orchestrator_audit_events WHERE event_id = ?",
        "audit-alpha-head",
      ).one().event_hash).toBe("c".repeat(64));
    });
  });

  it("keeps privileged owner-command audit events inside the target tenant/project chain", async () => {
    const ledger = ledgerFor("owner-audit-chain-per-tenant-project");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "4".repeat(64) });
      const sql = instance.ctx.storage.sql;
      const tasks = [
        { taskId: "owner-audit-task-alpha", tenantId: "tenant-alpha", projectId: "project-red" },
        { taskId: "owner-audit-task-beta", tenantId: "tenant-beta", projectId: "project-blue" },
      ];
      for (const task of tasks) insertScheduledTask(sql, task, now, "d".repeat(64));
      sql.exec(
        "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
        "owner-audit-alpha-head", "owner-audit-task-alpha", "42", "owner", "OWNER_NOTE",
        JSON.stringify({ note: "tenant alpha private owner audit detail" }), "e".repeat(64), now - 5,
        "tenant-alpha", "project-red",
      );

      const command = {
        eventId: "owner-event-beta-1",
        operation: "cancel",
        reason: "approved cancellation",
        taskId: "owner-audit-task-beta",
      };
      const { result } = await runOwnerCommandScenario(instance, {
        task: tasks[1], taskAlreadyInserted: true, command, keySet, now,
        deliveryId: "owner-delivery-beta-001", commentId: "987654321", issueNumber: 17,
      });

      expect(result).toMatchObject({ applied: true, operation: "cancel" });
      const betaAudit = sql.exec(
        "SELECT previous_hash, tenant_id, project_id FROM orchestrator_audit_events WHERE event_id = ?",
        "owner-owner-event-beta-1",
      ).one();
      expect(betaAudit).toEqual({
        previous_hash: null,
        tenant_id: "tenant-beta",
        project_id: "project-blue",
      });
      expect(sql.exec(
        "SELECT event_hash FROM orchestrator_audit_events WHERE event_id = ?",
        "owner-audit-alpha-head",
      ).one().event_hash).toBe("e".repeat(64));
    });
  }); 
  it.each([
    {
      label: "Registry Claim Attempt",
      key: "claim",
      workerId: "registry-bound-worker",
      deliveryId: "owner-registry-delivery-001",
      commentId: "987654322",
      issueNumber: 18,
      registryClaim: {
        operationId: "registry-operation-owner-registry-cancel-task",
        outboxId: "registry-outbox-owner-registry-cancel-task",
        requestDigest: "d".repeat(64),
        assertion: "test-signed-claim-assertion",
        jti: "claim-jti-owner-registry-cancel-task",
        eventId: "claim-event-owner-registry-cancel-task",
      },
    },
    {
      label: "Admission Receipt linkage digest",
      key: "admission",
      workerId: "admission-registry-worker",
      deliveryId: "owner-admission-registry-delivery-001",
      commentId: "987654324",
      issueNumber: 20,
      admissionReceipt: { registryLinkageDigest: "f".repeat(64) },
    },
  ])("blocks owner cancellation for Registry-bound Tasks via $label", async scenario => {
    const ledger = ledgerFor("owner-cancel-registry-terminalization-" + scenario.key + "-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: scenario.key === "claim" ? "6".repeat(64) : "8".repeat(64) });
      const task = {
        taskId: scenario.key === "claim"
          ? "owner-registry-cancel-task"
          : "owner-admission-registry-cancel-task",
        tenantId: "tenant-owner-registry-cancel-" + scenario.key,
        projectId: "project-owner-registry-cancel-" + scenario.key,
      };
      const leaseUntil = now + 60_000;
      const command = {
        eventId: "owner-" + scenario.key + "-registry-cancel-event",
        operation: "cancel",
        reason: "approved cancellation",
        taskId: task.taskId,
      };
      const { sql, result } = await runOwnerCommandScenario(instance, {
        task, keySet, now,
        lease: { workerId: scenario.workerId, leaseUntil },
        registryClaim: scenario.registryClaim
          ? { ...scenario.registryClaim, leaseUntil }
          : null,
        admissionReceipt: scenario.admissionReceipt ?? null,
        command, deliveryId: scenario.deliveryId,
        commentId: scenario.commentId, issueNumber: scenario.issueNumber,
      });
      if (scenario.admissionReceipt) {
        expect(sql.exec(
          "SELECT registry_linkage_digest FROM orchestrator_task_admission_receipts WHERE task_id=?",
          task.taskId,
        ).one().registry_linkage_digest).toBe(scenario.admissionReceipt.registryLinkageDigest);
      } else {
        expect(sql.exec(
          "SELECT status FROM orchestrator_registry_claim_attempts WHERE task_id=?",
          task.taskId,
        ).one().status).toBe("CLAIMED");
      }
      expectOwnerCancelRejected(sql, task, scenario.workerId, leaseUntil, command, result);
    });
  });

  it("retries owner cancellation when a Registry binding appears after preflight", async () => {
    const ledger = ledgerFor("owner-cancel-registry-binding-race-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "9".repeat(64) });
      configureOwnerCommandEnvironment(instance, keySet);
      const sql = instance.ctx.storage.sql;
      const task = {
        taskId: "owner-registry-binding-race-task",
        tenantId: "tenant-owner-registry-binding-race",
        projectId: "project-owner-registry-binding-race",
      };
      insertScheduledTask(sql, task, now, "a".repeat(64));
      const leaseUntil = now + 60_000;
      insertExecutionLease(sql, task, "race-worker", leaseUntil, now);
      const command = {
        eventId: "owner-registry-binding-race-event",
        operation: "cancel",
        reason: "approved cancellation",
        taskId: task.taskId,
      };
      const request = await ownerCommandRequest({
        command, keySet, now,
        deliveryId: "owner-registry-race-delivery-001",
        commentId: "987654325", issueNumber: 21,
      });
      const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
      let digestCalls = 0;
      let injected = false;
      const digestSpy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
        digestCalls += 1;
        if (digestCalls === 3 && !injected) {
          insertRegistryClaimAttempt(sql, task, {
            operationId: "registry-operation-" + task.taskId,
            outboxId: "registry-outbox-" + task.taskId,
            requestDigest: "b".repeat(64),
            assertion: "test-signed-claim-assertion",
            jti: "claim-jti-" + task.taskId,
            eventId: "claim-event-" + task.taskId,
            leaseUntil,
          }, now);
          injected = true;
        }
        return originalDigest(algorithm, data);
      });
      let result;
      try {
        result = await instance.executeOwnerCommand(request);
      } finally {
        digestSpy.mockRestore();
      }

      expect(injected).toBe(true);
      expect(digestCalls).toBe(4);
      expectOwnerCancelRejected(sql, task, "race-worker", leaseUntil, command, result);
      expect(sql.exec(
        "SELECT status FROM orchestrator_registry_claim_attempts WHERE task_id=?",
        task.taskId,
      ).one().status).toBe("CLAIMED");
    });
  });

  it("preserves owner cancellation for unlinked Tasks and dead-letters their outbox work", async () => {
    const ledger = ledgerFor("owner-cancel-unlinked-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "7".repeat(64) });
      const task = {
        taskId: "owner-unlinked-cancel-task",
        tenantId: "tenant-owner-unlinked-cancel",
        projectId: "project-owner-unlinked-cancel",
      };
      const command = {
        eventId: "owner-unlinked-cancel-event",
        operation: "cancel",
        reason: "approved cancellation",
        taskId: task.taskId,
      };
      const { sql, result } = await runOwnerCommandScenario(instance, {
        task, keySet, now,
        lease: { workerId: "ordinary-worker", leaseUntil: now + 60_000 },
        outbox: {
          eventId: "owner-unlinked-outbox",
          idempotencyKey: "owner-unlinked-outbox-key",
          eventType: "task.execute",
          payload: { taskId: task.taskId },
          workerId: "outbox-worker",
          leaseUntil: now + 60_000,
        },
        command, deliveryId: "owner-unlinked-delivery-001",
        commentId: "987654323", issueNumber: 19,
      });
      expect(result).toMatchObject({
        applied: true,
        operation: "cancel",
        task: { taskId: task.taskId, state: "CANCELLED", version: 2 },
      });
      expect(sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id=?",
        task.taskId,
      ).one()).toEqual({ state: "CANCELLED", version: 2 });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id=?",
        task.taskId,
      ).one()).toEqual({ worker_id: null, lease_generation: 2, lease_until: 0 });
      expect(sql.exec(
        "SELECT retry_state, last_error_code, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id=?",
        "owner-unlinked-outbox",
      ).one()).toEqual({
        retry_state: "DEAD_LETTER",
        last_error_code: "OWNER_CANCELLED",
        lease_worker_id: null,
        lease_generation: 2,
        lease_until: 0,
      });
      expect(sql.exec(
        "SELECT event_type FROM orchestrator_audit_events WHERE event_id=?",
        "owner-owner-unlinked-cancel-event",
      ).one().event_type).toBe("OWNER_TASK_CANCELLED");
    });
  });


});
