import { env } from "cloudflare:workers";
import { canonicalJson } from "../orchestrator-protocol.js";
import { runInDurableObject } from "cloudflare:test";
import {
  admissionTextDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../orchestrator-admission.js";
import { createOrchestratorWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";

const admissionTestKeyMaterialByKid = new Map();
const runtimeAssertionKeyMaterialByKid = new Map();

async function runtimeAssertionKeyMaterial(kid) {
  let pending = runtimeAssertionKeyMaterialByKid.get(kid);
  if (!pending) {
    pending = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      delete publicJwk.d;
      return {
        privateKeySet: JSON.stringify({ [kid]: privateJwk }),
        publicKeySet: JSON.stringify({ [kid]: publicJwk }),
      };
    })();
    runtimeAssertionKeyMaterialByKid.set(kid, pending);
  }
  return pending;
}

async function createRuntimeAssertionForTask(instance, { task, workerKid, now }) {
  const { privateKeySet, publicKeySet } = await runtimeAssertionKeyMaterial(workerKid);
  instance.env.ORCHESTRATOR_LEDGER_RUNTIME_ASSERTION_PUBLIC_KEYS = publicKeySet;
  return createOrchestratorWorkerAssertion(privateKeySet, workerKid, {
    subject: "orchestrator-runtime",
    operation: "createScheduledTask",
    actorId: "orchestrator-scheduler",
    actorRole: "scheduler",
    jti: "scheduler-caller-jti-" + crypto.randomUUID(),
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    nowMs: now,
  });
}

async function admissionTestKeyMaterial(kid) {
  let pending = admissionTestKeyMaterialByKid.get(kid);
  if (!pending) {
    pending = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      delete privateJwk.alg;
      delete publicJwk.alg;
      delete publicJwk.d;
      return {
        privateKeySet: JSON.stringify({ [kid]: privateJwk }),
        publicKeySet: JSON.stringify({ [kid]: publicJwk }),
      };
    })();
    admissionTestKeyMaterialByKid.set(kid, pending);
  }
  return pending;
}

async function provisionExecutionStartSnapshot({
  task, principalId, membershipId, workerKeySet, workerKid, now, action, resourceDigest,
}) {
  const namespace = env.TENANT_DIRECTORY;
  if (!namespace) throw new Error("TENANT_DIRECTORY binding is required for execution-start tests.");
  const stub = namespace.get(namespace.idFromName(task.tenantId));
  const provisionNow = Date.now();
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = workerKeySet;
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeySet;
  });
  const adapters = createTenantDirectoryAdapters(namespace, task.tenantId);

  let membership = await adapters.membershipStore.getActiveMembership({
    tenantId: task.tenantId,
    principalId,
  });
  if (!membership) {
    const persistedMembership = await runInDurableObject(stub, instance => (
      instance.ctx.storage.sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
        task.tenantId, principalId,
      ).toArray()[0] ?? null
    ));
    if (persistedMembership) {
      throw new Error("Execution-start fixture will not reactivate a suspended or revoked TenantDirectory membership.");
    }
    const target = {
      principalId,
      membershipId,
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
    };
    membership = await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(workerKeySet, workerKid, {
        subject: "tenant-directory-provisioner",
        operation: "upsertMembership",
        tenantId: task.tenantId,
        projectId: null,
        nowMs: provisionNow,
        target,
      }),
      tenantId: task.tenantId,
      ...target,
      now: provisionNow,
    });
  }

  const policyRows = await runInDurableObject(stub, instance => (
    instance.ctx.storage.sql.exec(
      "SELECT resource_digest FROM tenant_project_policy_rules WHERE tenant_id = ? AND project_id = ? AND principal_id = ? AND action = ?",
      task.tenantId, task.projectId, principalId, action,
    ).toArray()
  ));
  if (policyRows.length === 0) {
    const target = {
      projectId: task.projectId,
      principalId,
      action,
      resourceDigest: "*",
      effect: "allow",
      policyVersion: "execution-start-test-v1",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await createTenantDirectoryAdminAssertion(workerKeySet, workerKid, {
        subject: "tenant-directory-provisioner",
        operation: "upsertProjectPolicy",
        tenantId: task.tenantId,
        projectId: task.projectId,
        nowMs: provisionNow + 1,
        target,
      }),
      tenantId: task.tenantId,
      ...target,
      now: provisionNow + 1,
    });
  }

  const decision = await adapters.authorizationStore.authorizeProjectAction({
    tenantId: task.tenantId,
    projectId: task.projectId,
    principalId,
    action,
    resourceDigest,
    expectedMembershipVersion: membership.version,
  });
  if (!decision || decision.membershipId !== membership.membershipId ||
      decision.membershipVersion !== membership.version ||
      !Number.isSafeInteger(decision.policyScopeEpoch) ||
      !Number.isSafeInteger(decision.policyRuleVersion) ||
      typeof decision.decisionId !== "string" ||
      typeof decision.policyRuleResourceDigest !== "string") {
    throw new Error("Execution-start fixture could not obtain a complete Directory authorization snapshot.");
  }
  return {
    membershipId: decision.membershipId,
    membershipVersion: decision.membershipVersion,
    policyScopeEpoch: decision.policyScopeEpoch,
    policyRuleVersion: decision.policyRuleVersion,
    policyRuleResourceDigest: decision.policyRuleResourceDigest,
    policyDecisionId: decision.decisionId,
  };
}

/**
 * Test-only TenantDirectory grant fixture. It reuses one ephemeral Ed25519
 * issuer per worker isolate so one Durable Object sees a stable trusted keyset.
 * Only the public verification JWK is published to the Ledger environment.
 */
export async function createTaskAdmissionProofs(instance, {
  task,
  idempotencyKey,
  inputHash,
  now = Date.now(),
  workerKeySet,
  workerKid = "test",
  principalId,
  membershipId,
  provisionExecutionStart = false,
  runtimeAssertionNow = now,
  legacyPlatformAdmission = false,
} = {}) {
  if (typeof workerKeySet !== "string" || workerKeySet.length === 0) {
    throw new TypeError("A Worker assertion key set is required for this test fixture.");
  }
  if (!task || typeof task !== "object" || typeof idempotencyKey !== "string" ||
      typeof inputHash !== "string") {
    throw new TypeError("A Task, idempotency key, and input hash are required.");
  }

  instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeySet;
  instance.env.LEDGER_WORKER_ASSERTION_ACTIVE_KID = workerKid;

  const effectivePrincipalId = principalId ??
    (provisionExecutionStart ? "principal-admission-" + task.taskId : "principal-admission-test");
  const effectiveMembershipId = membershipId ??
    (provisionExecutionStart ? "membership-admission-" + task.taskId : "membership-admission-test");

  const taskDigest = await taskAdmissionDigest(task);
  const authorization = provisionExecutionStart
    ? await provisionExecutionStartSnapshot({
        task,
        principalId: effectivePrincipalId,
        membershipId: effectiveMembershipId,
        workerKeySet,
        workerKid,
        now,
        action: "task.create",
        resourceDigest: taskDigest,
      })
    : {
        membershipId: effectiveMembershipId,
        membershipVersion: 1,
        policyScopeEpoch: 1,
        policyRuleVersion: 1,
        policyRuleResourceDigest: "*",
        policyDecisionId: "policy-decision-" + task.taskId,
      };

  const { privateKeySet, publicKeySet } = await admissionTestKeyMaterial(workerKid);
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = publicKeySet;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY = JSON.stringify({
    keysetVersion: 1,
    keyStatusSet: { [workerKid]: { status: "active" } },
  });

  const issuedAt = Math.floor(now / 1000);
  const claims = {
    principalId: effectivePrincipalId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    action: "task.create",
    resourceDigest: taskDigest,
    idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
    inputHash,
    membershipId: authorization.membershipId,
    membershipVersion: authorization.membershipVersion,
    policyScopeEpoch: authorization.policyScopeEpoch,
    policyRuleVersion: authorization.policyRuleVersion,
    policyRuleResourceDigest: authorization.policyRuleResourceDigest,
    policyDecisionId: authorization.policyDecisionId,
    admissionId: "admission-" + crypto.randomUUID(),
    signerKeysetVersion: 1,
    ...(!legacyPlatformAdmission ? {
      admissionMode: "scheduler_registry",
      registryLinkageDigest: await admissionTextDigest(
        "test-scheduler-registry-linkage:" + task.tenantId + ":" + task.projectId + ":" + task.taskId,
      ),
    } : {}),
    jti: "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 300,
  };
  const proofs = await createPlatformAdmissionProofFixture(claims, now);
  const admissionGrant = await createTaskAdmissionGrant(privateKeySet, workerKid, claims, proofs);
  const workerAssertion = await createScheduledWorkerAssertion(workerKeySet, workerKid, {
    subject: "orchestrator-runtime",
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
  const orchestratorAssertion = await createRuntimeAssertionForTask(instance, {
    task, workerKid, now: runtimeAssertionNow,
  });

  return { admissionGrant, workerAssertion, orchestratorAssertion, claims, proofs };
}

export async function createTaskWithAdmission(instance, options = {}) {
  const {
    task,
    idempotencyKey,
    inputHash,
    now = Date.now(),
    workerKeySet,
    workerKid = "test",
    principalId,
    membershipId,
    admissionGrant: suppliedGrant,
    workerAssertion: suppliedAssertion,
    orchestratorAssertion: suppliedOrchestratorAssertion,
    schedulerAssertion: suppliedSchedulerAssertion,
    directoryReceipt: suppliedDirectoryReceipt,
    provisionExecutionStart = false,
    legacyPlatformAdmission = false,
  } = options;

  const originalDateNow = Date.now;
  Date.now = () => now;
  try {
    const effectivePrincipalId = principalId ??
      (provisionExecutionStart ? "principal-admission-" + task.taskId : "principal-admission-test");
    const effectiveMembershipId = membershipId ??
      (provisionExecutionStart ? "membership-admission-" + task.taskId : "membership-admission-test");
    const generated = suppliedGrant && suppliedAssertion
      ? null
      : await createTaskAdmissionProofs(instance, {
          task,
          idempotencyKey,
          inputHash,
          now,
          workerKeySet,
          workerKid,
          principalId: effectivePrincipalId,
          membershipId: effectiveMembershipId,
          provisionExecutionStart,
          legacyPlatformAdmission,
        });
    const schedulerAssertion = suppliedSchedulerAssertion ?? generated?.proofs.schedulerAssertion;
    const directoryReceipt = suppliedDirectoryReceipt ?? generated?.proofs.directoryReceipt;
    const orchestratorAssertion = suppliedOrchestratorAssertion ?? generated?.orchestratorAssertion ??
      await createRuntimeAssertionForTask(instance, { task, workerKid, now });
    if (typeof schedulerAssertion !== "string" || typeof directoryReceipt !== "string") {
      throw new TypeError("Both Scheduler Assertion and Directory Receipt proof bytes are required by this fixture.");
    }
    return await instance.createTask({
      task,
      idempotencyKey,
      inputHash,
      now,
      workerId: "orchestrator-runtime",
      workerAssertion: suppliedAssertion ?? generated.workerAssertion,
      orchestratorAssertion,
      schedulerAssertion,
      directoryReceipt,
      admissionGrant: suppliedGrant ?? generated.admissionGrant,
    });
  } finally {
    Date.now = originalDateNow;
  }
}


// Test-only downstream fixture: model the state after an external authoritative
// Artifact Verifier has accepted the immutable artifact set. This does not call
// or weaken the production transition path; the dedicated negative test must
// continue proving that RUNNING -> VERIFYING is rejected without that verifier.
export function seedVerifyingTaskForReviewTest(instance, {
  taskId, tenantId, projectId, workerId, now,
} = {}) {
  const sql = instance.ctx.storage.sql;
  return instance.ctx.storage.transactionSync(() => {
    const row = sql.exec(
      "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    if (!row) throw new Error("Review fixture Task was not found.");
    const current = JSON.parse(row.task_json);
    if (row.state !== "RUNNING" || current.state !== "RUNNING" ||
        current.taskId !== taskId || current.tenantId !== tenantId ||
        current.projectId !== projectId || current.executorId !== workerId) {
      throw new Error("Review fixture may seed VERIFYING only from the exact RUNNING Task scope.");
    }
    const next = {
      ...current,
      state: "VERIFYING",
      version: row.version + 1,
      updatedAt: now,
      lastTransition: {
        from: "RUNNING",
        to: "VERIFYING",
        actorId: workerId,
        evidence: { fixture: "post-authoritative-verifier" },
        occurredAt: now,
      },
    };
    sql.exec(
      "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? " +
        "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = 'RUNNING'",
      next.state, next.version, canonicalJson(next), now,
      taskId, tenantId, projectId, row.version,
    );
    const persisted = sql.exec(
      "SELECT state, version, task_json, updated_at FROM orchestrator_tasks " +
        "WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    if (!persisted || persisted.state !== "VERIFYING" ||
        persisted.version !== next.version || persisted.updated_at !== now ||
        persisted.task_json !== canonicalJson(next)) {
      throw new Error("Review fixture VERIFYING state failed exact read-back.");
    }
    return next;
  });
}
