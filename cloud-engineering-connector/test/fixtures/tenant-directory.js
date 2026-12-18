export function createAllowTenantDirectory({
  membershipId = "test-membership",
  decisionId = "test-decision",
  policyVersion = "test-policy-v1",
} = {}) {
  return {
    idFromName: name => name,
    get: name => ({
      async getActiveMembership(input) {
        return {
          tenantId: input.tenantId,
          principalId: input.principalId,
          membershipId,
          role: "service-operator",
          status: "active",
          version: 1,
        };
      },
      async authorizeProjectAction(input) {
        return {
          principalId: input.principalId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          action: input.action,
          resourceDigest: input.resourceDigest,
          membershipId,
          membershipVersion: input.expectedMembershipVersion,
          policyScopeEpoch: 1,
          policyRuleVersion: 1,
          effect: "allow",
          decisionId,
          policyVersion,
        };
      },
    }),
  };
}
