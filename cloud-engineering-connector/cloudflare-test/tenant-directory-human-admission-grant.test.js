import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import {
  admissionTextDigest,
  createHumanTaskAdmissionGrant,
  decodeHumanTaskAdmissionGrantClaims,
  taskAdmissionDigest,
  taskAdmissionGrantDigest,
  verifyHumanTaskAdmissionGrant,
} from "../orchestrator-admission.js";

const ADMISSION_NOW = Date.now();
const OIDC_PRINCIPAL_ID = "oidc:v1:" + "c".repeat(64);
const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const privateKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) });
const publicKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) });

function adaptersFor(tenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
}

async function adminAssertion(keySet, operation, tenantId, projectId, nowMs, target) {
  return createTenantDirectoryAdminAssertion(keySet, "test", {
    subject: "tenant-directory-provisioner",
    operation,
    tenantId,
    projectId,
    nowMs,
    target,
  });
}

async function configureDirectory(tenantId, keySet) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = keySet;
  });
}

async function configureAdmissionSigner(tenantId, activeKid = "test", privateKeySet = privateKeys) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS = privateKeySet;
    instance.env.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID = activeKid;
  });
}

function makeTask(taskId, tenantId, projectId, now = ADMISSION_NOW) {
  return {
    taskId, tenantId, projectId, state: "SCHEDULED", version: 1,
    createdAt: now, updatedAt: now, executorId: "worker-human-admission-test", agentRound: 0,
  };
}

async function provision(tenantId, { status = "active", allow = true, signer = true, activeKid = "test" } = {}) {
  const adapters = adaptersFor(tenantId);
  const adminKeys = JSON.stringify({ test: "c".repeat(64) });
  await configureDirectory(tenantId, adminKeys);
  await adapters.provisioningStore.upsertMembership({
    assertion: await adminAssertion(adminKeys, "upsertMembership", tenantId, null, ADMISSION_NOW, {
      principalId: OIDC_PRINCIPAL_ID, membershipId: "membership-human-admission",
      role: "tenant-member", status, expectedVersion: 0,
    }),
    tenantId, principalId: OIDC_PRINCIPAL_ID, membershipId: "membership-human-admission",
    role: "tenant-member", status, expectedVersion: 0, now: ADMISSION_NOW,
  });
  let policy = null;
  if (allow) {
    policy = await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(adminKeys, "upsertProjectPolicy", tenantId, "project-human", ADMISSION_NOW + 1, {
        projectId: "project-human", principalId: OIDC_PRINCIPAL_ID, action: "task.create",
        resourceDigest: "*", effect: "allow", policyVersion: "human-task-policy-v1",
        status: "active", expectedVersion: 0,
      }),
      tenantId, projectId: "project-human", principalId: OIDC_PRINCIPAL_ID,
      action: "task.create", resourceDigest: "*", effect: "allow",
      policyVersion: "human-task-policy-v1", status: "active", expectedVersion: 0,
      now: ADMISSION_NOW + 1,
    });
  }
  if (signer) await configureAdmissionSigner(tenantId, activeKid);
  return { adapters, policy };
}

async function issue(adapters, tenantId, overrides = {}) {
  const task = overrides.task ?? makeTask("task-human-admission-01", tenantId, "project-human");
  return adapters.admissionGrantStore.issueTaskAdmissionGrant({
    tenantId, principalId: OIDC_PRINCIPAL_ID, task,
    idempotencyKey: "idempotency-human-admission-01",
    inputHash: "a".repeat(64), expectedMembershipVersion: 1, ...overrides,
  });
}

describe("TenantDirectory human Task Admission Grant", () => {
  it("signs a canonical human Grant with the Worker runtime's Ed25519 key implementation", async () => {
    const jwk = JSON.parse(privateKeys).test;
    console.log("HUMAN_GRANT_JWK_SHAPE", JSON.stringify({ kty: jwk.kty, crv: jwk.crv, alg: jwk.alg ?? null, use: jwk.use ?? null, key_ops: jwk.key_ops, ext: jwk.ext, x_length: jwk.x?.length, d_length: jwk.d?.length }));
    const nowMs = Date.now();
    const issuedAt = Math.floor(nowMs / 1000);
    const grant = await createHumanTaskAdmissionGrant(privateKeys, "test", {
      principalId: OIDC_PRINCIPAL_ID,
      tenantId: "tenant-signing-probe",
      projectId: "project-signing-probe",
      taskId: "task-signing-probe",
      taskDigest: "b".repeat(64),
      idempotencyKeyDigest: "c".repeat(64),
      inputHash: "d".repeat(64),
      membershipId: "membership-signing-probe",
      membershipVersion: 1,
      policyScopeEpoch: 1,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "*",
      policyDecisionId: "policy-signing-probe",
      admissionId: "admission-signing-probe",
      jti: "jti-signing-probe-00000001",
      issuedAt,
      expiresAt: issuedAt + 300,
      nowMs,
    });
    expect(await taskAdmissionGrantDigest(grant)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("issues a short-lived signed human_oidc Grant bound to current Membership and task.create policy", async () => {
    const tenantId = "tenant-human-grant-allow";
    const { adapters, policy } = await provision(tenantId);
    const task = makeTask("task-human-grant-allow", tenantId, "project-human");
    const idempotencyKey = "idempotency-human-grant-allow";
    const inputHash = "a".repeat(64);
    const taskDigestBeforeIssue = await taskAdmissionDigest(task);
    const decisionBeforeIssue = await adapters.authorizationStore.authorizeProjectAction({
      tenantId, principalId: OIDC_PRINCIPAL_ID, projectId: "project-human",
      action: "task.create", resourceDigest: taskDigestBeforeIssue, expectedMembershipVersion: 1,
    });
    expect(decisionBeforeIssue).toMatchObject({
      principalId: OIDC_PRINCIPAL_ID, tenantId, projectId: "project-human",
      action: "task.create", resourceDigest: taskDigestBeforeIssue,
      membershipId: "membership-human-admission", membershipVersion: 1,
      effect: "allow", policyScopeEpoch: 1, policyRuleVersion: 1,
      policyRuleResourceDigest: "*", decisionId: policy.decisionId,
    });
    const result = await issue(adapters, tenantId, { task, idempotencyKey, inputHash });
    const claims = decodeHumanTaskAdmissionGrantClaims(result.grant).claims;
    const taskDigest = await taskAdmissionDigest(task);
    const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
    expect(claims).toMatchObject({
      iss: "tenant-directory", aud: "orchestrator-ledger", admissionMode: "human_oidc",
      sub: OIDC_PRINCIPAL_ID, tenantId, projectId: "project-human", taskId: task.taskId,
      taskDigest, idempotencyKeyDigest, inputHash,
      membershipId: "membership-human-admission", membershipVersion: 1,
      policyScopeEpoch: 1, policyRuleVersion: 1, policyRuleResourceDigest: "*",
      policyDecisionId: policy.decisionId, admissionId: result.admissionId,
    });
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.jti).toMatch(/^jti-[a-f0-9]{32}$/);
    expect(result.expiresAt).toBe(claims.exp);
    await expect(verifyHumanTaskAdmissionGrant(publicKeys, result.grant, {
      principalId: OIDC_PRINCIPAL_ID, tenantId, projectId: "project-human", taskId: task.taskId,
      taskDigest, idempotencyKeyDigest, inputHash, membershipId: "membership-human-admission",
      membershipVersion: 1, policyScopeEpoch: 1, policyRuleVersion: 1,
      policyRuleResourceDigest: "*", policyDecisionId: policy.decisionId,
      admissionId: result.admissionId, jti: claims.jti, issuedAt: claims.iat,
      expiresAt: claims.exp, nowMs: Date.now(),
    })).resolves.toMatchObject({ admissionMode: "human_oidc", sub: OIDC_PRINCIPAL_ID });
    const expectedGrantDigest = await taskAdmissionGrantDigest(result.grant);
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const events = instance.ctx.storage.sql.exec(
        "SELECT operation, actor_id, target_digest, details_json FROM tenant_directory_audit_events WHERE operation='issueTaskAdmissionGrant'",
      ).toArray();
      expect(events).toHaveLength(1);
      expect(events[0].actor_id).toBe(OIDC_PRINCIPAL_ID);
      const details = JSON.parse(events[0].details_json);
      expect(details.grantDigest).toBe(events[0].target_digest);
      expect(details.admissionMode).toBe("human_oidc");
      expect(JSON.stringify(events)).not.toContain(result.grant);
      expect(JSON.stringify(events)).not.toContain(privateKeys);
      expect(expectedGrantDigest).toBe(details.grantDigest);
    });
  });

  it("fails closed for default-deny policy, suspended membership and stale membership version", async () => {
    const denied = await provision("tenant-human-grant-deny", { allow: false });
    await expect(issue(denied.adapters, "tenant-human-grant-deny")).rejects.toMatchObject({ code: "TASK_ADMISSION_DENIED" });
    const suspended = await provision("tenant-human-grant-suspended", { status: "suspended" });
    await expect(issue(suspended.adapters, "tenant-human-grant-suspended")).rejects.toMatchObject({ code: "TASK_ADMISSION_DENIED" });
    const stale = await provision("tenant-human-grant-stale");
    await expect(issue(stale.adapters, "tenant-human-grant-stale", { expectedMembershipVersion: 2 })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE" });
  });

  it("rejects service bearer, tenant substitution, caller time and missing signing configuration", async () => {
    const tenantId = "tenant-human-grant-invalid";
    const { adapters } = await provision(tenantId);
    await expect(adapters.admissionGrantStore.issueTaskAdmissionGrant({
      tenantId, principalId: "service:shared-mcp-bearer", task: makeTask("task-service", tenantId, "project-human"),
      idempotencyKey: "idempotency-service", inputHash: "a".repeat(64), expectedMembershipVersion: 1,
    })).rejects.toMatchObject({ code: "TASK_ADMISSION_HUMAN_PRINCIPAL_REQUIRED" });
    await expect(issue(adapters, tenantId, { task: makeTask("task-wrong-tenant", "tenant-other", "project-human") }))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
    await expect(issue(adapters, tenantId, { now: 1 }))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_CALLER_TIMESTAMP_FORBIDDEN" });
    const noSigner = await provision("tenant-human-grant-no-signer", { signer: false });
    const noSignerStub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName("tenant-human-grant-no-signer"));
    await runInDurableObject(noSignerStub, instance => {
      instance.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS = "";
      instance.env.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID = "";
    });
    await expect(issue(noSigner.adapters, "tenant-human-grant-no-signer"))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMISSION_SIGNING_UNAVAILABLE" });
  });
});
