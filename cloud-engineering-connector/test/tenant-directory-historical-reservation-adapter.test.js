import { describe, expect, it, vi } from "vitest";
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
    const historicalRead = vi.fn(async input => {
      expect(input).toEqual({
        tenantId: "tenant-a",
        projectId: "project-a",
        taskId: "task-a",
        operationId: "operation-a",
        admissionId: "admission-a",
        registryLinkageDigest: "a".repeat(64),
      });
      return proof;
    });
    const stub = {
      getHistoricalRegistryAdmissionReservation: historicalRead,
    };
    const namespace = {
      idFromName: vi.fn(name => name),
      get: vi.fn(() => stub),
    };

    const adapters = createTenantDirectoryAdapters(namespace, "tenant-a");
    await expect(
      adapters.registryAdmissionStore.getHistoricalReservationProof({
        tenantId: "tenant-a",
        projectId: "project-a",
        taskId: "task-a",
        operationId: "operation-a",
        admissionId: "admission-a",
        registryLinkageDigest: "a".repeat(64),
      }),
    ).resolves.toEqual(proof);

    expect(historicalRead).toHaveBeenCalledTimes(1);
    expect(namespace.idFromName).toHaveBeenCalledWith("tenant-a");
  });

  it("rejects cross-tenant historical proof reads before invoking the Directory stub", async () => {
    const historicalRead = vi.fn();
    const namespace = {
      idFromName: vi.fn(name => name),
      get: vi.fn(() => ({ getHistoricalRegistryAdmissionReservation: historicalRead })),
    };
    const adapters = createTenantDirectoryAdapters(namespace, "tenant-a");

    await expect(
      adapters.registryAdmissionStore.getHistoricalReservationProof({
        tenantId: "tenant-b",
        projectId: "project-a",
        taskId: "task-a",
        operationId: "operation-a",
        admissionId: "admission-a",
        registryLinkageDigest: "a".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });

    expect(historicalRead).not.toHaveBeenCalled();
  });
});
