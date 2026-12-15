import { compareJcsPropertyNames } from "./security-gate-jcs-key-order.js";

/**
 * Vendor-neutral HTTPS CAS client for an independently provisioned MBREG1 anchor.
 * This adapter cannot prove operator, account, credential, storage, backup,
 * or failure-domain independence; those remain deployment evidence gates.
 */

const RECORD_FIELDS = Object.freeze([
  "protocol", "registryId", "trustDomain", "witnessId", "logId",
  "treeSize", "treeRootHash", "sequence", "revision", "checkpointDigest", "issuedAt",
]);
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]+"$/;
const MAX_RESPONSE_BYTES = 16 * 1024;

export class HttpCasAnchorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HttpCasAnchorError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new HttpCasAnchorError(code, message);
}

function validateConfig({ baseUrl, bearerTokenProvider, timeoutMs, maxResponseBytes }) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new TypeError("HTTP CAS base URL is invalid."); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
      url.search || url.hash || url.href !== baseUrl.replace(/\/$/, "") + (url.pathname === "/" ? "/" : "")) {
    throw new TypeError("HTTP CAS base URL must be a canonical HTTPS URL without credentials, query or fragment.");
  }
  if (typeof bearerTokenProvider !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 15000 ||
      !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 256 ||
      maxResponseBytes > MAX_RESPONSE_BYTES) {
    throw new TypeError("HTTP CAS client configuration is invalid.");
  }
  return url;
}

function scopeKey(scope) {
  if (!Array.isArray(scope) || scope.length !== 5 ||
      scope.some((item) => typeof item !== "string" || !item || item.trim() !== item)) {
    fail("ANCHOR_SCOPE_INVALID", "anchor scope must contain five non-empty canonical strings");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(scope));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64Url = btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
  let unpaddedLength = base64Url.length;
  while (unpaddedLength > 0 && base64Url.charCodeAt(unpaddedLength - 1) === 0x3d) unpaddedLength -= 1;
  return base64Url.slice(0, unpaddedLength);
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value)) fail("ANCHOR_CORRUPT", "anchor JSON contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort(compareJcsPropertyNames).map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  fail("ANCHOR_CORRUPT", "anchor JSON contains an unsupported value");
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Preserve the authoritative HTTP status classification if cleanup fails.
  }
}

async function boundedBody(response, maxBytes) {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    fail("ANCHOR_RESPONSE_TOO_LARGE", "anchor response exceeds the configured bound");
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        fail("ANCHOR_RESPONSE_TOO_LARGE", "anchor response exceeds the configured bound");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
function isUtcTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d+)?Z$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(Number(hour), Number(minute), Number(second), 0);
  return date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day) &&
    date.getUTCHours() === Number(hour) &&
    date.getUTCMinutes() === Number(minute) &&
    date.getUTCSeconds() === Number(second);
}

function assertRecordValues(record, code = "ANCHOR_CORRUPT") {
  for (const field of ["treeSize", "sequence", "revision"]) {
    if (!Number.isSafeInteger(record[field]) || record[field] < 0) fail(code, `anchor ${field} is invalid`);
  }
  for (const field of ["treeRootHash", "checkpointDigest"]) {
    if (typeof record[field] !== "string" || !/^[0-9a-f]{64}$/.test(record[field])) {
      fail(code, `anchor ${field} is invalid`);
    }
  }
  if (!isUtcTimestamp(record.issuedAt)) fail(code, "anchor issuedAt must be a valid RFC3339 UTC timestamp ending in Z");
}

function parseRecord(bytes, etag, scope) {
  let record;
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    record = JSON.parse(raw);
  } catch { fail("ANCHOR_CORRUPT", "anchor response is not valid UTF-8 JSON"); }
  if (canonicalJson(record) !== raw) fail("ANCHOR_CORRUPT", "anchor response JSON is not canonical or contains duplicate members");
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.keys(record).sort(compareJcsPropertyNames).join("|") !== [...RECORD_FIELDS].sort(compareJcsPropertyNames).join("|")) {
    fail("ANCHOR_CORRUPT", "anchor response has missing or unknown fields");
  }
  if (typeof etag !== "string" || !STRONG_ETAG.test(etag)) {
    fail("ANCHOR_CORRUPT", "anchor response lacks a strong ETag");
  }
  if ([record.protocol, record.registryId, record.trustDomain, record.witnessId, record.logId]
      .some((value, index) => value !== scope[index])) {
    fail("ANCHOR_SCOPE_INVALID", "anchor response scope does not match request");
  }
  assertRecordValues(record);
  return Object.freeze({ ...record, token: etag });
}

export class HttpCasAnchorStore {
  #baseUrl;
  #tokenProvider;
  #timeoutMs;
  #maxBytes;

  constructor({ baseUrl, bearerTokenProvider, timeoutMs = 5000, maxResponseBytes = MAX_RESPONSE_BYTES }) {
    this.#baseUrl = validateConfig({ baseUrl, bearerTokenProvider, timeoutMs, maxResponseBytes }).href.replace(/\/$/, "");
    this.#tokenProvider = bearerTokenProvider;
    this.#timeoutMs = timeoutMs;
    this.#maxBytes = maxResponseBytes;
    Object.freeze(this);
  }

  async #request(method, scope, { expectedToken, body } = {}) {
    const encodedScope = scopeKey(scope);
    if (expectedToken !== undefined &&
        (typeof expectedToken !== "string" || !STRONG_ETAG.test(expectedToken))) {
      fail("ANCHOR_TOKEN_INVALID", "expected anchor ETag is not a strong entity tag");
    }
    let token;
    try { token = await this.#tokenProvider(); }
    catch { fail("ANCHOR_AUTH_UNAVAILABLE", "anchor credential is unavailable"); }
    if (typeof token !== "string" || !token || /[\r\n]/.test(token)) {
      fail("ANCHOR_AUTH_UNAVAILABLE", "anchor credential is unavailable");
    }
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}`, "Cache-Control": "no-store" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (expectedToken !== undefined) headers["If-Match"] = expectedToken;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await fetch(`${this.#baseUrl}/v1/anchors/${encodedScope}`, {
        method, headers, body, signal: controller.signal, redirect: "manual", cache: "no-store",
      });
      if (response.status === 409 || response.status === 412) {
        await cancelResponseBody(response);
        return { status: response.status };
      }
      if (response.status === 404 && method === "GET") {
        await cancelResponseBody(response);
        return { status: 404 };
      }
      if (response.status === 428) {
        await cancelResponseBody(response);
        fail("ANCHOR_PRECONDITION_REQUIRED", "anchor service requires conditional writes");
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBody(response);
        fail("ANCHOR_REDIRECT_REJECTED", "anchor redirects are forbidden");
      }
      if (response.status === 429 || response.status >= 500) {
        await cancelResponseBody(response);
        fail("ANCHOR_HTTP_UNAVAILABLE", `anchor service returned HTTP ${response.status}`);
      }
      return { status: response.status, headers: response.headers, bytes: await boundedBody(response, this.#maxBytes) };
    } catch (error) {
      if (error instanceof HttpCasAnchorError) throw error;
      fail("ANCHOR_UNAVAILABLE", "anchor HTTPS request failed or timed out");
    } finally {
      clearTimeout(timer);
    }
  }

  async readAnchor(scope) {
    const response = await this.#request("GET", scope);
    if (response.status === 404) return null;
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      fail("ANCHOR_HTTP_INVALID", "anchor GET must return HTTP 200 application/json");
    }
    return parseRecord(response.bytes, response.headers.get("etag"), scope);
  }

  async compareAndSwap(scope, expectedToken, replacement) {
    if (!replacement || typeof replacement !== "object" || Array.isArray(replacement)) {
      fail("ANCHOR_RECORD_INVALID", "replacement anchor record is required");
    }
    const allowedKeys = new Set([...RECORD_FIELDS, "token"]);
    if (Object.keys(replacement).some(key => !allowedKeys.has(key)) ||
        RECORD_FIELDS.some(key => !Object.hasOwn(replacement, key))) {
      fail("ANCHOR_RECORD_INVALID", "replacement record has missing or unknown fields");
    }
    if ([replacement.protocol, replacement.registryId, replacement.trustDomain, replacement.witnessId, replacement.logId]
        .some((value, index) => value !== scope[index])) {
      fail("ANCHOR_SCOPE_INVALID", "replacement scope does not match CAS scope");
    }
    assertRecordValues(replacement, "ANCHOR_RECORD_INVALID");
    const bodyValue = {
      protocol: replacement.protocol, registryId: replacement.registryId,
      trustDomain: replacement.trustDomain, witnessId: replacement.witnessId,
      logId: replacement.logId, treeSize: replacement.treeSize,
      treeRootHash: replacement.treeRootHash, sequence: replacement.sequence,
      revision: replacement.revision, checkpointDigest: replacement.checkpointDigest,
      issuedAt: replacement.issuedAt,
    };
    const response = await this.#request("PUT", scope, { expectedToken, body: canonicalJson(bodyValue) });
    if (response.status === 409 || response.status === 412) return false;
    if (![200, 204].includes(response.status)) fail("ANCHOR_HTTP_INVALID", "anchor CAS must return HTTP 200 or 204");
    const nextEtag = response.headers.get("etag");
    if (typeof nextEtag !== "string" || !STRONG_ETAG.test(nextEtag)) {
      fail("ANCHOR_HTTP_INVALID", "successful anchor CAS must return a new strong ETag");
    }
    if (nextEtag === expectedToken) {
      fail("ANCHOR_ETAG_NOT_ADVANCED", "successful anchor CAS must advance the entity tag");
    }
    return true;
  }
}
