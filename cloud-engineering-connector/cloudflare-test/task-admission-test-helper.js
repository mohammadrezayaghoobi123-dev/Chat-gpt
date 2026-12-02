import {
  admissionTextDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../orchestrator-admission.js";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";

/**
 * Test-only TenantDirectory grant fixture. It generates an ephemeral Ed25519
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
  principalId = "principal-admission-test",
  membershipId = "membership-admission-test",
} = {}) {
  if (typeof workerKeySet !== "string" || workerKeySet.length === 0) {
    throw new TypeError("A Worker assertion key set is required for this test fixture.");
  }
  if (!task || typeof task !== "object" || typeof idempotencyKey !== "string" ||
      typeof inputHash !== "string") {
    throw new TypeError("A Task, idempotency key, and input hash are required.");
  }

  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete privateJwk.alg;
  delete publicJwk.alg;
  delete publicJwk.d;

  const privateKeySet = JSON.stringify({ [workerKid]: privateJwk });
  const publicKeySet = JSON.stringify({ [workerKid]: publicJwk });
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeySet;
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = publicKeySet;

  const issuedAt = Math.floor(Date.now() / 1000);
  const claims = {
    principalId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest: await taskAdmissionDigest(task),
    action: "task.create",
    resourceDigest: await taskAdmissionDigest(task),
    idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
    inputHash,
    membershipId,
    membershipVersion: 1,
    policyScopeEpoch: 1,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-decision-" + task.taskId,
    admissionId: "admission-" + crypto.randomUUID(),
    jti: "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 300,
  };
  const admissionGrant = await createTaskAdmissionGrant(privateKeySet, workerKid, claims);
  const workerAssertion = await createScheduledWorkerAssertion(workerKeySet, workerKid, {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: Date.now(),
  });

  return { admissionGrant, workerAssertion };
}

export async function createTaskWithAdmission(instance, options = {}) {
  const {
    task,
    idempotencyKey,
    inputHash,
    now = Date.now(),
    workerKeySet,
    workerKid = "test",
    principalId = "principal-admission-test",
    membershipId = "membership-admission-test",
    admissionGrant: suppliedGrant,
    workerAssertion: suppliedAssertion,
  } = options;
  const proofs = suppliedGrant && suppliedAssertion
    ? { admissionGrant: suppliedGrant, workerAssertion: suppliedAssertion }
    : await createTaskAdmissionProofs(instance, {
        task,
        idempotencyKey,
        inputHash,
        now,
        workerKeySet,
        workerKid,
        principalId,
        membershipId,
      });
  return instance.createTask({
    task,
    idempotencyKey,
    inputHash,
    now,
    workerId: "orchestrator-scheduler",
    workerAssertion: suppliedAssertion ?? proofs.workerAssertion,
    admissionGrant: suppliedGrant ?? proofs.admissionGrant,
  });
}
