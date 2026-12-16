import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

describe("TenantDirectory historical Registry reservation adapter", () => {
  it("exposes a tenant-scoped historical proof read with immutable task and Registry linkage", async () => {
    const proof = Object.freeze({
      found: true,
      valid: true,
      admissionId: "admission-a",
      tenantId: "tenant-a",
      projectId: "project-a",
      taskId: "task-a",
      environment: "staging",
      operationId: "operation-a",
      outboxId: "outbox-a",
      attemptNumber: 1,
      registryOperationDigest: "a".repeat(64),
      registryAcceptanceReceiptDigest: "b".repeat(64),
      registryLinkageDigest: "c".repeat(64),
      reservationAssertionJti: "reservation-jti-a",
      reservationKeyId: "reservation-key-a",
      reservationDigest: "d".repeat(64),
      reservedAt: 1_800_000_000_000,
    });
    let observedInput;
    const historicalRead = async input => {
      observedInput = input;
      return proof;
    };
    const stub = { getRegistryAdmissionReservation: historicalRead };
    const routedNames = [];
    const requestedIds = [];
    const namespace = {
      idFromName: name => {
        routedNames.push(name);
        return "do:" + name;
      },
      get: id => {
        requestedIds.push(id);
        return stub;
      },
    };

    const adapters = createTenantDirectoryAdapters(namespace, "tenant-a");
    assert.equal(
      typeof adapters.registryAdmissionStore.getHistoricalReservationProof,
      "function",
      "adapter must expose getHistoricalReservationProof",
    );
    const result = await adapters.registryAdmissionStore.getHistoricalReservationProof({
      admissionId: "admission-a",
      tenantId: "tenant-a",
    });

    assert.deepEqual(routedNames, ["tenant-a"]);
    assert.deepEqual(requestedIds, ["do:tenant-a"]);
    assert.deepEqual(observedInput, {
      admissionId: "admission-a",
      tenantId: "tenant-a",
    });
    assert.deepEqual(result, proof);
    assert.equal(result.projectId, "project-a");
    assert.equal(result.taskId, "task-a");
    assert.equal(result.operationId, "operation-a");
    assert.equal(result.registryLinkageDigest, "c".repeat(64));
  });

  it("rejects cross-tenant historical proof reads before invoking the Directory stub", async () => {
    let invoked = false;
    const namespace = {
      idFromName: name => name,
      get: () => ({
        getRegistryAdmissionReservation: async () => {
          invoked = true;
          return { found: false, valid: false };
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
        admissionId: "admission-a",
        tenantId: "tenant-b",
      }),
      error => error?.code === "TENANT_DIRECTORY_SCOPE_MISMATCH",
    );
    assert.equal(invoked, false);
  });
});
