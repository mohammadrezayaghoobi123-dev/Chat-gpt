import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

describe("TenantDirectory historical Registry reservation adapter", () => {
  it("exposes a tenant-scoped historical reservation proof read independent of current outbox lease state", async () => {
    const proof = Object.freeze({
      found: true,
      valid: true,
      tenantId: "tenant-a",
      projectId: "project-a",
      taskId: "task-a",
      operationId: "operation-a",
      admissionId: "admission-a",
      registryLinkageDigest: "a".repeat(64),
      reservationReceiptDigest: "b".repeat(64),
      reservationAssertionJti: "reservation-jti-a",
      claimGenerationAtReservation: 3,
      reservedAt: 1_800_000_000_000,
    });
    let observedInput;
    const historicalRead = async input => {
      observedInput = input;
      return proof;
    };
    const stub = { getHistoricalRegistryAdmissionReservation: historicalRead };
    const namespace = {
      idFromName: name => name,
      get: () => stub,
    };

    const adapters = createTenantDirectoryAdapters(namespace, "tenant-a");
    assert.equal(
      typeof adapters.registryAdmissionStore.getHistoricalReservationProof,
      "function",
      "adapter must expose getHistoricalReservationProof",
    );
    const result = await adapters.registryAdmissionStore.getHistoricalReservationProof({
      tenantId: "tenant-a",
      projectId: "project-a",
      taskId: "task-a",
      operationId: "operation-a",
      admissionId: "admission-a",
      registryLinkageDigest: "a".repeat(64),
    });

    assert.deepEqual(observedInput, {
      tenantId: "tenant-a",
      projectId: "project-a",
      taskId: "task-a",
      operationId: "operation-a",
      admissionId: "admission-a",
      registryLinkageDigest: "a".repeat(64),
    });
    assert.deepEqual(result, proof);
  });

  it("rejects cross-tenant historical proof reads before invoking the Directory stub", async () => {
    let invoked = false;
    const namespace = {
      idFromName: name => name,
      get: () => ({
        getHistoricalRegistryAdmissionReservation: async () => {
          invoked = true;
          return null;
        },
      }),
    };
    const adapters = createTenantDirectoryAdapters(namespace, "tenant-a");
    assert.equal(
      typeof adapters.registryAdmissionStore.getHistoricalReservationProof,
      "function",
      "adapter must expose getHistoricalReservationProof",
    );

    await assert.rejects(
      () => adapters.registryAdmissionStore.getHistoricalReservationProof({
        tenantId: "tenant-b",
        projectId: "project-a",
        taskId: "task-a",
        operationId: "operation-a",
        admissionId: "admission-a",
        registryLinkageDigest: "a".repeat(64),
      }),
      error => error?.code === "TENANT_DIRECTORY_SCOPE_MISMATCH",
    );
    assert.equal(invoked, false);
  });
});
