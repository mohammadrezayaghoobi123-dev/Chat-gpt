import {
  admissionTextDigest,
  createTaskAdmissionGrant,
  taskAdmissionDigest,
} from "../../orchestrator-admission.js";

let admissionKeysPromise;

async function admissionKeys() {
  if (!admissionKeysPromise) {
    admissionKeysPromise = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      delete privateJwk.alg;
      delete publicJwk.alg;
      delete publicJwk.d;
      return {
        privateKeySet: JSON.stringify({ test: privateJwk }),
        publicKeySet: JSON.stringify({ test: publicJwk }),
      };
    })();
  }
  return admissionKeysPromise;
}

/**
 * Test-only TenantDirectory issuer. The private key remains in this module's
 * in-memory fixture and is never placed in a Durable Object binding or log.
 */
export async function createTestTaskAdmissionGrant(instance, {
  task,
  idempotencyKey,
  inputHash,
  now,
  principalId,
  membershipId,
  membershipVersion = 1,
  policyScopeEpoch = 0,
  policyRuleVersion = 1,
  policyRuleResourceDigest = "*",
  policyDecisionId,
  admissionId,
  jti,
  lifetimeSeconds = 120,
} = {}) {
  const keys = await admissionKeys();
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS = keys.publicKeySet;

  const issuedAt = Math.floor(now / 1000);
  const claims = {
    principalId: principalId ?? "principal-" + task.tenantId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest: await taskAdmissionDigest(task),
    idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
    inputHash,
    membershipId: membershipId ?? "membership-" + task.tenantId,
    membershipVersion,
    policyScopeEpoch,
    policyRuleVersion,
    policyRuleResourceDigest,
    policyDecisionId: policyDecisionId ?? "policy-" + task.taskId,
    admissionId: admissionId ?? "admission-" + crypto.randomUUID(),
    jti: jti ?? "admission-jti-" + crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + lifetimeSeconds,
  };

  const grant = await createTaskAdmissionGrant(keys.privateKeySet, "test", claims);
  return { grant, claims };
}
