import { DurableObject } from "cloudflare:workers";
import { verifyTenantDirectoryAdminAssertion } from "./tenant-directory-assertion.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const POLICY_EFFECTS = new Set(["allow", "deny"]);
const MEMBERSHIP_STATUSES = new Set(["active", "suspended"]);
const POLICY_STATUSES = new Set(["active", "disabled"]);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}
function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " is invalid.");
  return value;
}
function requiredString(value, field, max = 128) {
  if (typeof value !== "string" || value.length < 1 || value.length > max || value.trim() !== value ||
      /[\u0000-\u001f\u007f]/.test(value)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", field + " is invalid.");
  return value;
}
function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "now must be a positive safe integer.");
  return value;
}
function version(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedVersion must be a non-negative safe integer.");
  return value;
}
function nextVersion(currentVersion, subject) {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1 || currentVersion >= Number.MAX_SAFE_INTEGER) {
    throw fail("TENANT_DIRECTORY_VERSION_EXHAUSTED", subject + " version cannot be advanced safely.");
  }
  return currentVersion + 1;
}
function defaultDeny({
  principalId, tenantId, projectId, action, resourceDigest,
  membershipId = null, membershipVersion = null, policyScopeEpoch = 0,
}) {
  return {
    principalId, tenantId, projectId, action, resourceDigest,
    membershipId, membershipVersion, policyScopeEpoch, policyRuleVersion: null,
    effect: "deny",
    decisionId: "default-deny-" + crypto.randomUUID(), policyVersion: "default-deny-v1",
  };
}
function tenantDefaultDeny({ principalId, tenantId, action, resourceDigest, membershipId = null, membershipVersion = null, policyScopeEpoch = 0 }) {
  return {
    principalId, tenantId, action, resourceDigest, membershipId, membershipVersion,
    policyScopeEpoch, policyRuleVersion: null, effect: "deny",
    decisionId: "default-deny-" + crypto.randomUUID(), policyVersion: "default-deny-v1",
  };
}

function membershipRecord(row) {
  if (!row) return null;
  if (!Number.isSafeInteger(row.version) || row.version < 1) {
    throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted membership version is invalid.");
  }
  return {
    tenantId: row.tenant_id, principalId: row.principal_id, membershipId: row.membership_id,
    role: row.role, status: row.status, version: row.version,
  };
}

export class TenantDirectory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS tenant_directory_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const migrationRow = sql.exec(
      "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations"
    ).one();
    const schemaVersionBefore = Number(migrationRow.version ?? 0);
    if (!Number.isSafeInteger(schemaVersionBefore) || schemaVersionBefore < 0 || schemaVersionBefore > 3) {
      throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "Tenant Directory schema version is unsupported.");
    }

    const epochTableBefore = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_policy_scope_epochs'"
    ).toArray()[0];
    if (schemaVersionBefore >= 2 && !epochTableBefore) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 2 requires the tenant policy scope epoch table."
      );
    }

    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_memberships (" +
      "tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, membership_id TEXT NOT NULL, role TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('active','suspended','revoked')), version INTEGER NOT NULL CHECK(version > 0), " +
      "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER, " +
      "PRIMARY KEY(tenant_id, principal_id), UNIQUE(tenant_id, membership_id))"
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_project_policy_rules (" +
      "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
      "resource_digest TEXT NOT NULL, effect TEXT NOT NULL CHECK(effect IN ('allow','deny')), " +
      "policy_version TEXT NOT NULL, decision_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','disabled')), " +
      "version INTEGER NOT NULL CHECK(version > 0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY(tenant_id, project_id, principal_id, action, resource_digest))"
    );
    sql.exec("CREATE INDEX IF NOT EXISTS tenant_project_policy_rules_active ON tenant_project_policy_rules(tenant_id, project_id, principal_id, action, status)");

    if (schemaVersionBefore < 2) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_policy_scope_epochs (" +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
        "epoch INTEGER NOT NULL CHECK(epoch > 0), updated_at INTEGER NOT NULL, " +
        "PRIMARY KEY(tenant_id, project_id, principal_id, action))"
      );
    }

    sql.exec(
      "CREATE TABLE IF NOT EXISTS tenant_directory_audit_events (" +
      "sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, " +
      "project_id TEXT, actor_id TEXT NOT NULL, operation TEXT NOT NULL, target_digest TEXT NOT NULL, " +
      "before_version INTEGER, after_version INTEGER NOT NULL, details_json TEXT NOT NULL CHECK(json_valid(details_json)), " +
      "created_at INTEGER NOT NULL)"
    );
    sql.exec("CREATE INDEX IF NOT EXISTS tenant_directory_audit_by_tenant ON tenant_directory_audit_events(tenant_id, sequence DESC)");
    sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_audit_no_update BEFORE UPDATE ON tenant_directory_audit_events BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_AUDIT_APPEND_ONLY'); END");
    sql.exec("CREATE TRIGGER IF NOT EXISTS tenant_directory_audit_no_delete BEFORE DELETE ON tenant_directory_audit_events BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_AUDIT_APPEND_ONLY'); END");

    if (schemaVersionBefore < 2) {
      // The baseline epoch is inferred only during the one-time schema-v1 to
      // schema-v2 migration. Its rows and migration marker commit atomically.
      this.ctx.storage.transactionSync(() => {
        sql.exec(
          "INSERT OR IGNORE INTO tenant_directory_schema_migrations(version, applied_at) VALUES(1, ?)",
          Date.now()
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) " +
          "SELECT tenant_id, project_id, principal_id, action, 1, MAX(updated_at) " +
          "FROM tenant_project_policy_rules GROUP BY tenant_id, project_id, principal_id, action"
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_directory_schema_migrations(version, applied_at) VALUES(2, ?)",
          Date.now()
        );
      });
      return this.ensureSchema();
    }

    // Once v2 is committed, missing authorization history is corruption.
    // Never reconstruct an epoch row from the remaining policy rule version.
    const missingEpoch = sql.exec(
      "SELECT p.tenant_id, p.project_id, p.principal_id, p.action " +
      "FROM tenant_project_policy_rules p LEFT JOIN tenant_policy_scope_epochs e " +
      "ON e.tenant_id=p.tenant_id AND e.project_id=p.project_id AND e.principal_id=p.principal_id AND e.action=p.action " +
      "WHERE e.tenant_id IS NULL OR typeof(e.epoch) <> 'integer' OR e.epoch < 1 LIMIT 1"
    ).toArray()[0];
    if (missingEpoch) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "Schema version 2 is missing a valid epoch for persisted policy history."
      );
    }

    const tenantPolicyTables = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tenant_action_policy_rules','tenant_action_policy_epochs') ORDER BY name"
    ).toArray();
    if (schemaVersionBefore < 3) {
      if (tenantPolicyTables.length !== 0) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "A partial tenant-action policy schema exists before migration v3.");
      }
      this.ctx.storage.transactionSync(() => {
        sql.exec(
          "CREATE TABLE tenant_action_policy_rules (" +
          "tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, resource_digest TEXT NOT NULL, " +
          "effect TEXT NOT NULL CHECK(effect IN ('allow','deny')), policy_version TEXT NOT NULL, decision_id TEXT NOT NULL, " +
          "status TEXT NOT NULL CHECK(status IN ('active','disabled')), version INTEGER NOT NULL CHECK(version > 0), " +
          "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY(tenant_id, principal_id, action, resource_digest))"
        );
        sql.exec(
          "CREATE INDEX tenant_action_policy_rules_active ON tenant_action_policy_rules(tenant_id, principal_id, action, status)"
        );
        sql.exec(
          "CREATE TABLE tenant_action_policy_epochs (" +
          "tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
          "epoch INTEGER NOT NULL CHECK(epoch > 0), updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY(tenant_id, principal_id, action))"
        );
        sql.exec(
          "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(3, ?)",
          Date.now()
        );
      });
    } else if (tenantPolicyTables.length !== 2) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 3 requires both tenant-action policy tables.");
    }

    const missingTenantEpoch = sql.exec(
      "SELECT p.tenant_id, p.principal_id, p.action FROM tenant_action_policy_rules p " +
      "LEFT JOIN tenant_action_policy_epochs e ON e.tenant_id=p.tenant_id AND e.principal_id=p.principal_id AND e.action=p.action " +
      "WHERE e.tenant_id IS NULL OR typeof(e.epoch) <> 'integer' OR e.epoch < 1 LIMIT 1"
    ).toArray()[0];
    if (missingTenantEpoch) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "Schema version 3 is missing a valid epoch for tenant policy history.");
    }
  }

  ping() {
    const row = this.ctx.storage.sql.exec("SELECT MAX(version) AS version FROM tenant_directory_schema_migrations").one();
    return { ok: Number(row.version) === 3, schemaVersion: Number(row.version ?? 0) };
  }
  async #verifyAdmin(assertion, operation, tenantId, projectId, target, now) {
    try {
      return await verifyTenantDirectoryAdminAssertion(
        this.env?.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS,
        assertion,
        { subject: "tenant-directory-provisioner", operation, tenantId, projectId, target, nowMs: now }
      );
    } catch {
      throw fail("TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED", "A valid tenant-scoped provisioning assertion is required.");
    }
  }

  #appendAuditEvent(sql, verified, operation, tenantId, projectId, target, beforeVersion, afterVersion, now, details = target) {
    const eventId = "td-audit-" + crypto.randomUUID();
    sql.exec(
      "INSERT INTO tenant_directory_audit_events(event_id, tenant_id, project_id, actor_id, operation, target_digest, before_version, after_version, details_json, created_at) " +
      "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      eventId, tenantId, projectId, verified.subject, operation, verified.targetDigest,
      beforeVersion, afterVersion, JSON.stringify(details), now
    );
    return eventId;
  }

  #advancePolicyScopeEpoch(sql, scope, now, { allowInitial = false } = {}) {
    const current = sql.exec(
      "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
      scope.tenantId, scope.projectId, scope.principalId, scope.action
    ).toArray()[0];
    const hasPolicyHistory = sql.exec(
      "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
      scope.tenantId, scope.projectId, scope.principalId, scope.action
    ).toArray()[0];

    if (!current && hasPolicyHistory && !allowInitial) {
      throw fail(
        "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        "A persisted policy scope is missing its monotonic epoch."
      );
    }
    const currentEpoch = current ? Number(current.epoch) : 0;
    if (current && (!Number.isSafeInteger(currentEpoch) || currentEpoch < 1)) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted policy scope epoch is invalid.");
    }
    const nextEpoch = current ? currentEpoch + 1 : 1;
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 1) {
      throw fail("TENANT_DIRECTORY_EPOCH_EXHAUSTED", "The policy scope epoch cannot be advanced safely.");
    }
    if (current) {
      sql.exec(
        "UPDATE tenant_policy_scope_epochs SET epoch=?, updated_at=? WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        nextEpoch, now, scope.tenantId, scope.projectId, scope.principalId, scope.action
      );
    } else {
      sql.exec(
        "INSERT INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
        scope.tenantId, scope.projectId, scope.principalId, scope.action, nextEpoch, now
      );
    }
    return nextEpoch;
  }

  #advanceTenantActionEpoch(sql, scope, now, { allowInitial = false } = {}) {
    const current = sql.exec(
      "SELECT epoch FROM tenant_action_policy_epochs WHERE tenant_id=? AND principal_id=? AND action=?",
      scope.tenantId, scope.principalId, scope.action
    ).toArray()[0];
    const hasPolicyHistory = sql.exec(
      "SELECT 1 AS present FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND action=? LIMIT 1",
      scope.tenantId, scope.principalId, scope.action
    ).toArray()[0];
    if (!current && hasPolicyHistory && !allowInitial) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "A tenant-action policy scope is missing its monotonic epoch.");
    }
    const currentEpoch = current ? Number(current.epoch) : 0;
    if (current && (!Number.isSafeInteger(currentEpoch) || currentEpoch < 1)) {
      throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted tenant-action policy epoch is invalid.");
    }
    const nextEpoch = current ? nextVersion(currentEpoch, "Tenant action policy epoch") : 1;
    if (current) {
      sql.exec(
        "UPDATE tenant_action_policy_epochs SET epoch=?, updated_at=? WHERE tenant_id=? AND principal_id=? AND action=?",
        nextEpoch, now, scope.tenantId, scope.principalId, scope.action
      );
    } else {
      sql.exec(
        "INSERT INTO tenant_action_policy_epochs(tenant_id, principal_id, action, epoch, updated_at) VALUES(?, ?, ?, ?, ?)",
        scope.tenantId, scope.principalId, scope.action, nextEpoch, now
      );
    }
    return nextEpoch;
  }

  #disableTenantMembershipPolicies(sql, tenantId, principalId, now) {
    const affected = sql.exec(
      "SELECT DISTINCT action FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND status='active' ORDER BY action",
      tenantId, principalId
    ).toArray();
    const activeVersions = sql.exec(
      "SELECT version FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND status='active'",
      tenantId, principalId
    ).toArray();
    for (const row of activeVersions) nextVersion(row.version, "Tenant policy rule");
    sql.exec(
      "UPDATE tenant_action_policy_rules SET status='disabled', version=version+1, updated_at=? WHERE tenant_id=? AND principal_id=? AND status='active'",
      now, tenantId, principalId
    );
    return affected.map(row => ({
      action: row.action,
      epoch: this.#advanceTenantActionEpoch(sql, { tenantId, principalId, action: row.action }, now),
    }));
  }

  #disableMembershipPolicies(sql, tenantId, principalId, now) {
    const affected = sql.exec(
      "SELECT DISTINCT project_id, action FROM tenant_project_policy_rules " +
      "WHERE tenant_id=? AND principal_id=? AND status='active' ORDER BY project_id, action",
      tenantId, principalId
    ).toArray();
    const activeVersions = sql.exec(
      "SELECT version FROM tenant_project_policy_rules WHERE tenant_id=? AND principal_id=? AND status='active'",
      tenantId, principalId
    ).toArray();
    for (const row of activeVersions) nextVersion(row.version, "Policy rule");
    sql.exec(
      "UPDATE tenant_project_policy_rules SET status='disabled', version=version+1, updated_at=? " +
      "WHERE tenant_id=? AND principal_id=? AND status='active'",
      now, tenantId, principalId
    );
    return affected.map(row => {
      const scope = {
        tenantId,
        projectId: row.project_id,
        principalId,
        action: row.action,
      };
      return {
        projectId: scope.projectId,
        action: scope.action,
        epoch: this.#advancePolicyScopeEpoch(sql, scope, now),
      };
    });
  }

  getActiveMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const row = this.ctx.storage.sql.exec(
      "SELECT tenant_id, principal_id, membership_id, role, status, version FROM tenant_memberships " +
      "WHERE tenant_id = ? AND principal_id = ? AND status = 'active'",
      tenantId, principalId
    ).toArray()[0];
    return membershipRecord(row);
  }

  async upsertMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const membershipId = identifier(input?.membershipId, "membershipId");
    const role = requiredString(input?.role, "role", 80);
    const status = input?.status;
    if (!MEMBERSHIP_STATUSES.has(status)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Membership status must be active or suspended.");
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, membershipId, role, status, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "upsertMembership", tenantId, null, target, now);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT membership_id, version, created_at FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
        tenantId, principalId
      ).toArray()[0];
      if (!current && expectedVersion !== 0) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership does not exist at the expected version.");
      if (current && current.version !== expectedVersion) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership version changed.");
      if (current && current.membership_id !== membershipId) throw fail("TENANT_DIRECTORY_MEMBERSHIP_ID_IMMUTABLE", "Membership ID cannot be rebound.");
      const owner = sql.exec(
        "SELECT principal_id FROM tenant_memberships WHERE tenant_id=? AND membership_id=? AND principal_id<>?",
        tenantId, membershipId, principalId
      ).toArray()[0];
      if (owner) throw fail("TENANT_DIRECTORY_MEMBERSHIP_ID_CONFLICT", "Membership ID is already assigned.");
      const nextMembershipVersion = current ? nextVersion(current.version, "Membership") : 1;
      sql.exec(
        "INSERT INTO tenant_memberships(tenant_id, principal_id, membership_id, role, status, version, created_at, updated_at, revoked_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(tenant_id, principal_id) DO UPDATE SET " +
        "role=excluded.role, status=excluded.status, version=excluded.version, updated_at=excluded.updated_at, revoked_at=NULL",
        tenantId, principalId, membershipId, role, status, nextMembershipVersion, current?.created_at ?? now, now
      );
      const affectedPolicyScopes = status !== "active"
        ? this.#disableMembershipPolicies(sql, tenantId, principalId, now)
        : [];
      const affectedTenantPolicyScopes = status !== "active"
        ? this.#disableTenantMembershipPolicies(sql, tenantId, principalId, now)
        : [];
      const auditDetails = affectedPolicyScopes.length || affectedTenantPolicyScopes.length
        ? { ...target, affectedPolicyScopes, affectedTenantPolicyScopes }
        : target;
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "upsertMembership", tenantId, null, target,
        current?.version ?? null, nextMembershipVersion, now, auditDetails
      );
      const membership = membershipRecord(sql.exec(
        "SELECT tenant_id, principal_id, membership_id, role, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).one());
      return { ...membership, auditEventId, affectedPolicyScopes, affectedTenantPolicyScopes };
    });
  }

  async revokeMembership(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "revokeMembership", tenantId, null, target, now);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT membership_id, version, status FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
        tenantId, principalId
      ).toArray()[0];
      if (!current || current.version !== expectedVersion) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Membership is missing or its version changed.");
      if (current.status === "revoked") return { revoked: true, tenantId, principalId, version: current.version };
      const nextMembershipVersion = nextVersion(current.version, "Membership");
      sql.exec(
        "UPDATE tenant_memberships SET status='revoked', version=?, updated_at=?, revoked_at=? WHERE tenant_id=? AND principal_id=? AND version=?",
        nextMembershipVersion, now, now, tenantId, principalId, expectedVersion
      );
      const affectedPolicyScopes = this.#disableMembershipPolicies(sql, tenantId, principalId, now);
      const affectedTenantPolicyScopes = this.#disableTenantMembershipPolicies(sql, tenantId, principalId, now);
      const auditDetails = { ...target, affectedPolicyScopes, affectedTenantPolicyScopes };
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "revokeMembership", tenantId, null, target,
        current.version, nextMembershipVersion, now, auditDetails
      );
      return { revoked: true, tenantId, principalId, version: nextMembershipVersion, auditEventId, affectedPolicyScopes, affectedTenantPolicyScopes };
    });
  }

  async upsertProjectPolicy(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const projectId = identifier(input?.projectId, "projectId");
    const principalId = identifier(input?.principalId, "principalId");
    const action = requiredString(input?.action, "action", 128);
    const resourceDigest = input?.resourceDigest;
    if (resourceDigest !== "*" && !SHA256.test(resourceDigest ?? "")) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest or wildcard.");
    const effect = input?.effect;
    const status = input?.status;
    if (!POLICY_EFFECTS.has(effect) || !POLICY_STATUSES.has(status)) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Policy effect or status is invalid.");
    const policyVersion = requiredString(input?.policyVersion, "policyVersion", 128);
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { projectId, principalId, action, resourceDigest, effect, policyVersion, status, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "upsertProjectPolicy", tenantId, projectId, target, now);
    const decisionId = "policy-" + crypto.randomUUID();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT version, created_at FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND resource_digest=?",
        tenantId, projectId, principalId, action, resourceDigest
      ).toArray()[0];
      if (!current && expectedVersion !== 0) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Policy rule does not exist at the expected version.");
      if (current && current.version !== expectedVersion) throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Policy rule version changed.");
      const scopeHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      const nextRuleVersion = current ? nextVersion(current.version, "Policy rule") : 1;
      sql.exec(
        "INSERT INTO tenant_project_policy_rules(tenant_id, project_id, principal_id, action, resource_digest, effect, policy_version, decision_id, status, version, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, project_id, principal_id, action, resource_digest) DO UPDATE SET " +
        "effect=excluded.effect, policy_version=excluded.policy_version, decision_id=excluded.decision_id, status=excluded.status, " +
        "version=excluded.version, updated_at=excluded.updated_at",
        tenantId, projectId, principalId, action, resourceDigest, effect, policyVersion, decisionId, status,
        nextRuleVersion, current?.created_at ?? now, now
      );
      const policyScopeEpoch = this.#advancePolicyScopeEpoch(
        sql, { tenantId, projectId, principalId, action }, now,
        { allowInitial: !scopeHistory }
      );
      const auditDetails = { ...target, policyScopeEpoch };
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "upsertProjectPolicy", tenantId, projectId, target,
        current?.version ?? null, nextRuleVersion, now, auditDetails
      );
      return {
        tenantId, projectId, principalId, action, resourceDigest, effect,
        policyVersion, decisionId, status, version: nextRuleVersion,
        policyScopeEpoch, auditEventId,
      };
    });
  }

  async upsertTenantPolicy(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const action = requiredString(input?.action, "action", 128);
    if (action === "*" || action.includes("*")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Tenant policy actions must be exact; wildcard actions are prohibited.");
    }
    const resourceDigest = input?.resourceDigest;
    if (resourceDigest !== "*" && !SHA256.test(resourceDigest ?? "")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest or explicit resource wildcard.");
    }
    const effect = input?.effect;
    const status = input?.status;
    if (!POLICY_EFFECTS.has(effect) || !POLICY_STATUSES.has(status)) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Tenant policy effect or status is invalid.");
    }
    const policyVersion = requiredString(input?.policyVersion, "policyVersion", 128);
    const expectedVersion = version(input?.expectedVersion);
    const now = timestamp(input?.now);
    const target = { principalId, action, resourceDigest, effect, policyVersion, status, expectedVersion };
    const verified = await this.#verifyAdmin(input?.assertion, "upsertTenantPolicy", tenantId, null, target, now);
    const decisionId = "tenant-policy-" + crypto.randomUUID();

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT version, created_at FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND action=? AND resource_digest=?",
        tenantId, principalId, action, resourceDigest
      ).toArray()[0];
      if (!current && expectedVersion !== 0) {
        throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Tenant policy rule does not exist at the expected version.");
      }
      if (current && current.version !== expectedVersion) {
        throw fail("TENANT_DIRECTORY_VERSION_CONFLICT", "Tenant policy rule version changed.");
      }
      const scopeHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, principalId, action
      ).toArray()[0];
      const nextRuleVersion = current ? nextVersion(current.version, "Tenant policy rule") : 1;
      sql.exec(
        "INSERT INTO tenant_action_policy_rules(tenant_id, principal_id, action, resource_digest, effect, policy_version, decision_id, status, version, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, principal_id, action, resource_digest) DO UPDATE SET " +
        "effect=excluded.effect, policy_version=excluded.policy_version, decision_id=excluded.decision_id, status=excluded.status, " +
        "version=excluded.version, updated_at=excluded.updated_at",
        tenantId, principalId, action, resourceDigest, effect, policyVersion, decisionId, status,
        nextRuleVersion, current?.created_at ?? now, now
      );
      const policyScopeEpoch = this.#advanceTenantActionEpoch(
        sql, { tenantId, principalId, action }, now, { allowInitial: !scopeHistory }
      );
      const auditDetails = { ...target, policyScopeEpoch };
      const auditEventId = this.#appendAuditEvent(
        sql, verified, "upsertTenantPolicy", tenantId, null, target,
        current?.version ?? null, nextRuleVersion, now, auditDetails
      );
      return {
        tenantId, principalId, action, resourceDigest, effect, policyVersion,
        decisionId, status, version: nextRuleVersion, policyScopeEpoch, auditEventId,
      };
    });
  }

  authorizeTenantAction(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const action = requiredString(input?.action, "action", 128);
    if (action === "*" || action.includes("*")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "Tenant policy actions must be exact; wildcard actions are prohibited.");
    }
    const resourceDigest = input?.resourceDigest;
    if (!SHA256.test(resourceDigest ?? "")) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest.");
    }
    const expectedMembershipVersion = input?.expectedMembershipVersion;
    if (!Number.isSafeInteger(expectedMembershipVersion) || expectedMembershipVersion < 1) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedMembershipVersion must be a positive safe integer.");
    }

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).toArray()[0];
      const epochRow = sql.exec(
        "SELECT epoch FROM tenant_action_policy_epochs WHERE tenant_id=? AND principal_id=? AND action=?",
        tenantId, principalId, action
      ).toArray()[0];
      const hasPolicyHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, principalId, action
      ).toArray()[0];
      if (!epochRow && hasPolicyHistory) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "A tenant-action policy scope with persisted rules is missing its epoch.");
      }
      const numericEpoch = epochRow ? Number(epochRow.epoch) : 0;
      if (!Number.isSafeInteger(numericEpoch) || (epochRow ? numericEpoch < 1 : numericEpoch !== 0)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The tenant-action policy epoch is invalid.");
      }
      const membershipVersion = membership ? Number(membership.version) : null;
      if (membership && (!Number.isSafeInteger(membershipVersion) || membershipVersion < 1)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted membership version is invalid.");
      }
      const snapshot = {
        membershipId: membership?.membership_id ?? null,
        membershipVersion,
        policyScopeEpoch: numericEpoch,
      };
      if (!membership || membership.status !== "active") {
        return tenantDefaultDeny({ principalId, tenantId, action, resourceDigest, ...snapshot });
      }
      if (membershipVersion !== expectedMembershipVersion) {
        throw fail("TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE", "Tenant membership changed after its context was resolved.");
      }

      const rule = sql.exec(
        "SELECT effect, policy_version, decision_id, version FROM tenant_action_policy_rules " +
        "WHERE tenant_id=? AND principal_id=? AND action=? AND status='active' " +
        "AND resource_digest IN (?, '*') ORDER BY CASE WHEN resource_digest=? THEN 0 ELSE 1 END LIMIT 1",
        tenantId, principalId, action, resourceDigest, resourceDigest
      ).toArray()[0];
      if (!rule) {
        return tenantDefaultDeny({ principalId, tenantId, action, resourceDigest, ...snapshot });
      }
      const policyRuleVersion = Number(rule.version);
      if (!Number.isSafeInteger(policyRuleVersion) || policyRuleVersion < 1) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted tenant policy-rule version is invalid.");
      }
      return {
        principalId, tenantId, action, resourceDigest, ...snapshot,
        effect: rule.effect, decisionId: rule.decision_id,
        policyVersion: rule.policy_version, policyRuleVersion,
      };
    });
  }

  authorizeProjectAction(input) {
    const tenantId = identifier(input?.tenantId, "tenantId");
    const principalId = identifier(input?.principalId, "principalId");
    const projectId = identifier(input?.projectId, "projectId");
    const action = requiredString(input?.action, "action", 128);
    const resourceDigest = input?.resourceDigest;
    if (!SHA256.test(resourceDigest ?? "")) throw fail("INVALID_TENANT_DIRECTORY_INPUT", "resourceDigest must be a SHA-256 digest.");
    const expectedMembershipVersion = input?.expectedMembershipVersion;
    if (!Number.isSafeInteger(expectedMembershipVersion) || expectedMembershipVersion < 1) {
      throw fail("INVALID_TENANT_DIRECTORY_INPUT", "expectedMembershipVersion must be a positive safe integer.");
    }

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const membership = sql.exec(
        "SELECT membership_id, status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, principalId
      ).toArray()[0];
      const epochRow = sql.exec(
        "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      const hasPolicyHistory = sql.exec(
        "SELECT 1 AS present FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? LIMIT 1",
        tenantId, projectId, principalId, action
      ).toArray()[0];
      if (!epochRow && hasPolicyHistory) {
        throw fail(
          "TENANT_DIRECTORY_SCHEMA_CORRUPT",
          "A policy scope with persisted rules is missing its monotonic epoch."
        );
      }
      const numericEpoch = epochRow ? Number(epochRow.epoch) : 0;
      if (!Number.isSafeInteger(numericEpoch) || (epochRow ? numericEpoch < 1 : numericEpoch !== 0)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The tenant policy scope epoch is invalid.");
      }
      const membershipVersion = membership ? Number(membership.version) : null;
      if (membership && (!Number.isSafeInteger(membershipVersion) || membershipVersion < 1)) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted membership version is invalid.");
      }
      const snapshot = {
        membershipId: membership?.membership_id ?? null,
        membershipVersion,
        policyScopeEpoch: numericEpoch,
      };

      if (!membership || membership.status !== "active") {
        return defaultDeny({
          principalId, tenantId, projectId, action, resourceDigest, ...snapshot,
        });
      }
      if (Number(membership.version) !== expectedMembershipVersion) {
        throw fail(
          "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE",
          "Tenant membership changed after its context was resolved."
        );
      }

      const rule = sql.exec(
        "SELECT effect, policy_version, decision_id, version FROM tenant_project_policy_rules " +
        "WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND status='active' " +
        "AND resource_digest IN (?, '*') ORDER BY CASE WHEN resource_digest=? THEN 0 ELSE 1 END LIMIT 1",
        tenantId, projectId, principalId, action, resourceDigest, resourceDigest
      ).toArray()[0];
      if (!rule) {
        return defaultDeny({
          principalId, tenantId, projectId, action, resourceDigest, ...snapshot,
        });
      }
      const policyRuleVersion = Number(rule.version);
      if (!Number.isSafeInteger(policyRuleVersion) || policyRuleVersion < 1) {
        throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "The persisted policy-rule version is invalid.");
      }
      return {
        principalId, tenantId, projectId, action, resourceDigest,
        ...snapshot,
        effect: rule.effect,
        decisionId: rule.decision_id,
        policyVersion: rule.policy_version,
        policyRuleVersion,
      };
    });
  }

}
