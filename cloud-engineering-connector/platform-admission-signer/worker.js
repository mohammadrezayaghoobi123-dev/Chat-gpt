import { compareCanonicalStrings } from "../orchestrator-protocol.js";
import {
  createTaskAdmissionGrant,
  decodeTaskAdmissionGrantClaims,
  taskAdmissionGrantDigest,
  verifyPlatformAdmissionProofs,
} from "../orchestrator-admission.js";

const MAX_JSON_BYTES = 16_384;
const MAX_GRANT_LIFETIME_SECONDS = 300;
const MAX_KEY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const REPLAY_RETENTION_MS = 10 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EXPECTED_KEYS = new Set([
  "principalId", "action", "resourceDigest", "tenantId", "projectId", "taskId",
  "taskDigest", "idempotencyKeyDigest", "inputHash", "membershipId",
  "membershipVersion", "policyScopeEpoch", "policyRuleVersion",
  "policyRuleResourceDigest", "policyDecisionId", "admissionId", "expiresAt",
]);

function jsonError(status, code, message) {
  return Response.json({ error: { code, message } }, { status });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(raw, code) {
  if (typeof raw !== "string" || raw.length < 2 || raw.length > 16_384) {
    throw Object.assign(new Error("Signer configuration is unavailable."), { code });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Signer configuration is malformed."), { code });
  }
  if (!isRecord(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw Object.assign(new Error("Signer configuration is malformed."), { code });
  }
  return parsed;
}

function validateStatusEntry(entry, nowMs) {
  if (!isRecord(entry) || typeof entry.status !== "string") return false;
  if (entry.status === "active") return Object.keys(entry).length === 1;
  if (entry.status === "verify_only") {
    return Object.keys(entry).length === 2 &&
      Number.isSafeInteger(entry.verifyOnlyUntil) &&
      entry.verifyOnlyUntil > 0 &&
      entry.verifyOnlyUntil <= nowMs + MAX_KEY_GRACE_MS;
  }
  if (entry.status === "revoked") {
    return Object.keys(entry).length === 2 &&
      Number.isSafeInteger(entry.revokedAt) &&
      entry.revokedAt > 0;
  }
  return false;
}

function validateProofKeyStatus(publicKeysRaw, statusRaw, nowMs) {
  const keys = parseRecord(publicKeysRaw, "SIGNER_NOT_CONFIGURED");
  const statuses = parseRecord(statusRaw, "SIGNER_NOT_CONFIGURED");
  const keyIds = Object.keys(keys).sort(compareCanonicalStrings);
  const statusIds = Object.keys(statuses).sort(compareCanonicalStrings);
  if (keyIds.length === 0 || keyIds.length > 4 ||
      keyIds.length !== statusIds.length ||
      keyIds.some((keyId, index) => keyId !== statusIds[index])) {
    throw Object.assign(new Error("Trusted proof key status is incomplete."), { code: "SIGNER_NOT_CONFIGURED" });
  }
  let activeCount = 0;
  for (const keyId of keyIds) {
    if (!KEY_ID.test(keyId) || !validateStatusEntry(statuses[keyId], nowMs)) {
      throw Object.assign(new Error("Trusted proof key status is invalid."), { code: "SIGNER_NOT_CONFIGURED" });
    }
    if (statuses[keyId].status === "active") activeCount += 1;
  }
  if (activeCount !== 1) {
    throw Object.assign(new Error("Trusted proof keyset must have exactly one active key."), { code: "SIGNER_NOT_CONFIGURED" });
  }
  return statuses;
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value).sort(compareCanonicalStrings);
  const expectedKeys = [...expected].sort(compareCanonicalStrings);
  return keys.length === expectedKeys.length &&
    keys.every((key, index) => key === expectedKeys[index]);
}

function validateRegistryProofKeyStatus(entry) {
  if (!isRecord(entry) || !KEY_ID.test(entry.keyId ?? "") ||
      typeof entry.status !== "string") return false;
  if (entry.status === "active") return hasExactKeys(entry, ["keyId", "status"]);
  if (entry.status === "verify_only") {
    return hasExactKeys(entry, ["keyId", "status", "verifyOnlyUntil"]) &&
      Number.isSafeInteger(entry.verifyOnlyUntil) && entry.verifyOnlyUntil > 0;
  }
  if (entry.status === "revoked") {
    return hasExactKeys(entry, ["keyId", "status", "revokedAt"]) &&
      Number.isSafeInteger(entry.revokedAt) && entry.revokedAt > 0;
  }
  return false;
}

function validateRegistryProofKeyStatuses(value) {
  return isRecord(value) &&
    hasExactKeys(value, ["scheduler", "directory"]) &&
    validateRegistryProofKeyStatus(value.scheduler) &&
    validateRegistryProofKeyStatus(value.directory);
}

function registryProofKeysUsableAt(proofKeyStatuses, nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
      !validateRegistryProofKeyStatuses(proofKeyStatuses)) return false;
  return ["scheduler", "directory"].every(scope => {
    const entry = proofKeyStatuses[scope];
    return entry.status === "active" ||
      (entry.status === "verify_only" &&
       entry.verifyOnlyUntil > nowMs &&
       entry.verifyOnlyUntil <= nowMs + MAX_KEY_GRACE_MS);
  });
}

function abortIssuanceTransaction(registryCode) {
  return Object.assign(new Error("Admission proof state changed before durable commit."), {
    registryCode,
  });
}

function parseKeysetVersions(env) {
  const raw = {
    signer: env?.PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION,
    scheduler: env?.PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION,
    directory: env?.PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION,
  };
  if (Object.values(raw).some(value => typeof value !== "string" || !/^[1-9][0-9]{0,14}$/.test(value))) {
    throw Object.assign(new Error("Platform Admission keyset versions are invalid."), { code: "SIGNER_NOT_CONFIGURED" });
  }
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, Number(value)]));
}

function validateSignerKeyConfig(env, nowMs) {
  const privateKeys = parseRecord(env?.PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS, "SIGNER_NOT_CONFIGURED");
  const statuses = parseRecord(env?.PLATFORM_ADMISSION_SIGNER_KEY_STATUS, "SIGNER_NOT_CONFIGURED");
  const activeKid = env?.PLATFORM_ADMISSION_SIGNER_ACTIVE_KID;
  const keyIds = Object.keys(statuses);
  if (!KEY_ID.test(activeKid ?? "") ||
      statuses[activeKid]?.status !== "active" ||
      keyIds.filter(keyId => statuses[keyId]?.status === "active").length !== 1 ||
      Object.keys(privateKeys).length !== 1 ||
      Object.keys(privateKeys)[0] !== activeKid ||
      keyIds.length > 4 ||
      keyIds.some(keyId => !KEY_ID.test(keyId) || !validateStatusEntry(statuses[keyId], nowMs))) {
    throw Object.assign(new Error("Platform Admission signing key policy is invalid."), { code: "SIGNER_NOT_CONFIGURED" });
  }
  const activeJwk = privateKeys[activeKid];
  if (!isRecord(activeJwk) || activeJwk.kty !== "OKP" ||
      activeJwk.crv !== "Ed25519" || typeof activeJwk.x !== "string") {
    throw Object.assign(new Error("Platform Admission signing public key projection is invalid."), { code: "SIGNER_NOT_CONFIGURED" });
  }
  return {
    privateKeySet: JSON.stringify(privateKeys),
    activeKid,
    publicKey: { kty: activeJwk.kty, crv: activeJwk.crv, x: activeJwk.x },
    statuses,
    keysetVersions: parseKeysetVersions(env),
  };
}

function isProofKeyUsable(status, nowMs) {
  return status?.status === "active" ||
    (status?.status === "verify_only" && status.verifyOnlyUntil > nowMs);
}

function proofKeyId(token, prefix) {
  if (typeof token !== "string" || token.length > 3072) throw new TypeError("Invalid proof.");
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== prefix || !KEY_ID.test(parts[1])) {
    throw new TypeError("Invalid proof.");
  }
  return parts[1];
}

function decodeVerifiedProofJti(token) {
  const payload = token.split(".")[2];
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  bytes.fill(0);
  if (!isRecord(claims) || typeof claims.jti !== "string" || !IDENTIFIER.test(claims.jti)) {
    throw new TypeError("Invalid verified proof.");
  }
  return claims.jti;
}

async function digestText(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort(compareCanonicalStrings).map(key => [key, canonicalize(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

async function readJsonLimited(request) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number(contentLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_JSON_BYTES) {
      throw Object.assign(new Error("Request too large."), { status: 413 });
    }
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
    throw Object.assign(new Error("Request too large."), { status: 413 });
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON."), { status: 400 });
  }
  if (!isRecord(body)) throw Object.assign(new Error("A JSON object is required."), { status: 400 });
  return body;
}

function validateRequestBody(body) {
  const allowed = new Set(["expected", "schedulerAssertion", "directoryReceipt"]);
  if (Object.keys(body).some(key => !allowed.has(key)) ||
      !isRecord(body.expected) ||
      typeof body.schedulerAssertion !== "string" ||
      typeof body.directoryReceipt !== "string" ||
      Object.keys(body.expected).some(key => !EXPECTED_KEYS.has(key)) ||
      Object.keys(body.expected).length !== EXPECTED_KEYS.size) {
    throw Object.assign(new Error("Invalid admission request."), { status: 400 });
  }
  for (const key of ["tenantId", "projectId", "taskId", "principalId", "action",
    "membershipId", "policyDecisionId", "admissionId"]) {
    if (typeof body.expected[key] !== "string" || !IDENTIFIER.test(body.expected[key])) {
      throw Object.assign(new Error("Invalid admission scope."), { status: 400 });
    }
  }
  for (const key of ["resourceDigest", "taskDigest", "idempotencyKeyDigest", "inputHash"]) {
    if (typeof body.expected[key] !== "string" || !SHA256.test(body.expected[key])) {
      throw Object.assign(new Error("Invalid admission digest."), { status: 400 });
    }
  }
  if (body.expected.action !== "task.create") {
    throw Object.assign(new Error("Unsupported admission operation."), { status: 400 });
  }
  if (body.expected.policyRuleResourceDigest !== "*" &&
      body.expected.policyRuleResourceDigest !== body.expected.resourceDigest) {
    throw Object.assign(new Error("Invalid policy resource scope."), { status: 400 });
  }
  for (const key of ["membershipVersion", "policyRuleVersion", "expiresAt"]) {
    if (!Number.isSafeInteger(body.expected[key]) || body.expected[key] < 1) {
      throw Object.assign(new Error("Invalid admission version or expiry."), { status: 400 });
    }
  }
  if (!Number.isSafeInteger(body.expected.policyScopeEpoch) || body.expected.policyScopeEpoch < 0) {
    throw Object.assign(new Error("Invalid policy epoch."), { status: 400 });
  }
}

export class AdmissionIssuanceRegistry {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "Only POST is supported.");
    let input;
    try {
      input = await request.json();
    } catch {
      return jsonError(400, "INVALID_JSON", "A valid JSON object is required.");
    }
    if (!isRecord(input)) return jsonError(400, "REGISTRY_INPUT_INVALID", "The registry input is invalid.");
    const registryPath = new URL(request.url).pathname;

    if (registryPath === "/v1/observe-keysets" && input.action === "observe-keysets") {
      const expectedKeys = ["directory", "scheduler", "signer"];
      if (Object.keys(input).length !== 3 ||
          !isRecord(input.versions) ||
          Object.keys(input.versions).sort(compareCanonicalStrings).join(",") !== expectedKeys.join(",") ||
          expectedKeys.some(key => !Number.isSafeInteger(input.versions[key]) || input.versions[key] < 1) ||
          !isRecord(input.fingerprints) ||
          Object.keys(input.fingerprints).sort(compareCanonicalStrings).join(",") !== expectedKeys.join(",") ||
          expectedKeys.some(key => typeof input.fingerprints[key] !== "string" || !SHA256.test(input.fingerprints[key]))) {
        return jsonError(400, "KEYSET_VERSION_INVALID", "The keyset version record is invalid.");
      }
      try {
        const observed = await this.ctx.storage.transaction(async transaction => {
          for (const key of expectedKeys) {
            const previousVersion = await transaction.get("keyset-version:" + key);
            const previousFingerprint = await transaction.get("keyset-fingerprint:" + key);
            if (previousVersion !== undefined &&
                (input.versions[key] < previousVersion ||
                 (input.versions[key] === previousVersion && input.fingerprints[key] !== previousFingerprint))) {
              return { status: 409, code: input.versions[key] < previousVersion
                ? "KEYSET_ROLLBACK_REJECTED" : "KEYSET_VERSION_REUSE_REJECTED" };
            }
          }
          for (const key of expectedKeys) {
            await transaction.put("keyset-version:" + key, input.versions[key]);
            await transaction.put("keyset-fingerprint:" + key, input.fingerprints[key]);
          }
          return { status: 200 };
        });
        if (observed.status === 409) {
          return jsonError(409, observed.code, "A trusted keyset rollback or same-version key substitution was rejected.");
        }
        return Response.json({ observed: true, versions: input.versions }, { status: 200 });
      } catch {
        return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The keyset version registry is unavailable.");
      }
    }

    if (registryPath !== "/v1/consume" || input.action !== undefined) {
      return jsonError(404, "NOT_FOUND", "The registry route does not exist.");
    }

    const allowedKeys = new Set([
      "idempotencyScope", "requestDigest", "grantJti", "schedulerJti",
      "directoryJti", "admissionId", "expiresAt", "token",
      "keysetVersions", "keysetFingerprints", "proofKeyStatuses",
    ]);
    if (Object.keys(input).some(key => !allowedKeys.has(key)) ||
        typeof input.idempotencyScope !== "string" || !SHA256.test(input.idempotencyScope) ||
        typeof input.requestDigest !== "string" || !SHA256.test(input.requestDigest) ||
        typeof input.grantJti !== "string" || !IDENTIFIER.test(input.grantJti) ||
        typeof input.schedulerJti !== "string" || !IDENTIFIER.test(input.schedulerJti) ||
        typeof input.directoryJti !== "string" || !IDENTIFIER.test(input.directoryJti) ||
        typeof input.admissionId !== "string" || !IDENTIFIER.test(input.admissionId) ||
        typeof input.token !== "string" || input.token.length > 4096 ||
        !Number.isSafeInteger(input.expiresAt) || input.expiresAt < 1 ||
        input.expiresAt > Math.floor(Date.now() / 1000) + MAX_GRANT_LIFETIME_SECONDS ||
        !isRecord(input.keysetVersions) ||
        Object.keys(input.keysetVersions).sort(compareCanonicalStrings).join(",") !== "directory,scheduler,signer" ||
        Object.values(input.keysetVersions).some(version => !Number.isSafeInteger(version) || version < 1) ||
        !isRecord(input.keysetFingerprints) ||
        Object.keys(input.keysetFingerprints).sort(compareCanonicalStrings).join(",") !== "directory,scheduler,signer" ||
        Object.values(input.keysetFingerprints).some(fingerprint => typeof fingerprint !== "string" || !SHA256.test(fingerprint)) ||
        !validateRegistryProofKeyStatuses(input.proofKeyStatuses)) {
      return jsonError(400, "REGISTRY_INPUT_INVALID", "The issuance registry input is invalid.");
    }

    try {
      const result = await this.ctx.storage.transaction(async transaction => {
        for (const key of ["directory", "scheduler", "signer"]) {
          const currentVersion = await transaction.get("keyset-version:" + key);
          const currentFingerprint = await transaction.get("keyset-fingerprint:" + key);
          if (currentVersion !== input.keysetVersions[key] ||
              currentFingerprint !== input.keysetFingerprints[key]) {
            return { status: 409, code: "KEYSET_STATE_CHANGED" };
          }
        }
        // The key status projection comes only from the Signer's parsed
        // configuration and is checked alongside the exact observed keyset.
        if (!registryProofKeysUsableAt(input.proofKeyStatuses, Date.now())) {
          return { status: 409, code: "PROOF_KEY_UNUSABLE_AT_COMMIT" };
        }
        const idempotencyKey = "idempotency:" + input.idempotencyScope;
        const existingJti = await transaction.get(idempotencyKey);
        if (existingJti) {
          const existing = await transaction.get("record:" + existingJti);
          if (!existing) return { status: 503, code: "REGISTRY_INDEX_INCONSISTENT" };
          if (existing.requestDigest !== input.requestDigest ||
              existing.admissionId !== input.admissionId) {
            return { status: 409, code: "IDEMPOTENCY_CONFLICT" };
          }
          const replayNowMs = Date.now();
          if (existing.expiresAt <= Math.floor(replayNowMs / 1000)) {
            return { status: 409, code: "IDEMPOTENCY_GRANT_EXPIRED" };
          }
          if (!registryProofKeysUsableAt(input.proofKeyStatuses, replayNowMs)) {
            return { status: 409, code: "PROOF_KEY_UNUSABLE_AT_COMMIT" };
          }
          return { status: 200, replayed: true, record: existing };
        }

        if (input.expiresAt <= Math.floor(Date.now() / 1000)) {
          return { status: 400, code: "ADMISSION_EXPIRY_INVALID" };
        }

        const uniqueKeys = [
          "grant-jti:" + input.grantJti,
          "scheduler-jti:" + input.schedulerJti,
          "directory-jti:" + input.directoryJti,
          "admission:" + input.admissionId,
        ];
        for (const key of uniqueKeys) {
          if (await transaction.get(key)) return { status: 409, code: "PROOF_REPLAY_OR_ADMISSION_COLLISION" };
        }

        // Re-sample after all asynchronous reads and immediately before the
        // irreversible write set begins.
        const preWriteNowMs = Date.now();
        if (!registryProofKeysUsableAt(input.proofKeyStatuses, preWriteNowMs)) {
          return { status: 409, code: "PROOF_KEY_UNUSABLE_AT_COMMIT" };
        }
        if (input.expiresAt <= Math.floor(preWriteNowMs / 1000)) {
          return { status: 409, code: "ADMISSION_EXPIRY_INVALID" };
        }

        const retentionExpiresAtMs = input.expiresAt * 1000 + REPLAY_RETENTION_MS;
        const record = {
          admissionId: input.admissionId,
          directoryJti: input.directoryJti,
          expiresAt: input.expiresAt,
          grantJti: input.grantJti,
          idempotencyScope: input.idempotencyScope,
          keysetFingerprints: input.keysetFingerprints,
          keysetVersions: input.keysetVersions,
          proofKeyStatuses: input.proofKeyStatuses,
          requestDigest: input.requestDigest,
          retentionExpiresAtMs,
          schedulerJti: input.schedulerJti,
          token: input.token,
        };
        await transaction.put("record:" + input.grantJti, record);
        await transaction.put(idempotencyKey, input.grantJti);
        for (const key of uniqueKeys) await transaction.put(key, input.grantJti);
        const expiryKey = "expiry:" + String(retentionExpiresAtMs).padStart(16, "0") + ":" + input.grantJti;
        await transaction.put(expiryKey, input.grantJti);

        // A proof may expire while storage operations are awaiting. This final
        // synchronous sample is the issuance linearization guard. Throwing
        // aborts the Storage Transaction and rolls back every index and record.
        const committedAtMs = Date.now();
        if (!registryProofKeysUsableAt(input.proofKeyStatuses, committedAtMs)) {
          throw abortIssuanceTransaction("PROOF_KEY_UNUSABLE_AT_COMMIT");
        }
        if (input.expiresAt <= Math.floor(committedAtMs / 1000)) {
          throw abortIssuanceTransaction("ADMISSION_EXPIRY_INVALID_AT_COMMIT");
        }
        return { status: 201, replayed: false, record };
      });
      if (result.status === 400 || result.status === 409 || result.status === 503) {
        return jsonError(result.status, result.code, "The admission identity, expiry, or proof could not be consumed.");
      }
      const currentAlarm = await this.ctx.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > result.record.retentionExpiresAtMs) {
        await this.ctx.storage.setAlarm(result.record.retentionExpiresAtMs);
      }
      return Response.json({
        grant: result.record.token,
        replayed: result.replayed,
      }, { status: result.status });
    } catch (error) {
      if (error?.registryCode === "PROOF_KEY_UNUSABLE_AT_COMMIT") {
        return jsonError(409, "PROOF_KEY_UNUSABLE_AT_COMMIT", "A proof key's verification grace expired before durable issuance commit.");
      }
      if (error?.registryCode === "ADMISSION_EXPIRY_INVALID_AT_COMMIT") {
        return jsonError(409, "ADMISSION_EXPIRY_INVALID_AT_COMMIT", "The admission grant expired before durable issuance commit.");
      }
      return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry is unavailable.");
    }
  }

  async alarm() {
    const now = Date.now();
    const expiries = await this.ctx.storage.list({ prefix: "expiry:", limit: 100 });
    for (const [expiryKey, grantJti] of expiries) {
      const expiryMs = Number(expiryKey.split(":")[1]);
      if (!Number.isSafeInteger(expiryMs) || expiryMs > now) break;
      await this.ctx.storage.transaction(async transaction => {
        const record = await transaction.get("record:" + grantJti);
        if (!record) throw new Error("Issuance registry index is inconsistent.");
        if (record.retentionExpiresAtMs > now) return;
        await transaction.delete("record:" + record.grantJti);
        await transaction.delete("idempotency:" + record.idempotencyScope);
        await transaction.delete("grant-jti:" + record.grantJti);
        await transaction.delete("scheduler-jti:" + record.schedulerJti);
        await transaction.delete("directory-jti:" + record.directoryJti);
        await transaction.delete("admission:" + record.admissionId);
        await transaction.delete(expiryKey);
      });
    }
    const next = await this.ctx.storage.list({ prefix: "expiry:", limit: 1 });
    if (next.size > 0) {
      const nextKey = next.keys().next().value;
      const nextExpiryMs = Number(nextKey.split(":")[1]);
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, nextExpiryMs));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/internal/v1/issue") return jsonError(404, "NOT_FOUND", "The requested route does not exist.");
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "Only POST is supported.");
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
    }

    let body;
    try {
      body = await readJsonLimited(request);
      validateRequestBody(body);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 400;
      return jsonError(status, status === 413 ? "REQUEST_TOO_LARGE" : "INVALID_ADMISSION_REQUEST",
        status === 413 ? "The admission request is too large." : "The admission request is invalid.");
    }

    if (!env?.ISSUANCE_REGISTRY ||
        typeof env.ISSUANCE_REGISTRY.idFromName !== "function" ||
        typeof env.ISSUANCE_REGISTRY.get !== "function") {
      return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry is not configured.");
    }

    let signerConfig;
    let schedulerStatuses;
    let directoryStatuses;
    let keysetFingerprints;
    try {
      const configNowMs = Date.now();
      signerConfig = validateSignerKeyConfig(env, configNowMs);
      const schedulerKeys = parseRecord(env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS, "SIGNER_NOT_CONFIGURED");
      const directoryKeys = parseRecord(env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS, "SIGNER_NOT_CONFIGURED");
      schedulerStatuses = validateProofKeyStatus(
        env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
        env.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS,
        configNowMs,
      );
      directoryStatuses = validateProofKeyStatus(
        env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS,
        env.PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS,
        configNowMs,
      );
      keysetFingerprints = {
        signer: await digestText(canonicalJson({
          activeKid: signerConfig.activeKid,
          publicKey: signerConfig.publicKey,
          statuses: signerConfig.statuses,
        })),
        scheduler: await digestText(canonicalJson({ keys: schedulerKeys, statuses: schedulerStatuses })),
        directory: await digestText(canonicalJson({ keys: directoryKeys, statuses: directoryStatuses })),
      };
    } catch {
      return jsonError(503, "SIGNER_NOT_CONFIGURED", "The Platform Admission Signer is not configured.");
    }

    let registry;
    try {
      registry = env.ISSUANCE_REGISTRY.get(
        env.ISSUANCE_REGISTRY.idFromName("platform-task-admission-global-v1"),
      );
      const observedVersions = await registry.fetch(new Request("https://issuance-registry.internal/v1/observe-keysets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "observe-keysets",
          versions: signerConfig.keysetVersions,
          fingerprints: keysetFingerprints,
        }),
      }));
      if (!observedVersions.ok) {
        const observedResult = await observedVersions.json().catch(() => null);
        const status = observedVersions.status === 409 ? 409 : 503;
        return jsonError(status, observedResult?.error?.code ?? "ISSUANCE_REGISTRY_UNAVAILABLE",
          "The trusted keyset state could not be accepted.");
      }
    } catch {
      return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The trusted keyset registry is unavailable.");
    }

    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    if (body.expected.expiresAt <= nowSeconds ||
        body.expected.expiresAt > nowSeconds + MAX_GRANT_LIFETIME_SECONDS) {
      return jsonError(400, "ADMISSION_EXPIRY_INVALID", "The requested admission expiry is outside the allowed window.");
    }

    try {
      const schedulerKid = proofKeyId(body.schedulerAssertion, "psa1");
      const directoryKid = proofKeyId(body.directoryReceipt, "pdr1");
      if (!isProofKeyUsable(schedulerStatuses[schedulerKid], nowMs) ||
          !isProofKeyUsable(directoryStatuses[directoryKid], nowMs)) {
        return jsonError(401, "ADMISSION_PROOF_REJECTED", "The authorization proofs are invalid or revoked.");
      }

      const expected = {
        ...body.expected,
        issuedAt: nowSeconds,
        expiresAt: Math.min(body.expected.expiresAt, nowSeconds + MAX_GRANT_LIFETIME_SECONDS),
        jti: "platform-admission-" + crypto.randomUUID(),
        signerKeysetVersion: signerConfig.keysetVersions.signer,
      };
      const proofs = {
        schedulerAssertion: body.schedulerAssertion,
        directoryReceipt: body.directoryReceipt,
        trustedSchedulerPublicKeys: env.PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS,
        trustedDirectoryPublicKeys: env.PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS,
      };
      const verified = await verifyPlatformAdmissionProofs(proofs, expected);
      const grant = await createTaskAdmissionGrant(
        signerConfig.privateKeySet,
        signerConfig.activeKid,
        expected,
        proofs,
      );
      const idempotencyScope = await digestText(JSON.stringify([
        expected.tenantId, expected.projectId, expected.taskId, expected.idempotencyKeyDigest,
      ]));
      let registryResponse;
      try {
        registryResponse = await registry.fetch(new Request("https://issuance-registry.internal/v1/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            idempotencyScope,
            requestDigest: verified.requestDigest,
            grantJti: expected.jti,
            schedulerJti: decodeVerifiedProofJti(body.schedulerAssertion),
            directoryJti: decodeVerifiedProofJti(body.directoryReceipt),
            admissionId: expected.admissionId,
            expiresAt: expected.expiresAt,
            keysetVersions: signerConfig.keysetVersions,
            keysetFingerprints,
            proofKeyStatuses: {
              scheduler: { keyId: schedulerKid, ...schedulerStatuses[schedulerKid] },
              directory: { keyId: directoryKid, ...directoryStatuses[directoryKid] },
            },
            token: grant,
          }),
        }));
      } catch {
        return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry could not be reached.");
      }

      let registryResult;
      try {
        registryResult = await registryResponse.json();
      } catch {
        return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry returned an invalid response.");
      }
      if (!registryResponse.ok) {
        const fallbackCode = registryResponse.status >= 500
          ? "ISSUANCE_REGISTRY_UNAVAILABLE" : "ISSUANCE_REJECTED";
        return jsonError(registryResponse.status, registryResult?.error?.code ?? fallbackCode,
          "The admission could not be issued because its identity, proof, or registry state was rejected.");
      }
      if (!isRecord(registryResult) || typeof registryResult.grant !== "string" ||
          typeof registryResult.replayed !== "boolean") {
        return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry returned an invalid record.");
      }
      const returnedKeyId = registryResult.grant.split(".")[1];
      let returnedClaims;
      let grantDigest;
      try {
        returnedClaims = decodeTaskAdmissionGrantClaims(registryResult.grant).claims;
        grantDigest = await taskAdmissionGrantDigest(registryResult.grant);
      } catch {
        return jsonError(503, "ISSUANCE_REGISTRY_UNAVAILABLE", "The durable issuance registry returned an invalid Grant.");
      }

      // The registry transaction may complete before proof or Signer grace
      // expires, while this response path is still awaiting storage/network
      // work. Re-sample only after all async work and gate the returned Grant
      // and both proof keys at the response boundary.
      const responseNowMs = Date.now();
      const responseNowSeconds = Math.floor(responseNowMs / 1000);
      if (returnedClaims.iss !== "platform-admission-signer" ||
          !Number.isSafeInteger(returnedClaims.exp) ||
          returnedClaims.exp <= responseNowSeconds) {
        return jsonError(409, "IDEMPOTENCY_GRANT_EXPIRED", "The previously issued admission grant is no longer valid.");
      }
      if (!isProofKeyUsable(signerConfig.statuses[returnedKeyId], responseNowMs)) {
        return jsonError(409, "ISSUED_GRANT_KEY_REVOKED", "The previously issued grant key is no longer trusted.");
      }
      if (!isProofKeyUsable(schedulerStatuses[schedulerKid], responseNowMs) ||
          !isProofKeyUsable(directoryStatuses[directoryKid], responseNowMs)) {
        return jsonError(409, "PROOF_KEY_UNUSABLE_AT_RESPONSE", "A Scheduler or Directory proof key's verification grace expired before the Signer response.");
      }
      return Response.json({
        issuer: "platform-admission-signer",
        keyId: returnedKeyId,
        grant: registryResult.grant,
        grantDigest,
        replayed: registryResult.replayed,
      }, { status: registryResponse.status });
    } catch {
      return jsonError(401, "ADMISSION_PROOF_REJECTED", "The authorization proofs are invalid.");
    }
  },
};
