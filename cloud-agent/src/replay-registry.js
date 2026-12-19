import { DurableObject } from "cloudflare:workers";
import { readTextBounded } from "./core.js";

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
  const keys = Object.keys(value).sort();
  if (keys.length !== REQUIRED_KEYS.length ||
      keys.some((key, index) => key !== [...REQUIRED_KEYS].sort()[index])) return null;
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

export class ReplayRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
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
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS replay_audit_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        issuer TEXT NOT NULL,
        workflow_identity TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        run_id INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL,
        record_sha256 TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('CONSUMED', 'REPLAY', 'IDENTITY_CONFLICT')),
        occurred_at TEXT NOT NULL
      )
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/consume" || request.method !== "POST") {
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
          `INSERT INTO replay_audit_events
           (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, outcome, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ...identityArgs,
          parsed.record_sha256,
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
