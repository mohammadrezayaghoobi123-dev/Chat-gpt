import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { verifyTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";

const token = "tenant-directory-control-token-".padEnd(48, "x");
const keySet = JSON.stringify({ control: "a".repeat(64) });
const tenantId = "tenant-control-test";
const request = (body, authorization = "Bearer " + token) => new Request(
  "https://example.test/admin/tenant-directory",
  {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization ? { authorization } : {}),
      "cf-connecting-ip": "203.0.113.20",
    },
    body: JSON.stringify(body),
  },
);
function baseEnv(overrides = {}) {
  return {
    TENANT_DIRECTORY_CONTROL_TOKEN: token,
    TENANT_DIRECTORY_CONTROL_TENANTS: JSON.stringify([tenantId]),
    TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS: keySet,
    TENANT_DIRECTORY_ADMIN_ASSERTION_ACTIVE_KID: "control",
    MCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          return {
            pending: true,
            replay: false,
            tenantId: input.tenantId,
            principalId: input.principalId,
            transitionId: input.transitionId,
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations(input) {
          return {
            examined: 1, finalized: 1, pending: 0, failed: 0,
            hasMore: false, nextCursor: null,
            results: [{ createdAt: input.after?.createdAt ?? 1, transitionId: input.after?.transitionId ?? "transition-control-1", status: "FINALIZED", reason: null }],
          };
        },
      }),
    },
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => ({
        async applyMembershipRevocationFence(input) {
          assert.equal(input.transitionAssertion, "signed-transition-assertion");
          return { applied: true, replay: false, transitionId: "transition-control-1" };
        },
      }),
    },
    ...overrides,
  };
}

test("Tenant Directory control plane fails closed when its dedicated credential is absent", async () => {
  const response = await worker.fetch(request({ action: "reconcile", tenantId }), {
    ...baseEnv(),
    TENANT_DIRECTORY_CONTROL_TOKEN: undefined,
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "tenant_directory_control_not_configured" });
});

test("Tenant Directory control plane rejects missing credentials before touching tenant state", async () => {
  let directoryCalls = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => {
        directoryCalls += 1;
        throw new Error("Directory must not be accessed before authentication");
      },
    },
  });
  const response = await worker.fetch(request({ action: "reconcile", tenantId }, null), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
  assert.equal(directoryCalls, 0);
});

test("Tenant Directory control plane rejects tenants outside the explicit credential scope", async () => {
  let directoryCalls = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => {
        directoryCalls += 1;
        throw new Error("Out-of-scope tenant must not be accessed");
      },
    },
  });
  const response = await worker.fetch(request({ action: "reconcile", tenantId: "tenant-outside-scope" }), env);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "tenant_scope_denied" });
  assert.equal(directoryCalls, 0);
});

test("Tenant Directory control plane signs and executes a revoke transition before reconciliation", async () => {
  let applied = 0;
  let reconciled = 0;
  let verifiedAssertion;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          verifiedAssertion = await verifyTenantDirectoryAdminAssertion(
            keySet,
            input.assertion,
            {
              subject: "tenant-directory-provisioner",
              operation: "beginMembershipRevocation",
              tenantId,
              projectId: null,
              nowMs: input.now,
              target: {
                principalId: "principal-control-1",
                expectedVersion: 4,
                transitionId: "transition-control-1",
              },
            },
          );
          return {
            pending: true,
            replay: false,
            tenantId,
            principalId: "principal-control-1",
            transitionId: "transition-control-1",
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations(input) {
          reconciled += 1;
          assert.equal(input.tenantId, tenantId);
          assert.equal(input.limit, 20);
          return {
            examined: 1, finalized: 1, pending: 0, failed: 0,
            hasMore: false, nextCursor: null,
            results: [{ createdAt: 1, transitionId: "transition-control-1", status: "FINALIZED", reason: null }],
          };
        },
      }),
    },
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => ({
        async applyMembershipRevocationFence(input) {
          applied += 1;
          assert.equal(input.transitionAssertion, "signed-transition-assertion");
          return { applied: true, replay: false, transitionId: "transition-control-1" };
        },
      }),
    },
  });
  const response = await worker.fetch(request({
    action: "revoke",
    tenantId,
    principalId: "principal-control-1",
    expectedVersion: 4,
    transitionId: "transition-control-1",
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    revocation: {
      pending: true,
      replay: false,
      principalId: "principal-control-1",
      transitionId: "transition-control-1",
    },
    ledger: { applied: true, replay: false, transitionId: "transition-control-1" },
    reconciliation: {
      examined: 1, finalized: 1, pending: 0, failed: 0,
      hasMore: false, nextCursor: null,
      results: [{ createdAt: 1, transitionId: "transition-control-1", status: "FINALIZED", reason: null }],
    },
  });
  assert.equal(verifiedAssertion.operation, "beginMembershipRevocation");
  assert.equal(applied, 1);
  assert.equal(reconciled, 1);
});

test("Tenant Directory control plane validates request shape and rate-limits independently", async () => {
  let rateLimitKey;
  const env = baseEnv({
    MCP_RATE_LIMITER: {
      limit: async input => {
        rateLimitKey = input.key;
        return { success: false };
      },
    },
  });
  const response = await worker.fetch(request({ action: "reconcile", tenantId }), env);
  assert.equal(rateLimitKey, "tenant-directory-control:203.0.113.20");
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "60");
});

test("Tenant Directory reconciliation reports incomplete work as accepted but not complete", async () => {
  let received;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async reconcileMembershipRevocations(input) {
          received = input;
          return {
            examined: 2, finalized: 1, pending: 1, failed: 0,
            hasMore: true, nextCursor: { createdAt: 123, transitionId: "transition-control-2" },
            results: [
              { createdAt: 122, transitionId: "transition-control-1", status: "FINALIZED", reason: null },
              { createdAt: 123, transitionId: "transition-control-2", status: "PENDING", reason: "LEDGER_RECEIPT_NOT_FOUND" },
            ],
          };
        },
      }),
    },
  });
  const response = await worker.fetch(request({
    action: "reconcile",
    tenantId,
    limit: 2,
    after: { createdAt: 100, transitionId: "transition-control-0" },
  }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(received, {
    tenantId,
    limit: 2,
    after: { createdAt: 100, transitionId: "transition-control-0" },
  });
  const body = await response.json();
  assert.equal(body.accepted, true);
  assert.equal(body.reconciliation.pending, 1);
  assert.equal(body.reconciliation.hasMore, true);
});

test("Tenant Directory control plane returns pending unknown state after a Ledger outage", async () => {
  let reconciliationCalls = 0;
  const env = baseEnv({
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => { throw new Error("synthetic Ledger outage"); },
    },
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          return {
            pending: true, replay: false, tenantId: input.tenantId,
            principalId: input.principalId, transitionId: input.transitionId,
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations() {
          reconciliationCalls += 1;
          throw new Error("reconciliation must wait for Ledger recovery");
        },
      }),
    },
  });
  const response = await worker.fetch(request({
    action: "revoke", tenantId, principalId: "principal-control-2",
    expectedVersion: 2, transitionId: "transition-control-2",
  }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    revocation: {
      pending: true, replay: false, principalId: "principal-control-2",
      transitionId: "transition-control-2",
    },
    ledger: { applied: "unknown" },
    reconciliation: null,
  });
  assert.equal(reconciliationCalls, 0);
});

test("Tenant Directory control plane refuses browser-origin requests before state access", async () => {
  let directoryCalls = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => { directoryCalls += 1; throw new Error("must not access Directory"); },
    },
  });
  const req = request({ action: "reconcile", tenantId });
  const headers = new Headers(req.headers);
  headers.set("origin", "https://attacker.example");
  const response = await worker.fetch(new Request(req, { headers }), env);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "forbidden_origin" });
  assert.equal(directoryCalls, 0);
});

test("Tenant Directory control plane rejects malformed reconciliation cursors before Directory access", async () => {
  let directoryCalls = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => {
        directoryCalls += 1;
        throw new Error("Malformed cursor must be rejected at the HTTP boundary");
      },
    },
  });
  const response = await worker.fetch(request({
    action: "reconcile",
    tenantId,
    after: { createdAt: "not-a-number", transitionId: "transition-control-3", injected: true },
  }), env);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid_reconciliation_cursor" });
  assert.equal(directoryCalls, 0);
});

test("Tenant Directory control plane preserves a committed Ledger result when Directory finalization is unavailable", async () => {
  let ledgerApplied = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          return {
            pending: true, replay: false, tenantId: input.tenantId,
            principalId: input.principalId, transitionId: input.transitionId,
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations() {
          throw new Error("synthetic Directory finalization outage");
        },
      }),
    },
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => ({
        async applyMembershipRevocationFence() {
          ledgerApplied += 1;
          return { applied: true, replay: false, transitionId: "transition-control-4" };
        },
      }),
    },
  });
  const response = await worker.fetch(request({
    action: "revoke", tenantId, principalId: "principal-control-4",
    expectedVersion: 2, transitionId: "transition-control-4",
  }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    revocation: {
      pending: true, replay: false, principalId: "principal-control-4",
      transitionId: "transition-control-4",
    },
    ledger: { applied: true, replay: false, transitionId: "transition-control-4" },
    reconciliation: { status: "unknown" },
  });
  assert.equal(ledgerApplied, 1);
});

test("Tenant Directory control plane refuses reuse of the shared MCP credential", async () => {
  const response = await worker.fetch(request({ action: "reconcile", tenantId }), {
    ...baseEnv(),
    MCP_AUTH_TOKEN: token,
    TENANT_DIRECTORY_CONTROL_TOKEN: token,
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "tenant_directory_control_not_configured" });
});

test("Tenant Directory control plane signs revocations during a governed two-key overlap", async () => {
  const rotatedKeySet = JSON.stringify({
    previous: "a".repeat(64),
    current: "b".repeat(64),
  });
  const policyFor = now => ({
    activeKid: "current",
    verifyOnlyUntil: { previous: now + 60_000 },
  });
  let verified;
  const env = baseEnv({
    TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS: rotatedKeySet,
    TENANT_DIRECTORY_ADMIN_ASSERTION_ACTIVE_KID: "current",
    TENANT_DIRECTORY_ADMIN_ASSERTION_KEY_POLICY: JSON.stringify({
      activeKid: "current",
      verifyOnlyUntil: { previous: Date.now() + 60_000 },
    }),
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          const policy = policyFor(input.now);
          verified = await verifyTenantDirectoryAdminAssertion(
            rotatedKeySet,
            input.assertion,
            {
              subject: "tenant-directory-provisioner",
              operation: "beginMembershipRevocation",
              tenantId,
              projectId: null,
              nowMs: input.now,
              target: {
                principalId: "principal-rotation-1",
                expectedVersion: 3,
                transitionId: "transition-rotation-1",
              },
            },
            policy,
          );
          return {
            pending: true, replay: false, tenantId,
            principalId: "principal-rotation-1",
            transitionId: "transition-rotation-1",
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations() {
          return {
            examined: 1, finalized: 1, pending: 0, failed: 0,
            hasMore: false, nextCursor: null,
            results: [{ createdAt: 1, transitionId: "transition-rotation-1", status: "FINALIZED", reason: null }],
          };
        },
      }),
    },
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => ({
        async applyMembershipRevocationFence() {
          return { applied: true, replay: false, transitionId: "transition-rotation-1" };
        },
      }),
    },
  });
  const response = await worker.fetch(request({
    action: "revoke",
    tenantId,
    principalId: "principal-rotation-1",
    expectedVersion: 3,
    transitionId: "transition-rotation-1",
  }), env);
  assert.equal(response.status, 200);
  assert.equal(verified.operation, "beginMembershipRevocation");
  assert.equal(verified.tenantId, tenantId);
});

test("Tenant Directory control plane keeps malformed reconciliation summaries unknown", async () => {
  let directoryCalls = 0;
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async reconcileMembershipRevocations() {
          directoryCalls += 1;
          return {
            examined: 1,
            finalized: 0,
            pending: 0,
            failed: 0,
            hasMore: false,
            nextCursor: null,
            results: [],
          };
        },
      }),
    },
  });

  const response = await worker.fetch(request({ action: "reconcile", tenantId }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    reconciliation: { status: "unknown" },
  });
  assert.equal(directoryCalls, 1);
});
test("Tenant Directory control plane keeps revoke reconciliation unknown when its summary is inconsistent", async () => {
  const transitionId = "transition-malformed-revoke";
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async beginMembershipRevocation(input) {
          return {
            pending: true,
            replay: false,
            tenantId: input.tenantId,
            principalId: input.principalId,
            transitionId: input.transitionId,
            transitionAssertion: "signed-transition-assertion",
          };
        },
        async reconcileMembershipRevocations() {
          return {
            examined: 1,
            finalized: 1,
            pending: 0,
            failed: 0,
            hasMore: false,
            nextCursor: null,
            results: [],
          };
        },
      }),
    },
    ORCHESTRATOR_LEDGER: {
      idFromName: value => value,
      get: () => ({
        async applyMembershipRevocationFence() {
          return { applied: true, replay: false, transitionId };
        },
      }),
    },
  });

  const response = await worker.fetch(request({
    action: "revoke",
    tenantId,
    principalId: "principal-malformed-revoke",
    expectedVersion: 4,
    transitionId,
  }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    revocation: {
      pending: true,
      replay: false,
      principalId: "principal-malformed-revoke",
      transitionId,
    },
    ledger: { applied: true, replay: false, transitionId },
    reconciliation: { status: "unknown" },
  });
});
test("Tenant Directory control plane rejects hostile reconciliation-summary mutations", async (t) => {
  const scenarios = [
    {
      name: "duplicate transition IDs",
      limit: 2,
      summary: {
        examined: 2,
        finalized: 2,
        pending: 0,
        failed: 0,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: 1, transitionId: "duplicate-transition", status: "FINALIZED", reason: null },
          { createdAt: 1, transitionId: "duplicate-transition", status: "FINALIZED", reason: null },
        ],
      },
    },
    {
      name: "status counters disagree with result rows",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 1,
        pending: 0,
        failed: 0,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: 1, transitionId: "status-mismatch-transition", status: "PENDING", reason: "LEDGER_RECEIPT_NOT_FOUND" },
        ],
      },
    },
    {
      name: "pagination cursor is not bound to the final result",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 1,
        pending: 0,
        failed: 0,
        hasMore: true,
        nextCursor: { createdAt: 123, transitionId: "different-transition" },
        results: [
          { createdAt: 123, transitionId: "actual-final-transition", status: "FINALIZED", reason: null },
        ],
      },
    },
    {
      name: "pagination cursor timestamp is not bound to the final result",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 1,
        pending: 0,
        failed: 0,
        hasMore: true,
        nextCursor: { createdAt: 123, transitionId: "timestamp-bound-transition" },
        results: [
          { createdAt: 122, transitionId: "timestamp-bound-transition", status: "FINALIZED", reason: null },
        ],
      },
    },
    {
      name: "result timestamp must be a safe positive integer",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 1,
        pending: 0,
        failed: 0,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: "123", transitionId: "invalid-result-timestamp", status: "FINALIZED", reason: null },
        ],
      },
    },
    {
      name: "pending result requires a reason code",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 0,
        pending: 1,
        failed: 0,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: 1, transitionId: "pending-without-reason", status: "PENDING", reason: null },
        ],
      },
    },
    {
      name: "failed result requires a reason code",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 0,
        pending: 0,
        failed: 1,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: 1, transitionId: "failed-without-reason", status: "FAILED", reason: null },
        ],
      },
    },
    {
      name: "finalized result must not carry a failure reason",
      limit: 1,
      summary: {
        examined: 1,
        finalized: 1,
        pending: 0,
        failed: 0,
        hasMore: false,
        nextCursor: null,
        results: [
          { createdAt: 1, transitionId: "finalized-with-reason", status: "FINALIZED", reason: "UNEXPECTED_REASON" },
        ],
      },
    },
    {
      name: "result rows must be ordered by createdAt",
      limit: 2,
      summary: {
        examined: 2,
        finalized: 2,
        pending: 0,
        failed: 0,
        hasMore: true,
        nextCursor: { createdAt: 123, transitionId: "earlier-transition" },
        results: [
          { createdAt: 124, transitionId: "later-transition", status: "FINALIZED", reason: null },
          { createdAt: 123, transitionId: "earlier-transition", status: "FINALIZED", reason: null },
        ],
      },
    },
    {
      name: "equal timestamps must be ordered by transitionId",
      limit: 2,
      summary: {
        examined: 2,
        finalized: 2,
        pending: 0,
        failed: 0,
        hasMore: true,
        nextCursor: { createdAt: 123, transitionId: "a-transition" },
        results: [
          { createdAt: 123, transitionId: "z-transition", status: "FINALIZED", reason: null },
          { createdAt: 123, transitionId: "a-transition", status: "FINALIZED", reason: null },
        ],
      },
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const env = baseEnv({
        TENANT_DIRECTORY: {
          idFromName: value => value,
          get: () => ({
            async reconcileMembershipRevocations() {
              return scenario.summary;
            },
          }),
        },
      });
      const response = await worker.fetch(request({
        action: "reconcile",
        tenantId,
        limit: scenario.limit,
      }), env);

      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), {
        accepted: true,
        tenantId,
        reconciliation: { status: "unknown" },
      });
    });
  }
});


test("Tenant Directory reconciliation accepts valid failure reason codes", async () => {
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async reconcileMembershipRevocations() {
          return {
            examined: 1,
            finalized: 0,
            pending: 0,
            failed: 1,
            hasMore: false,
            nextCursor: null,
            results: [{
              createdAt: 1,
              transitionId: "transition-valid-failure-reason",
              status: "FAILED",
              reason: "REVOCATION_RECONCILIATION_FAILED",
            }],
          };
        },
      }),
    },
  });

  const response = await worker.fetch(request({ action: "reconcile", tenantId }), env);
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.reconciliation.status, undefined);
  assert.equal(body.reconciliation.failed, 1);
  assert.equal(body.reconciliation.results[0].reason, "REVOCATION_RECONCILIATION_FAILED");
});

test("Tenant Directory reconciliation rejects control characters in failure reasons", async () => {
  const env = baseEnv({
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: () => ({
        async reconcileMembershipRevocations() {
          return {
            examined: 1,
            finalized: 0,
            pending: 0,
            failed: 1,
            hasMore: false,
            nextCursor: null,
            results: [{
              createdAt: 1,
              transitionId: "transition-invalid-failure-reason",
              status: "FAILED",
              reason: "INVALID\nREASON",
            }],
          };
        },
      }),
    },
  });

  const response = await worker.fetch(request({ action: "reconcile", tenantId }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    accepted: true,
    tenantId,
    reconciliation: { status: "unknown" },
  });
});
