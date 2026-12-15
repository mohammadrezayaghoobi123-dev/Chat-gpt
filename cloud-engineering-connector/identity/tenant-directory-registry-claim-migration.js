const OUTBOX = "tenant_directory_registry_operation_outbox";
const EVENTS = "tenant_directory_registry_operation_claim_events";
const EVIDENCE = "tenant_directory_registry_claim_migration_evidence";

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function objectSql(sql, type, name) {
  return sql.exec(
    "SELECT sql FROM sqlite_master WHERE type=? AND name=?",
    type, name,
  ).toArray()[0]?.sql ?? null;
}

function objectExists(sql, type, name) {
  return sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type=? AND name=?",
    type, name,
  ).toArray().length === 1;
}

function tableColumns(sql, table) {
  if (!objectExists(sql, "table", table)) return new Set();
  return new Set(sql.exec("PRAGMA table_info(" + table + ")").toArray().map(row => row.name));
}

function requireObjects(sql, type, names) {
  return names.every(name => objectExists(sql, type, name));
}

export function classifyTenantDirectoryRegistryClaimSchema(sql) {
  const outbox = tableColumns(sql, OUTBOX);
  const eventExists = objectExists(sql, "table", EVENTS);
  const events = tableColumns(sql, EVENTS);
  const outboxGuard = objectSql(sql, "trigger", OUTBOX + "_update_guard") ?? "";
  const eventGuards = [
    EVENTS + "_no_update", EVENTS + "_no_delete",
    EVENTS + "_no_replace", EVENTS + "_insert_guard",
  ];
  const hasEventGuards = requireObjects(sql, "trigger", eventGuards);
  const requestIndexSql = objectSql(sql, "index", "tenant_directory_registry_outbox_claim_request_unique") ?? "";
  const jtiIndexSql = objectSql(sql, "index", "tenant_directory_registry_outbox_claim_jti_unique") ?? "";
  const eventRequestIndexSql = objectSql(sql, "index", "tenant_directory_registry_claim_events_by_request") ?? "";
  const requestIndex = requestIndexSql.length > 0;
  const jtiIndex = jtiIndexSql.length > 0;
  const normalizedRequestIndex = requestIndexSql.toLowerCase().replace(/\s+/g, " ");
  const normalizedJtiIndex = jtiIndexSql.toLowerCase().replace(/\s+/g, " ");
  const normalizedEventRequestIndex = eventRequestIndexSql.toLowerCase().replace(/\s+/g, " ");

  const v14_618 = outbox.has("claim_request_id") && outbox.has("claim_principal") &&
    !outbox.has("claim_request_digest") && !outbox.has("claim_assertion_jti") &&
    eventExists && events.has("claim_request_id") && events.has("claim_principal") &&
    events.has("request_digest") && !events.has("project_id") && !events.has("task_id") &&
    !events.has("claim_assertion_jti") &&
    hasEventGuards && !requestIndex && !jtiIndex &&
    normalizedEventRequestIndex.includes("on tenant_directory_registry_operation_claim_events(outbox_id, claim_request_id)") &&
    outboxGuard.includes("claim_principal='orchestrator-ledger'") &&
    outboxGuard.includes("OLD.delivery_state='LEASED' AND NEW.delivery_state='LEASED'");

  const v14_631 = outbox.has("claim_request_id") && outbox.has("claim_request_digest") &&
    outbox.has("claim_assertion_jti") && !outbox.has("claim_principal") &&
    !eventExists && requestIndex && jtiIndex &&
    normalizedRequestIndex.includes("on tenant_directory_registry_operation_outbox(tenant_id, claim_request_id)") &&
    normalizedJtiIndex.includes("on tenant_directory_registry_operation_outbox(claim_assertion_jti)") &&
    outboxGuard.includes("OLD.next_attempt_at<>NEW.next_attempt_at") &&
    outboxGuard.includes("NEW.claim_request_digest IS NOT NULL") &&
    outboxGuard.includes("NEW.claim_assertion_jti IS NOT NULL") &&
    !outboxGuard.includes("claim_principal");

  if (Number(v14_618) + Number(v14_631) !== 1) {
    throw fail(
      "TENANT_DIRECTORY_SCHEMA_UNSUPPORTED",
      "TenantDirectory Registry claim schema-v14 shape is unknown, partial, or contradictory.",
    );
  }
  return v14_618 ? "V14_618" : "V14_631";
}

function addColumn(sql, table, column, definition) {
  if (!tableColumns(sql, table).has(column)) {
    sql.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
  }
}

function createAppendOnlyGuards(sql, table, errorCode) {
  sql.exec(
    "CREATE TRIGGER IF NOT EXISTS " + table + "_no_update BEFORE UPDATE ON " + table +
    " BEGIN SELECT RAISE(ABORT, '" + errorCode + "'); END",
  );
  sql.exec(
    "CREATE TRIGGER IF NOT EXISTS " + table + "_no_delete BEFORE DELETE ON " + table +
    " BEGIN SELECT RAISE(ABORT, '" + errorCode + "'); END",
  );
  sql.exec(
    "CREATE TRIGGER IF NOT EXISTS " + table + "_no_replace BEFORE INSERT ON " + table +
    " WHEN EXISTS(SELECT 1 FROM " + table + " WHERE outbox_id=NEW.outbox_id AND claim_generation=NEW.claim_generation)" +
    " BEGIN SELECT RAISE(ABORT, '" + errorCode + "'); END",
  );
}

function createV15ClaimEventTable(sql) {
  if (!objectExists(sql, "table", EVENTS)) {
    sql.exec(
      "CREATE TABLE " + EVENTS + " (" +
      "claim_event_id TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, operation_id TEXT NOT NULL, " +
      "attempt_number INTEGER NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
      "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
      "claim_request_id TEXT NOT NULL, claim_request_digest TEXT, claim_principal TEXT, claim_assertion_jti TEXT, " +
      "claim_generation INTEGER NOT NULL CHECK(claim_generation>0), lease_until INTEGER NOT NULL CHECK(lease_until>0), " +
      "event_type TEXT NOT NULL CHECK(event_type IN ('registry.outbox.claimed','registry.outbox.reclaimed')), " +
      "created_at INTEGER NOT NULL CHECK(created_at>0), " +
      "provenance_status TEXT NOT NULL CHECK(provenance_status IN ('VERIFIED','LEGACY_UNVERIFIED')), " +
      "provenance_version TEXT NOT NULL, UNIQUE(outbox_id, claim_generation), UNIQUE(outbox_id, claim_request_id), " +
      "FOREIGN KEY(outbox_id) REFERENCES " + OUTBOX + "(outbox_id))",
    );
  } else {
    addColumn(sql, EVENTS, "project_id", "TEXT");
    addColumn(sql, EVENTS, "task_id", "TEXT");
    sql.exec(
      "UPDATE " + EVENTS + " SET project_id=(SELECT project_id FROM tenant_directory_registry_operations r WHERE r.operation_id=" + EVENTS + ".operation_id), " +
      "task_id=(SELECT task_id FROM tenant_directory_registry_operations r WHERE r.operation_id=" + EVENTS + ".operation_id) " +
      "WHERE project_id IS NULL OR task_id IS NULL",
    );
    addColumn(sql, EVENTS, "claim_request_digest", "TEXT");
    addColumn(sql, EVENTS, "claim_assertion_jti", "TEXT");
    addColumn(sql, EVENTS, "provenance_status", "TEXT NOT NULL DEFAULT 'LEGACY_UNVERIFIED'");
    addColumn(sql, EVENTS, "provenance_version", "TEXT NOT NULL DEFAULT 'v14-618'");
    sql.exec(
      "UPDATE " + EVENTS + " SET provenance_status='LEGACY_UNVERIFIED', provenance_version='v14-618' " +
      "WHERE provenance_status IS NULL OR provenance_status=''",
    );
  }
}

function createV15GuardsAndIndexes(sql) {
  for (const name of [
    EVENTS + "_no_update", EVENTS + "_no_delete",
    EVENTS + "_no_replace", EVENTS + "_insert_guard",
  ]) sql.exec("DROP TRIGGER IF EXISTS " + name);

  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_registry_outbox_claim_request_unique " +
    "ON " + OUTBOX + "(tenant_id, claim_request_id) WHERE claim_request_id IS NOT NULL",
  );
  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_registry_outbox_claim_jti_unique " +
    "ON " + OUTBOX + "(claim_assertion_jti) WHERE claim_assertion_jti IS NOT NULL",
  );
  sql.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS tenant_directory_registry_claim_events_by_jti " +
    "ON " + EVENTS + "(claim_assertion_jti) WHERE claim_assertion_jti IS NOT NULL",
  );

  createAppendOnlyGuards(sql, EVENTS, "TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY");
  sql.exec(
    "CREATE TRIGGER " + EVENTS + "_insert_guard BEFORE INSERT ON " + EVENTS + " " +
    "WHEN NEW.provenance_status<>'VERIFIED' OR NEW.provenance_version<>'v15' OR " +
    "NEW.claim_assertion_jti IS NULL OR NEW.claim_request_digest IS NULL OR " +
    "NEW.claim_principal<>'orchestrator-ledger' OR " +
    "NOT EXISTS(SELECT 1 FROM " + OUTBOX + " o " +
    "INNER JOIN tenant_directory_registry_operations r ON r.operation_id=o.operation_id " +
    "INNER JOIN tenant_directory_registry_operation_attempts a ON a.operation_id=o.operation_id AND a.attempt_number=o.attempt_number " +
    "WHERE o.outbox_id=NEW.outbox_id AND o.operation_id=NEW.operation_id AND o.attempt_number=NEW.attempt_number " +
    "AND o.tenant_id=NEW.tenant_id AND o.environment=NEW.environment " +
    "AND NEW.project_id IS NOT NULL AND NEW.task_id IS NOT NULL " +
    "AND r.tenant_id=NEW.tenant_id AND r.environment=NEW.environment " +
    "AND r.project_id=NEW.project_id AND r.task_id=NEW.task_id " +
    "AND r.request_digest=NEW.request_digest AND a.request_digest=NEW.request_digest " +
    "AND o.delivery_state='LEASED' AND o.claim_request_id=NEW.claim_request_id " +
    "AND o.claim_request_digest=NEW.claim_request_digest AND o.claim_principal=NEW.claim_principal " +
    "AND o.claim_assertion_jti=NEW.claim_assertion_jti AND o.claim_generation=NEW.claim_generation " +
    "AND o.lease_until=NEW.lease_until) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_SCOPE_MISMATCH'); END",
  );

  sql.exec("DROP TRIGGER IF EXISTS " + OUTBOX + "_update_guard");
  sql.exec(
    "CREATE TRIGGER " + OUTBOX + "_update_guard BEFORE UPDATE ON " + OUTBOX + " " +
    "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR " +
    "OLD.attempt_number<>NEW.attempt_number OR OLD.tenant_id<>NEW.tenant_id OR " +
    "OLD.environment<>NEW.environment OR OLD.created_at<>NEW.created_at OR " +
    "OLD.next_attempt_at<>NEW.next_attempt_at OR NEW.claim_generation<OLD.claim_generation OR " +
    "NEW.attempt_count<OLD.attempt_count OR " +
    "NEW.updated_at<OLD.updated_at OR NOT (" +
    "(OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND " +
    "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND " +
    "OLD.lease_until IS NULL AND OLD.claim_request_id IS NULL AND OLD.claim_request_digest IS NULL AND " +
    "OLD.claim_assertion_jti IS NULL AND OLD.claim_principal IS NULL AND " +
    "NEW.claim_request_id IS NOT NULL AND length(NEW.claim_request_id) BETWEEN 1 AND 128 AND " +
    "NEW.claim_request_digest IS NOT NULL AND length(NEW.claim_request_digest)=64 AND " +
    "NEW.claim_request_digest NOT GLOB '*[^0-9a-f]*' AND NEW.claim_assertion_jti IS NOT NULL AND " +
    "length(NEW.claim_assertion_jti) BETWEEN 1 AND 160 AND NEW.claim_principal='orchestrator-ledger' AND " +
    "NEW.lease_until>NEW.updated_at AND NEW.next_attempt_at<=NEW.updated_at) OR " +
    "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND " +
    "NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count AND " +
    "NEW.claim_request_id=OLD.claim_request_id AND NEW.claim_request_digest=OLD.claim_request_digest AND " +
    "NEW.claim_assertion_jti=OLD.claim_assertion_jti AND NEW.claim_principal=OLD.claim_principal AND " +
    "NEW.lease_until IS NULL AND NEW.updated_at>=OLD.updated_at)" +
    ") BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
  );
}

function validateV15(sql, requireMarker) {
  const outbox = tableColumns(sql, OUTBOX);
  const events = tableColumns(sql, EVENTS);
  const evidence = objectExists(sql, "table", EVIDENCE);
  const requiredOutbox = [
    "claim_request_id", "claim_request_digest", "claim_assertion_jti", "claim_principal",
  ];
  const requiredEvents = [
    "claim_request_id", "request_digest", "project_id", "task_id", "claim_request_digest", "claim_assertion_jti",
    "claim_principal", "provenance_status", "provenance_version",
  ];
  const requiredIndexes = [
    "tenant_directory_registry_outbox_claim_request_unique",
    "tenant_directory_registry_outbox_claim_jti_unique",
    "tenant_directory_registry_claim_events_by_jti",
  ];
  const requiredTriggers = [
    EVENTS + "_no_update", EVENTS + "_no_delete", EVENTS + "_no_replace", EVENTS + "_insert_guard",
    EVIDENCE + "_no_update", EVIDENCE + "_no_delete", EVIDENCE + "_no_replace",
    OUTBOX + "_update_guard",
  ];
  const guard = objectSql(sql, "trigger", OUTBOX + "_update_guard") ?? "";
  const eventGuard = objectSql(sql, "trigger", EVENTS + "_insert_guard") ?? "";
  const invalidVerifiedEvents = Number(sql.exec(
    "SELECT COUNT(*) AS count FROM " + EVENTS + " WHERE provenance_status='VERIFIED' AND " +
    "(claim_request_digest IS NULL OR claim_assertion_jti IS NULL OR claim_principal<>'orchestrator-ledger' OR " +
    "length(claim_request_digest)<>64 OR claim_request_digest GLOB '*[^0-9a-f]*')",
  ).one().count);
  const invalidScopeEvents = Number(sql.exec(
    "SELECT COUNT(*) AS count FROM " + EVENTS + " e LEFT JOIN tenant_directory_registry_operations r " +
    "ON r.operation_id=e.operation_id WHERE e.project_id IS NULL OR e.task_id IS NULL OR " +
    "r.project_id IS NOT e.project_id OR r.task_id IS NOT e.task_id",
  ).one().count);
  const ambiguousLeases = Number(sql.exec(
    "SELECT COUNT(*) AS count FROM " + OUTBOX + " WHERE delivery_state='LEASED' AND " +
    "(claim_request_id IS NULL OR claim_request_digest IS NULL OR claim_assertion_jti IS NULL OR claim_principal IS NULL)",
  ).one().count);
  const marker = Number(sql.exec(
    "SELECT COUNT(*) AS count FROM tenant_directory_schema_migrations WHERE version=15",
  ).one().count);
  const valid = requiredOutbox.every(name => outbox.has(name)) &&
    requiredEvents.every(name => events.has(name)) && evidence &&
    requireObjects(sql, "index", requiredIndexes) &&
    requireObjects(sql, "trigger", requiredTriggers) &&
    guard.includes("claim_request_digest") && guard.includes("claim_assertion_jti") &&
    guard.includes("OLD.next_attempt_at<>NEW.next_attempt_at") &&
    !guard.includes("OLD.delivery_state='LEASED' AND NEW.delivery_state='LEASED'") &&
    eventGuard.includes("provenance_status<>'VERIFIED'") &&
    invalidVerifiedEvents === 0 && invalidScopeEvents === 0 && ambiguousLeases === 0 &&
    (!requireMarker || marker === 1);
  if (!valid) {
    throw fail("TENANT_DIRECTORY_SCHEMA_CORRUPT", "TenantDirectory Registry claim schema v15 failed structural or provenance validation.");
  }
}

export function migrateTenantDirectoryRegistryClaimSchemaV15(ctx, nowMs = Date.now()) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
    throw fail("TENANT_DIRECTORY_SCHEMA_MIGRATION_INVALID_TIME", "Schema migration time must be a positive safe integer.");
  }
  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    const version = Number(sql.exec(
      "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
    ).one().version ?? 0);
    if (version === 15) {
      validateV15(sql, true);
      return;
    }
    if (version !== 14) {
      throw fail("TENANT_DIRECTORY_SCHEMA_UNSUPPORTED", "TenantDirectory claim migration requires the exact v14 source boundary.");
    }

    const sourceShape = classifyTenantDirectoryRegistryClaimSchema(sql);
    addColumn(sql, OUTBOX, "claim_request_digest",
      "TEXT CHECK(claim_request_digest IS NULL OR (length(claim_request_digest)=64 AND claim_request_digest NOT GLOB '*[^0-9a-f]*'))");
    addColumn(sql, OUTBOX, "claim_assertion_jti",
      "TEXT CHECK(claim_assertion_jti IS NULL OR length(claim_assertion_jti) BETWEEN 1 AND 160)");
    addColumn(sql, OUTBOX, "claim_principal",
      "TEXT CHECK(claim_principal IS NULL OR claim_principal='orchestrator-ledger')");

    createV15ClaimEventTable(sql);

    sql.exec(
      "CREATE TABLE " + EVIDENCE + " (" +
      "outbox_id TEXT NOT NULL, claim_generation INTEGER NOT NULL CHECK(claim_generation>=0), " +
      "source_shape TEXT NOT NULL CHECK(source_shape IN ('V14_618','V14_631')), " +
      "source_delivery_state TEXT NOT NULL, source_claim_request_id TEXT, source_claim_request_digest TEXT, " +
      "source_claim_assertion_jti TEXT, source_claim_principal TEXT, source_attempt_count INTEGER NOT NULL, " +
      "source_lease_until INTEGER, source_updated_at INTEGER NOT NULL, source_operation_event_id TEXT, " +
      "captured_at INTEGER NOT NULL CHECK(captured_at>0), PRIMARY KEY(outbox_id, claim_generation), " +
      "FOREIGN KEY(outbox_id) REFERENCES " + OUTBOX + "(outbox_id))",
    );
    createAppendOnlyGuards(sql, EVIDENCE, "TENANT_DIRECTORY_REGISTRY_CLAIM_MIGRATION_EVIDENCE_APPEND_ONLY");
    sql.exec(
      "INSERT INTO " + EVIDENCE + "(" +
      "outbox_id, claim_generation, source_shape, source_delivery_state, source_claim_request_id, " +
      "source_claim_request_digest, source_claim_assertion_jti, source_claim_principal, source_attempt_count, " +
      "source_lease_until, source_updated_at, source_operation_event_id, captured_at) " +
      "SELECT o.outbox_id, o.claim_generation, ?, o.delivery_state, o.claim_request_id, " +
      "o.claim_request_digest, o.claim_assertion_jti, o.claim_principal, o.attempt_count, o.lease_until, " +
      "o.updated_at, e.event_id, ? FROM " + OUTBOX + " o " +
      "LEFT JOIN tenant_directory_registry_operation_events e ON e.outbox_id=o.outbox_id " +
      "WHERE o.claim_generation>0 OR o.claim_request_id IS NOT NULL OR o.delivery_state='LEASED'",
      sourceShape, nowMs,
    );

    sql.exec("DROP TRIGGER IF EXISTS " + OUTBOX + "_update_guard");
    sql.exec(
      "UPDATE " + OUTBOX + " SET delivery_state='OPERATOR_HOLD', lease_until=NULL, " +
      "last_error_code='CLAIM_PROVENANCE_UNVERIFIED', updated_at=MAX(updated_at, created_at, ?) " +
      "WHERE delivery_state='LEASED'",
      nowMs,
    );

    createV15GuardsAndIndexes(sql);
    validateV15(sql, false);
    sql.exec(
      "INSERT INTO tenant_directory_schema_migrations(version, applied_at) VALUES(15, ?)",
      nowMs,
    );
    validateV15(sql, true);
  });
}

export function isTenantDirectoryRegistryClaimSchemaV15Ready(sql) {
  try {
    validateV15(sql, true);
    return true;
  } catch {
    return false;
  }
}
