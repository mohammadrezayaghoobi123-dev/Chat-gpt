import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  admissionTextDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../orchestrator-admission.js";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createPlatformAdmissionProofFixture } from "../test/platform-admission-proof-fixture.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

const admissionKeyPairs = new Map();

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
 * Test-only Platform Admission Signer grant fixture. It generates an ephemeral Ed25519
 * issuer per call and publishes only the public verification JWK to the Ledger.
 * No private key is written to repository state or Ledger environment.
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

  let admissionKeyPair = admissionKeyPairs.get(workerKid);
  if (!admissionKeyPair) {
    admissionKeyPair = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" }, true, ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      delete privateJwk.alg;
      delete publicJwk.alg;
      delete publicJwk.d;
      return { privateJwk, publicJwk };
    })();
    admissionKeyPairs.set(workerKid, admissionKeyPair);
  }
  const { privateJwk, publicJwk } = await admissionKeyPair;

  const privateKeySet = JSON.stringify({ [workerKid]: privateJwk });
  const publicKeySet = JSON.stringify({ [workerKid]: publicJwk });
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = publicKeySet;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS = JSON.stringify({ [workerKid]: { status: "active" } });
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION = "1";

  const issuedAt = Math.floor(Date.now() / 1000);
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
    jti: "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 300,
  };
  const admissionProofs = await createPlatformAdmissionProofFixture(claims, Date.now());
  claims.requestDigest = admissionProofs.requestDigest;
  claims.schedulerAssertionDigest = admissionProofs.schedulerAssertionDigest;
  claims.directoryReceiptDigest = admissionProofs.directoryReceiptDigest;
  const admissionGrant = await createTaskAdmissionGrant(privateKeySet, workerKid, claims, admissionProofs);
  const workerAssertion = await createScheduledWorkerAssertion(workerKeySet, workerKid, {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: Date.now(),
  });

  return { admissionGrant, workerAssertion, claims, proofs: admissionProofs };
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
    schedulerAssertion: suppliedSchedulerAssertion,
    directoryReceipt: suppliedDirectoryReceipt,
    provisionExecutionStart = false,
  } = options;
  const effectivePrincipalId = principalId ??
    (provisionExecutionStart ? "principal-admission-" + task.taskId : "principal-admission-test");
  const effectiveMembershipId = membershipId ??
    (provisionExecutionStart ? "membership-admission-" + task.taskId : "membership-admission-test");
  const proofs = suppliedGrant && suppliedAssertion && suppliedSchedulerAssertion && suppliedDirectoryReceipt
    ? {
        admissionGrant: suppliedGrant,
        workerAssertion: suppliedAssertion,
        schedulerAssertion: suppliedSchedulerAssertion,
        directoryReceipt: suppliedDirectoryReceipt,
      }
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
      });
  return instance.createTask({
    task,
    idempotencyKey,
    inputHash,
    now,
    workerId: "orchestrator-scheduler",
    workerAssertion: suppliedAssertion ?? proofs.workerAssertion,
    schedulerAssertion: suppliedSchedulerAssertion ?? proofs.proofs.schedulerAssertion,
    directoryReceipt: suppliedDirectoryReceipt ?? proofs.proofs.directoryReceipt,
    admissionGrant: suppliedGrant ?? proofs.admissionGrant,
  });
}
