import { describe, expect, it } from "vitest";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyLeaseRenewalPermit } from "../orchestrator-execution-permit.js";

const NOW_MS = 1_800_000_000_000;
const KEY_ID = "tenant-key-renewal-v1";

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function encodeBase64Url(bytes) {
  return bytesToBase64(bytes).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}

async function makeSignedPermit({
  claimOverrides = {},
  expectedOverrides = {},
  status = "active",
  verifyOnlyUntil = null,
  algorithm = "Ed25519",
  keySetTenantId = "tenant-renewal-alpha",
  canonical = true,
} = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const nowSeconds = Math.floor(NOW_MS / 1000);
  const expected = {
    tenantId: "tenant-renewal-alpha",
    projectId: "project-renewal-red",
    principalId: "principal-renewal-alpha",
    taskId: "task-renewal-42",
    taskDigest: "a".repeat(64),
    membershipId: "membership-renewal-42",
    membershipVersion: 3,
    workerId: "worker-renewal-alpha",
    action: "task.execute",
    taskVersion: 6,
    taskState: "RUNNING",
    leaseWorkerId: "worker-renewal-alpha",
    leaseGeneration: 7,
    leaseUntil: NOW_MS + 120_000,
    leaseMs: 30_000,
    renewalOperationId: "renewal-operation-42",
    leaseRenewalReservationId: "lease-renewal-reservation-42",
    requestDigest: "c".repeat(64),
    nowMs: NOW_MS,
    ...expectedOverrides,
  };
  const claims = {
    v: 1,
    iss: "tenant-directory",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    workerId: expected.workerId,
    action: expected.action,
    taskVersion: expected.taskVersion,
    taskState: expected.taskState,
    leaseWorkerId: expected.leaseWorkerId,
    leaseGeneration: expected.leaseGeneration,
    leaseUntil: expected.leaseUntil,
    leaseMs: expected.leaseMs,
    renewalOperationId: expected.renewalOperationId,
    leaseRenewalReservationId: expected.leaseRenewalReservationId,
    requestDigest: expected.requestDigest,
    iat: nowSeconds - 1,
    exp: nowSeconds + 29,
    jti: "lrp-test-renewal-42",
    ...claimOverrides,
  };
  const payloadText = canonical ? canonicalJson(claims) : JSON.stringify(claims);
  const payload = encodeBase64Url(new TextEncoder().encode(payloadText));
  const signingInput = "lrp1." + KEY_ID + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(signingInput),
  ));
  const permit = signingInput + "." + encodeBase64Url(signature);
  const keyMetadata = { algorithm, status, publicKey: bytesToBase64(publicKeyBytes) };
  if (status === "verify_only") keyMetadata.verifyOnlyUntil = verifyOnlyUntil;
  const publicKeySet = canonicalJson({
    tenantId: keySetTenantId,
    keys: { [KEY_ID]: keyMetadata },
  });
  return { expected, claims, permit, publicKeySet, publicKeyBytes };
}

async function verify(fixture, overrides = {}) {
  return verifyLeaseRenewalPermit(
    fixture.publicKeySet,
    fixture.permit,
    { ...fixture.expected, ...overrides },
  );
}

describe("TenantDirectory Lease-renewal Permit verification", () => {
  it("verifies the Directory signature and exact renewal, membership, Task and Lease snapshot", async () => {
    const fixture = await makeSignedPermit();
    const verified = await verify(fixture);
    expect(verified).toMatchObject({
      algorithm: "Ed25519",
      keyId: KEY_ID,
      tenantId: fixture.expected.tenantId,
      projectId: fixture.expected.projectId,
      principalId: fixture.expected.principalId,
      taskId: fixture.expected.taskId,
      taskDigest: fixture.expected.taskDigest,
      membershipId: fixture.expected.membershipId,
      membershipVersion: fixture.expected.membershipVersion,
      workerId: fixture.expected.workerId,
      action: fixture.expected.action,
      taskVersion: fixture.expected.taskVersion,
      taskState: fixture.expected.taskState,
      leaseWorkerId: fixture.expected.leaseWorkerId,
      leaseGeneration: fixture.expected.leaseGeneration,
      leaseUntil: fixture.expected.leaseUntil,
      leaseMs: fixture.expected.leaseMs,
      renewalOperationId: fixture.expected.renewalOperationId,
      leaseRenewalReservationId: fixture.expected.leaseRenewalReservationId,
      requestDigest: fixture.expected.requestDigest,
      jti: fixture.claims.jti,
      issuedAt: fixture.claims.iat,
      expiresAt: fixture.claims.exp,
    });
  });

  it.each([
    ["tenant", { tenantId: "tenant-foreign" }],
    ["project", { projectId: "project-foreign" }],
    ["principal", { principalId: "principal-foreign" }],
    ["Task", { taskId: "task-foreign" }],
    ["Task digest", { taskDigest: "d".repeat(64) }],
    ["membership", { membershipId: "membership-foreign" }],
    ["membership version", { membershipVersion: 4 }],
    ["worker", { workerId: "worker-foreign" }],
    ["action", { action: "task.delete" }],
    ["Task version", { taskVersion: 7 }],
    ["Task state", { taskState: "SCHEDULED" }],
    ["Lease worker", { leaseWorkerId: "worker-foreign" }],
    ["Lease generation", { leaseGeneration: 8 }],
    ["Lease expiry snapshot", { leaseUntil: NOW_MS + 120_001 }],
    ["Lease duration", { leaseMs: 30_001 }],
    ["renewal operation", { renewalOperationId: "renewal-operation-foreign" }],
    ["renewal reservation", { leaseRenewalReservationId: "lease-renewal-reservation-foreign" }],
    ["request digest", { requestDigest: "e".repeat(64) }],
  ])("rejects expected-scope substitution of %s", async (_label, override) => {
    const fixture = await makeSignedPermit();
    await expect(verify(fixture, override))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
  });

  it("rejects a correctly signed permit whose claims substitute a different renewal reservation or Lease snapshot", async () => {
    for (const claimOverrides of [
      { leaseRenewalReservationId: "lease-renewal-reservation-foreign" },
      { renewalOperationId: "renewal-operation-foreign" },
      { leaseGeneration: 99 },
      { leaseUntil: NOW_MS + 1 },
      { leaseMs: 1 },
      { workerId: "worker-foreign" },
    ]) {
      const fixture = await makeSignedPermit({ claimOverrides });
      await expect(verify(fixture))
        .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
    }
  });

  it("rejects altered signatures, wrong issuer and audience, unsupported versions and non-canonical claims", async () => {
    const valid = await makeSignedPermit();
    const last = valid.permit.slice(-1);
    await expect(verify({
      ...valid,
      permit: valid.permit.slice(0, -1) + (last === "A" ? "B" : "A"),
    })).rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });

    for (const claimOverrides of [
      { iss: "untrusted-directory" },
      { aud: "another-service" },
      { v: 2 },
    ]) {
      const fixture = await makeSignedPermit({ claimOverrides });
      await expect(verify(fixture))
        .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
    }
    const nonCanonical = await makeSignedPermit({ canonical: false });
    await expect(verify(nonCanonical))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
  });

  it("rejects expired, future-issued and overlong permits", async () => {
    const nowSeconds = Math.floor(NOW_MS / 1000);
    const expired = await makeSignedPermit({
      claimOverrides: { iat: nowSeconds - 31, exp: nowSeconds },
    });
    await expect(verify(expired))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });

    const futureIssued = await makeSignedPermit({
      claimOverrides: { iat: nowSeconds + 6, exp: nowSeconds + 30 },
    });
    await expect(verify(futureIssued))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });

    const overlong = await makeSignedPermit({
      claimOverrides: { iat: nowSeconds - 1, exp: nowSeconds + 30 },
    });
    await expect(verify(overlong))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
  });

  it("rejects a tenant-mismatched, revoked or non-Ed25519 trusted public key", async () => {
    for (const options of [
      { keySetTenantId: "tenant-foreign" },
      { status: "revoked" },
      { algorithm: "HS256" },
    ]) {
      const fixture = await makeSignedPermit(options);
      await expect(verify(fixture))
        .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
    }
  });

  it("requires the renewal-specific schema and rejects Start Reservation fields", async () => {
    const fixture = await makeSignedPermit({
      claimOverrides: { startReservationId: "start-reservation-forbidden" },
    });
    await expect(verify(fixture))
      .rejects.toMatchObject({ code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID" });
  });
});
