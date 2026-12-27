import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { canonicalJson } from "../orchestrator-protocol.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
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
      for (const task of tasks) {
        sql.exec(
          "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 'SCHEDULED', 1, ?, ?, ?, ?, ?)",
          task.taskId, "idem-" + task.taskId, "a".repeat(64), JSON.stringify({
            ...task, state: "SCHEDULED", version: 1, createdAt: now - 10, updatedAt: now - 10,
          }), now - 10, now - 10, task.tenantId, task.projectId,
        );
      }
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
      instance.env.LEDGER_OWNER_ASSERTION_KEYS = keySet;
      instance.env.GITHUB_WEBHOOK_OWNER_ID = "42";
      instance.env.GITHUB_WEBHOOK_REPOSITORY_ID = "123";
      instance.env.GITHUB_WEBHOOK_REPOSITORY = "org/repo";
      const sql = instance.ctx.storage.sql;
      const tasks = [
        { taskId: "owner-audit-task-alpha", tenantId: "tenant-alpha", projectId: "project-red" },
        { taskId: "owner-audit-task-beta", tenantId: "tenant-beta", projectId: "project-blue" },
        { taskId: "owner-registry-bound-task", tenantId: "tenant-beta", projectId: "project-blue" },
        { taskId: "owner-registry-release-task", tenantId: "tenant-beta", projectId: "project-blue", initialState: "QUARANTINED" },
      ];
      for (const task of tasks) {
        sql.exec(
          "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)",
          task.taskId, "idem-" + task.taskId, "d".repeat(64), task.initialState ?? "SCHEDULED", JSON.stringify({
            ...task, state: task.initialState ?? "SCHEDULED", version: 1, createdAt: now - 10, updatedAt: now - 10,
          }), now - 10, now - 10, task.tenantId, task.projectId,
        );
      }
      sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, lease_ms, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'staging', 'execution_start', ?, ?, ?, 1, ?, ?, ?, 1000, 'PREPARED', ?, ?)",
        "owner-registry-claim-request", "tenant-beta", "project-blue", "owner-registry-bound-task",
        "scheduler-owner-test", "owner-registry-operation", "owner-registry-outbox",
        "a".repeat(64), "test-claim-assertion", "owner-registry-claim-jti", now - 10, now - 10,
      );
      sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (claim_request_id, tenant_id, project_id, task_id, environment, operation_type, scheduler_namespace, operation_id, outbox_id, attempt_number, request_digest, claim_assertion, claim_assertion_jti, lease_ms, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'staging', 'execution_start', ?, ?, ?, 1, ?, ?, ?, 1000, 'PREPARED', ?, ?)",
        "owner-registry-release-claim-request", "tenant-beta", "project-blue", "owner-registry-release-task",
        "scheduler-owner-test", "owner-registry-release-operation", "owner-registry-release-outbox",
        "c".repeat(64), "test-release-claim-assertion", "owner-registry-release-claim-jti", now - 10, now - 10,
      );
      // The release path checks for a real Admission Receipt before it reaches
      // the Registry revalidation fence. Seed a Registry-bound receipt so this
      // test exercises REGISTRY_REVALIDATION_REQUIRED rather than the earlier
      // TASK_ADMISSION_REQUIRED guard.
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
        "admission_id, admission_mode, jti, task_id, tenant_id, project_id, principal_id, task_digest, " +
        "idempotency_key_digest, input_hash, membership_id, membership_version, " +
        "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
        "issued_at, expires_at, key_id, grant_digest, created_at, registry_linkage_digest" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "owner-registry-release-admission", "scheduler_registry", "owner-registry-release-admission-jti",
        "owner-registry-release-task", "tenant-beta", "project-blue", "scheduler",
        "d".repeat(64), "e".repeat(64), "f".repeat(64), "membership-owner-release",
        1, 0, 1, "a".repeat(64), "policy-owner-release",
        now - 10, now + 60_000, "test", "b".repeat(64), now - 10, "c".repeat(64),
      );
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
        deliveryId: "owner-delivery-beta-001",
        commentId: "987654321",
        commandHash,
      };
      const assertion = await createOwnerAssertion(keySet, "test", assertionContext, now);
      const result = await instance.executeOwnerCommand({
        assertion,
        assertionContext,
        command,
        bodySha256: "f".repeat(64),
        provenance: {
          eventName: "issue_comment.created",
          repository: "org/repo",
          issueNumber: 17,
          commentCreatedAt: now - 10,
        },
        now,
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

      const registryCommand = {
        eventId: "owner-registry-cancel-event",
        operation: "cancel",
        reason: "attempted cancellation without terminal attestation",
        taskId: "owner-registry-bound-task",
      };
      const registryCommandHashBytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(canonicalJson(registryCommand)),
      );
      const registryCommandHash = Array.from(new Uint8Array(registryCommandHashBytes), byte =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      const registryAssertionContext = {
        actorId: "42",
        repositoryId: 123,
        taskId: registryCommand.taskId,
        operation: registryCommand.operation,
        deliveryId: "owner-registry-delivery-001",
        commentId: "987654322",
        commandHash: registryCommandHash,
      };
      const registryAssertion = await createOwnerAssertion(
        keySet, "test", registryAssertionContext, now + 1,
      );
      const registryResult = await instance.executeOwnerCommand({
        assertion: registryAssertion,
        assertionContext: registryAssertionContext,
        command: registryCommand,
        bodySha256: "b".repeat(64),
        provenance: {
          eventName: "issue_comment.created",
          repository: "org/repo",
          issueNumber: 18,
          commentCreatedAt: now,
        },
        now: now + 1,
      });

      expect(registryResult).toMatchObject({
        applied: false,
        conflict: true,
        reason: "REGISTRY_TERMINALIZATION_NOT_READY",
      });
      expect(sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id = ?",
        "owner-registry-bound-task",
      ).one()).toEqual({ state: "SCHEDULED", version: 1 });
      expect(sql.exec(
        "SELECT 1 FROM orchestrator_execution_leases WHERE task_id = ?",
        "owner-registry-bound-task",
      ).toArray()).toHaveLength(0);

      const releaseCommand = {
        eventId: "owner-registry-release-event",
        operation: "release",
        reason: "attempted release without registry revalidation",
        taskId: "owner-registry-release-task",
      };
      const releaseCommandHashBytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(canonicalJson(releaseCommand)),
      );
      const releaseCommandHash = Array.from(new Uint8Array(releaseCommandHashBytes), byte =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      const releaseAssertionContext = {
        actorId: "42",
        repositoryId: 123,
        taskId: releaseCommand.taskId,
        operation: releaseCommand.operation,
        deliveryId: "owner-registry-release-delivery-001",
        commentId: "987654323",
        commandHash: releaseCommandHash,
      };
      const releaseAssertion = await createOwnerAssertion(
        keySet, "test", releaseAssertionContext, now + 2,
      );
      const releaseResult = await instance.executeOwnerCommand({
        assertion: releaseAssertion,
        assertionContext: releaseAssertionContext,
        command: releaseCommand,
        bodySha256: "c".repeat(64),
        provenance: {
          eventName: "issue_comment.created",
          repository: "org/repo",
          issueNumber: 19,
          commentCreatedAt: now + 1,
        },
        now: now + 2,
      });

      expect(releaseResult).toMatchObject({
        applied: false,
        conflict: true,
        reason: "REGISTRY_REVALIDATION_REQUIRED",
      });
      expect(sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id = ?",
        "owner-registry-release-task",
      ).one()).toEqual({ state: "QUARANTINED", version: 1 });
      expect(sql.exec(
        "SELECT 1 FROM orchestrator_execution_leases WHERE task_id = ?",
        "owner-registry-release-task",
      ).toArray()).toHaveLength(0);
    });
  });
});
