const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function tenantId(value) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw Object.assign(new Error("Tenant selector is invalid."), { code: "TENANT_SELECTION_REQUIRED" });
  }
  return value;
}

export function createTenantDirectoryAdapters(namespace, selectedTenantId) {
  if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
    throw new TypeError("TENANT_DIRECTORY namespace is unavailable.");
  }
  const boundTenantId = tenantId(selectedTenantId);
  const stub = namespace.get(namespace.idFromName(boundTenantId));

  function assertTenant(input) {
    if (!input || tenantId(input.tenantId) !== boundTenantId) {
      throw Object.assign(new Error("Tenant Directory scope mismatch."), { code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
    }
  }

  return Object.freeze({
    membershipStore: Object.freeze({
      async getActiveMembership(input) {
        assertTenant(input);
        return stub.getActiveMembership(input);
      },
      async issueMembershipAssertion(input) {
        assertTenant(input);
        return stub.issueMembershipAssertion(input);
      },
    }),
    authorizationStore: Object.freeze({
      async authorizeProjectAction(input) {
        assertTenant(input);
        return stub.authorizeProjectAction(input);
      },
    }),
    admissionGrantStore: Object.freeze({
      async issueTaskAdmissionGrant(input) {
        assertTenant(input);
        return stub.issueTaskAdmissionGrant(input);
      },
    }),
    executionStartStore: Object.freeze({
      async reserveExecutionStart(input) {
        assertTenant(input);
        return stub.reserveExecutionStart(input);
      },
    }),
    registryAdmissionStore: Object.freeze({
      async discoverUniqueActiveOperation(input) {
        assertTenant(input);
        return stub.discoverUniqueActiveRegistryOperation(input);
      },
      async discoverActiveOperation(input) {
        assertTenant(input);
        return stub.discoverActiveRegistryOperation(input);
      },
      async getOperationReceipt(input) {
        assertTenant(input);
        return stub.getRegistryOperationReceipt(input);
      },
      async claimOutbox(input) {
        assertTenant(input);
        return stub.claimRegistryOperationOutbox(input);
      },
      async getHistoricalReservation(input) {
        assertTenant(input);
        return stub.getHistoricalRegistryAdmissionReservation(input);
      },
      async getReservationContext(input) {
        assertTenant(input);
        return stub.getRegistryAdmissionReservationContext(input);
      },
      async reserveRegistryAdmission(input) {
        assertTenant(input);
        return stub.reserveRegistryAdmission(input);
      },
    }),
    leaseRenewalStore: Object.freeze({
      async reserveLeaseRenewal(input) {
        assertTenant(input);
        return stub.reserveLeaseRenewal(input);
      },
    }),
    provisioningStore: Object.freeze({
      async upsertMembership(input) {
        assertTenant(input);
        return stub.upsertMembership(input);
      },
      async revokeMembership(input) {
        assertTenant(input);
        return stub.revokeMembership(input);
      },
      async beginMembershipRevocation(input) {
        assertTenant(input);
        return stub.beginMembershipRevocation(input);
      },
      async finalizeMembershipRevocation(input) {
        assertTenant(input);
        return stub.finalizeMembershipRevocation(input);
      },
      async reconcileMembershipRevocations(input) {
        assertTenant(input);
        return stub.reconcileMembershipRevocations(input);
      },
      async upsertProjectPolicy(input) {
        assertTenant(input);
        return stub.upsertProjectPolicy(input);
      },
      async rotateExecutionSigningKey(input) {
        assertTenant(input);
        return stub.rotateExecutionSigningKey(input);
      },
      async emergencyReplaceExecutionSigningKey(input) {
        assertTenant(input);
        return stub.emergencyReplaceExecutionSigningKey(input);
      },
      async revokeExecutionSigningKey(input) {
        assertTenant(input);
        return stub.revokeExecutionSigningKey(input);
      },
      async rewrapExecutionSigningKeys(input) {
        assertTenant(input);
        return stub.rewrapExecutionSigningKeys(input);
      },
    }),
  });
}
