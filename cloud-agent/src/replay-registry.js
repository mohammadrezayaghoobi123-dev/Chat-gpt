import { DurableObject } from "cloudflare:workers";
import { isAuthorized, readTextBounded } from "./core.js";

export const TRUSTED_REPLAY_IDENTITY = Object.freeze({
  issuer: "https://token.actions.githubusercontent.com",
  workflow_identity: "https://github.com/mohammadrezayaghoobi123-dev/master-brain-security-engine/.github/workflows/trusted-candidate-source-fetch.yml@refs/heads/main",
  repository_id: 1490047517
});

const MAX_BODY_BYTES = 4_096;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REQUIRED_KEYS = [
  "issuer",
  "workflow_identity",
  "repository_id",
  "run_id",
  "run_attempt",
  "record_sha256"
];

export function validateReplayPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const expectedKeys = [...REQUIRED_KEYS].sort((left, right) => left.localeCompare(right));
  const keys = Object.keys(value).sort((left, right) => left.localeCompare(right));
  if (keys.length !== expectedKeys.length ||
      keys.some((key, index) => key !== expectedKeys[index])) return null;
  if (value.issuer !== TRUSTED_REPLAY_IDENTITY.issuer ||
      value.workflow_identity !== TRUSTED_REPLAY_IDENTITY.workflow_identity ||
      value.repository_id !== TRUSTED_REPLAY_IDENTITY.repository_id ||
      !Number.isSafeInteger(value.run_id) || value.run_id <= 0 ||
      !Number.isSafeInteger(value.run_attempt) || value.run_attempt <= 0 ||
      typeof value.record_sha256 !== "string" || !DIGEST_PATTERN.test(value.record_sha256)) {
    return null;
  }
  return {
    issuer: value.issuer,
    workflow_identity: value.workflow_identity,
    repository_id: value.repository_id,
    run_id: value.run_id,
    run_attempt: value.run_attempt,
    record_sha256: value.record_sha256
  };
}

export async function replayRegistryObjectName(payload) {
  const identity = JSON.stringify([
    "replay-registry-v1",
    payload.issuer,
    payload.workflow_identity,
    payload.repository_id,
    payload.run_id,
    payload.run_attempt
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)));
  const prefix = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  const shard = prefix % 32;
  return "replay-registry-v1-shard-" + String(shard).padStart(2, "0");
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" }
  });
}

function initializeReplayRegistryStorage(storage) {
  const sql = storage.sql;
  storage.transactionSync(() => {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS replay_consumptions (
        issuer TEXT NOT NULL,
        workflow_identity TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        run_id INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL,
        record_sha256 TEXT NOT NULL,
        consumed_at TEXT NOT NULL,
        PRIMARY KEY (issuer, workflow_identity, repository_id, run_id, run_attempt)
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS replay_audit_summary (
        issuer TEXT NOT NULL,
        workflow_identity TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        run_id INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL,
        consumed_at TEXT NOT NULL,
        replay_count INTEGER NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
        replay_first_at TEXT,
        replay_last_at TEXT,
        conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
        conflict_first_at TEXT,
        conflict_last_at TEXT,
        last_outcome TEXT NOT NULL CHECK (last_outcome IN ('CONSUMED', 'REPLAY', 'IDENTITY_CONFLICT')),
        last_event_at TEXT NOT NULL,
        PRIMARY KEY (issuer, workflow_identity, repository_id, run_id, run_attempt)
      )
    `);

    const legacyExists = sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'replay_audit_events'"
    ).toArray().length > 0;
    if (!legacyExists) {
      const consumptionsWithoutSummary = sql.exec(`
        SELECT COUNT(*) AS count
        FROM replay_consumptions c
        LEFT JOIN replay_audit_summary s
          ON s.issuer = c.issuer
         AND s.workflow_identity = c.workflow_identity
         AND s.repository_id = c.repository_id
         AND s.run_id = c.run_id
         AND s.run_attempt = c.run_attempt
        WHERE s.issuer IS NULL OR s.consumed_at != c.consumed_at
      `).one().count;
      const summariesWithoutConsumption = sql.exec(`
        SELECT COUNT(*) AS count
        FROM replay_audit_summary s
        LEFT JOIN replay_consumptions c
          ON c.issuer = s.issuer
         AND c.workflow_identity = s.workflow_identity
         AND c.repository_id = s.repository_id
         AND c.run_id = s.run_id
         AND c.run_attempt = s.run_attempt
        WHERE c.issuer IS NULL OR c.consumed_at != s.consumed_at
      `).one().count;
      if (consumptionsWithoutSummary !== 0 || summariesWithoutConsumption !== 0) {
        throw new Error("Replay registry storage has consumption/summary inconsistencies.");
      }
      return;
    }

    const existingSummaryRows = sql.exec(
      "SELECT COUNT(*) AS count FROM replay_audit_summary"
    ).one().count;
    if (existingSummaryRows !== 0) {
      throw new Error("Replay audit migration found a partially populated summary table.");
    }

    const orphanEvents = sql.exec(`
      SELECT COUNT(*) AS count
      FROM replay_audit_events e
      LEFT JOIN replay_consumptions c
        ON c.issuer = e.issuer
       AND c.workflow_identity = e.workflow_identity
       AND c.repository_id = e.repository_id
       AND c.run_id = e.run_id
       AND c.run_attempt = e.run_attempt
      WHERE c.issuer IS NULL
    `).one().count;
    if (orphanEvents !== 0) {
      throw new Error("Replay audit migration found events without a consumption record.");
    }

    const invalidConsumedEventGroups = sql.exec(`
      SELECT COUNT(*) AS count
      FROM (
        SELECT issuer, workflow_identity, repository_id, run_id, run_attempt,
               SUM(CASE WHEN outcome = 'CONSUMED' THEN 1 ELSE 0 END) AS consumed_count
        FROM replay_audit_events
        GROUP BY issuer, workflow_identity, repository_id, run_id, run_attempt
        HAVING consumed_count != 1
      )
    `).one().count;
    if (invalidConsumedEventGroups !== 0) {
      throw new Error("Replay audit migration found an identity without exactly one CONSUMED event.");
    }

    const consumptionsWithoutAudit = sql.exec(`
      SELECT COUNT(*) AS count
      FROM replay_consumptions c
      WHERE NOT EXISTS (
        SELECT 1
        FROM replay_audit_events e
        WHERE e.issuer = c.issuer
          AND e.workflow_identity = c.workflow_identity
          AND e.repository_id = c.repository_id
          AND e.run_id = c.run_id
          AND e.run_attempt = c.run_attempt
          AND e.outcome = 'CONSUMED'
      )
    `).one().count;
    if (consumptionsWithoutAudit !== 0) {
      throw new Error("Replay audit migration found consumption records without a CONSUMED event.");
    }

    const digestMismatches = sql.exec(`
      SELECT COUNT(*) AS count
      FROM replay_audit_events e
      JOIN replay_consumptions c
        ON c.issuer = e.issuer
       AND c.workflow_identity = e.workflow_identity
       AND c.repository_id = e.repository_id
       AND c.run_id = e.run_id
       AND c.run_attempt = e.run_attempt
      WHERE (e.outcome IN ('CONSUMED', 'REPLAY') AND e.record_sha256 != c.record_sha256)
         OR (e.outcome = 'IDENTITY_CONFLICT' AND e.record_sha256 = c.record_sha256)
    `).one().count;
    if (digestMismatches !== 0) {
      throw new Error("Replay audit migration found an event digest mismatch.");
    }

    const legacyIdentityCount = sql.exec(`
      SELECT COUNT(*) AS count
      FROM (
        SELECT issuer, workflow_identity, repository_id, run_id, run_attempt
        FROM replay_audit_events
        GROUP BY issuer, workflow_identity, repository_id, run_id, run_attempt
      )
    `).one().count;

    sql.exec(`
      INSERT INTO replay_audit_summary (
        issuer, workflow_identity, repository_id, run_id, run_attempt, consumed_at,
        replay_count, replay_first_at, replay_last_at,
        conflict_count, conflict_first_at, conflict_last_at,
        last_outcome, last_event_at
      )
      SELECT
        c.issuer,
        c.workflow_identity,
        c.repository_id,
        c.run_id,
        c.run_attempt,
        c.consumed_at,
        SUM(CASE WHEN e.outcome = 'REPLAY' THEN 1 ELSE 0 END),
        (
          SELECT first_replay.occurred_at
          FROM replay_audit_events first_replay
          WHERE first_replay.issuer = c.issuer
            AND first_replay.workflow_identity = c.workflow_identity
            AND first_replay.repository_id = c.repository_id
            AND first_replay.run_id = c.run_id
            AND first_replay.run_attempt = c.run_attempt
            AND first_replay.outcome = 'REPLAY'
          ORDER BY first_replay.event_id ASC
          LIMIT 1
        ),
        (
          SELECT last_replay.occurred_at
          FROM replay_audit_events last_replay
          WHERE last_replay.issuer = c.issuer
            AND last_replay.workflow_identity = c.workflow_identity
            AND last_replay.repository_id = c.repository_id
            AND last_replay.run_id = c.run_id
            AND last_replay.run_attempt = c.run_attempt
            AND last_replay.outcome = 'REPLAY'
          ORDER BY last_replay.event_id DESC
          LIMIT 1
        ),
        SUM(CASE WHEN e.outcome = 'IDENTITY_CONFLICT' THEN 1 ELSE 0 END),
        (
          SELECT first_conflict.occurred_at
          FROM replay_audit_events first_conflict
          WHERE first_conflict.issuer = c.issuer
            AND first_conflict.workflow_identity = c.workflow_identity
            AND first_conflict.repository_id = c.repository_id
            AND first_conflict.run_id = c.run_id
            AND first_conflict.run_attempt = c.run_attempt
            AND first_conflict.outcome = 'IDENTITY_CONFLICT'
          ORDER BY first_conflict.event_id ASC
          LIMIT 1
        ),
        (
          SELECT last_conflict.occurred_at
          FROM replay_audit_events last_conflict
          WHERE last_conflict.issuer = c.issuer
            AND last_conflict.workflow_identity = c.workflow_identity
            AND last_conflict.repository_id = c.repository_id
            AND last_conflict.run_id = c.run_id
            AND last_conflict.run_attempt = c.run_attempt
            AND last_conflict.outcome = 'IDENTITY_CONFLICT'
          ORDER BY last_conflict.event_id DESC
          LIMIT 1
        ),
        (
          SELECT latest.outcome
          FROM replay_audit_events latest
          WHERE latest.issuer = c.issuer
            AND latest.workflow_identity = c.workflow_identity
            AND latest.repository_id = c.repository_id
            AND latest.run_id = c.run_id
            AND latest.run_attempt = c.run_attempt
          ORDER BY latest.event_id DESC
          LIMIT 1
        ),
        (
          SELECT latest.occurred_at
          FROM replay_audit_events latest
          WHERE latest.issuer = c.issuer
            AND latest.workflow_identity = c.workflow_identity
            AND latest.repository_id = c.repository_id
            AND latest.run_id = c.run_id
            AND latest.run_attempt = c.run_attempt
          ORDER BY latest.event_id DESC
          LIMIT 1
        )
      FROM replay_consumptions c
      JOIN replay_audit_events e
        ON e.issuer = c.issuer
       AND e.workflow_identity = c.workflow_identity
       AND e.repository_id = c.repository_id
       AND e.run_id = c.run_id
       AND e.run_attempt = c.run_attempt
      GROUP BY c.issuer, c.workflow_identity, c.repository_id, c.run_id, c.run_attempt, c.consumed_at
    `);

    const migratedSummaryRows = sql.exec(
      "SELECT COUNT(*) AS count FROM replay_audit_summary"
    ).one().count;
    if (migratedSummaryRows !== legacyIdentityCount) {
      throw new Error("Replay audit migration aggregate count did not reconcile.");
    }

    sql.exec("DROP TABLE replay_audit_events");
  });
}

export class ReplayRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    initializeReplayRegistryStorage(ctx.storage);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (!["/consume", "/receipt"].includes(url.pathname) || request.method !== "POST") {
      return json({ error: "Not found." }, 404);
    }

    let parsed;
    try {
      const bodyText = await readTextBounded(
        request.body,
        request.headers.get("content-length"),
        MAX_BODY_BYTES
      );
      parsed = validateReplayPayload(JSON.parse(bodyText));
    } catch {
      return json({ error: "Invalid replay-registry request." }, 400);
    }
    if (!parsed) return json({ error: "Invalid replay-registry identity or digest." }, 400);

    if (url.pathname === "/receipt") {
      try {
        const receipt = this.sql.exec(
          `SELECT record_sha256, consumed_at
           FROM replay_consumptions
           WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
          parsed.issuer,
          parsed.workflow_identity,
          parsed.repository_id,
          parsed.run_id,
          parsed.run_attempt
        ).toArray()[0];
        if (!receipt || receipt.record_sha256 !== parsed.record_sha256) {
          return json({ status: "NOT_FOUND" }, 404);
        }
        return json({ status: "CONSUMED", consumed_at: receipt.consumed_at }, 200);
      } catch {
        return json({ error: "Replay registry receipt lookup failed closed." }, 503);
      }
    }

    try {
      const result = this.ctx.storage.transactionSync(() => {
        const identityArgs = [
          parsed.issuer,
          parsed.workflow_identity,
          parsed.repository_id,
          parsed.run_id,
          parsed.run_attempt
        ];
        const existing = this.sql.exec(
          `SELECT record_sha256, consumed_at
           FROM replay_consumptions
           WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
          ...identityArgs
        ).toArray()[0];

        const occurredAt = new Date().toISOString();
        let outcome;
        let consumedAt = null;
        if (!existing) {
          outcome = "CONSUMED";
          consumedAt = occurredAt;
          this.sql.exec(
            `INSERT INTO replay_consumptions
             (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, consumed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ...identityArgs,
            parsed.record_sha256,
            occurredAt
          );
        } else if (existing.record_sha256 === parsed.record_sha256) {
          outcome = "REPLAY";
          consumedAt = existing.consumed_at;
        } else {
          outcome = "IDENTITY_CONFLICT";
          consumedAt = existing.consumed_at;
        }

        this.sql.exec(
          `INSERT INTO replay_audit_summary (
             issuer, workflow_identity, repository_id, run_id, run_attempt, consumed_at,
             replay_count, replay_first_at, replay_last_at,
             conflict_count, conflict_first_at, conflict_last_at,
             last_outcome, last_event_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (issuer, workflow_identity, repository_id, run_id, run_attempt)
           DO UPDATE SET
             replay_count = replay_audit_summary.replay_count + excluded.replay_count,
             replay_first_at = COALESCE(replay_audit_summary.replay_first_at, excluded.replay_first_at),
             replay_last_at = COALESCE(excluded.replay_last_at, replay_audit_summary.replay_last_at),
             conflict_count = replay_audit_summary.conflict_count + excluded.conflict_count,
             conflict_first_at = COALESCE(replay_audit_summary.conflict_first_at, excluded.conflict_first_at),
             conflict_last_at = COALESCE(excluded.conflict_last_at, replay_audit_summary.conflict_last_at),
             last_outcome = excluded.last_outcome,
             last_event_at = excluded.last_event_at`,
          ...identityArgs,
          consumedAt,
          outcome === "REPLAY" ? 1 : 0,
          outcome === "REPLAY" ? occurredAt : null,
          outcome === "REPLAY" ? occurredAt : null,
          outcome === "IDENTITY_CONFLICT" ? 1 : 0,
          outcome === "IDENTITY_CONFLICT" ? occurredAt : null,
          outcome === "IDENTITY_CONFLICT" ? occurredAt : null,
          outcome,
          occurredAt
        );
        return { outcome, consumed_at: consumedAt, occurred_at: occurredAt };
      });

      const status = result.outcome === "CONSUMED" ? 201 : 409;
      return json({
        status: result.outcome,
        consumed_at: result.consumed_at,
        event_at: result.occurred_at
      }, status);
    } catch {
      return json({ error: "Replay registry transaction failed closed." }, 503);
    }
  }
}

export async function handleReplayRegistryConsume(request, env, json) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { allow: "POST" });
  }

  const configuredSecret = env.REPLAY_REGISTRY_AUTH_TOKEN;
  if (typeof configuredSecret !== "string" ||
      configuredSecret.length < 32 || configuredSecret.length > 512) {
    return json({ error: "Replay registry authentication is unavailable." }, 503);
  }

  const authorization = request.headers.get("authorization") || "";
  if (!/^Bearer ([^ ]+)$/.test(authorization) ||
      !isAuthorized(authorization, configuredSecret)) {
    return json({ error: "Unauthorized." }, 401, { "www-authenticate": "Bearer" });
  }

  const mediaType = (request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return json({ error: "Content-Type must be application/json." }, 415);
  }

  let payload;
  try {
    const bodyText = await readTextBounded(
      request.body,
      request.headers.get("content-length"),
      MAX_BODY_BYTES
    );
    payload = validateReplayPayload(JSON.parse(bodyText));
  } catch {
    return json({ error: "Invalid replay registry request." }, 400);
  }
  if (!payload) return json({ error: "Invalid replay registry identity or digest." }, 400);

  if (!env.REPLAY_REGISTRY ||
      typeof env.REPLAY_REGISTRY.idFromName !== "function" ||
      typeof env.REPLAY_REGISTRY.get !== "function") {
    return json({ error: "Replay registry storage is unavailable." }, 503);
  }

  try {
    const objectName = await replayRegistryObjectName(payload);
    const stub = env.REPLAY_REGISTRY.get(env.REPLAY_REGISTRY.idFromName(objectName));
    const response = await stub.fetch(new Request("https://replay-registry.internal/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }));
    if (![201, 409].includes(response.status)) {
      return json({ error: "Replay registry transaction failed closed." }, 503);
    }
    const result = await response.json();
    if (!result || !["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"].includes(result.status)) {
      return json({ error: "Replay registry returned an invalid response." }, 503);
    }
    return json(result, response.status);
  } catch {
    return json({ error: "Replay registry is unavailable; consumption was not confirmed." }, 503);
  }
}



export async function handleReplayRegistryReceipt(request, env, json) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { allow: "POST" });
  }
  const configuredSecret = env.REPLAY_REGISTRY_AUTH_TOKEN;
  if (typeof configuredSecret !== "string" ||
      configuredSecret.length < 32 || configuredSecret.length > 512) {
    return json({ error: "Replay registry authentication is unavailable." }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  if (!/^Bearer ([^ ]+)$/.test(authorization) ||
      !isAuthorized(authorization, configuredSecret)) {
    return json({ error: "Unauthorized." }, 401, { "www-authenticate": "Bearer" });
  }
  const mediaType = (request.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return json({ error: "Content-Type must be application/json." }, 415);
  }
  let payload;
  try {
    const bodyText = await readTextBounded(
      request.body,
      request.headers.get("content-length"),
      MAX_BODY_BYTES
    );
    payload = validateReplayPayload(JSON.parse(bodyText));
  } catch {
    return json({ error: "Invalid replay registry receipt request." }, 400);
  }
  if (!payload) return json({ error: "Invalid replay registry identity or digest." }, 400);
  if (!env.REPLAY_REGISTRY ||
      typeof env.REPLAY_REGISTRY.idFromName !== "function" ||
      typeof env.REPLAY_REGISTRY.get !== "function") {
    return json({ error: "Replay registry storage is unavailable." }, 503);
  }
  try {
    const objectName = await replayRegistryObjectName(payload);
    const stub = env.REPLAY_REGISTRY.get(env.REPLAY_REGISTRY.idFromName(objectName));
    const response = await stub.fetch(new Request("https://replay-registry.internal/receipt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }));
    if (response.status === 404) return json({ status: "NOT_FOUND" }, 404);
    if (response.status !== 200) {
      return json({ error: "Replay registry receipt lookup failed closed." }, 503);
    }
    const result = await response.json();
    if (!result || result.status !== "CONSUMED" ||
        typeof result.consumed_at !== "string" || !result.consumed_at) {
      return json({ error: "Replay registry returned an invalid receipt." }, 503);
    }
    return json(result, 200);
  } catch {
    return json({ error: "Replay registry is unavailable; receipt was not confirmed." }, 503);
  }
}
