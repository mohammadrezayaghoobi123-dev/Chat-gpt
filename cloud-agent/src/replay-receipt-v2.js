const encoder = new TextEncoder();
const HEX = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAP = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const IDENTITY = ["issuer", "workflow_identity", "repository_id", "run_id", "run_attempt"];
const REQUEST = ["schema_version", "namespace", "identity", "record_sha256", "protocol_version"];
const AUTH = ["schema_version", "authorization_id", "namespace", "identity", "operation_id", "request_hash", "authority_epoch", "shard_map_version", "shard_id", "expected_sequence", "expected_previous_event_hash", "policy_epoch", "policy_key_id", "max_clock_quality_ms", "not_before_ms", "expires_at_ms"];
const EVENT = ["schema_version", "namespace", "shard_map_version", "shard_id", "authority_epoch", "sequence", "previous_event_hash", "operation_id", "identity", "request_hash", "record_sha256", "outcome", "created_at_ms", "clock_quality_ms", "signer_id", "key_id", "signature_algorithm", "key_epoch", "policy_authorization_id", "policy_epoch", "policy_authorization_hash"];
const AUTH_ENVELOPE = ["authorization_core", "authorization_hash", "policy_signature"];
const ENVELOPE = ["event_core", "event_hash", "witness_signature", "policy_authorization"];

function exact(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(label + " must be an object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError(label + " must be a plain object");
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(k => typeof k !== "string" || !keys.includes(k))) {
    throw new TypeError(label + " field set is invalid");
  }
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
      throw new TypeError(label + " fields must be enumerable data properties");
    }
  }
}
function assertWellFormedUnicode(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (i + 1 >= value.length || next < 0xdc00 || next > 0xdfff) throw new TypeError("Malformed Unicode scalar value");
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("Malformed Unicode scalar value");
    }
  }
}
function normalize(value, seen = new Set()) {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return value.normalize("NFC");
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite numbers are forbidden");
    if (!Number.isInteger(value)) throw new TypeError("Floating-point values are not permitted in the v2 wire profile");
    if (!Number.isSafeInteger(value)) throw new TypeError("Integer exceeds the interoperable safe integer range");
    return value;
  }
  if (!value || typeof value !== "object" || seen.has(value)) throw new TypeError("Value is outside the JSON data model");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError("Only ordinary arrays are permitted");
      if (Reflect.ownKeys(value).some(k => k !== "length" && (!/^(0|[1-9][0-9]*)$/.test(String(k)) || Number(k) >= value.length))) throw new TypeError("Array has non-index properties");
      const out = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) throw new TypeError("Sparse arrays are forbidden");
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
          throw new TypeError("Array elements must be enumerable data properties");
        }
        out.push(normalize(descriptor.value, seen));
      }
      Object.setPrototypeOf(out, null);
      return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("Only plain objects are permitted");
    const out = Object.create(null);
    const names = new Set();
    const entries = Reflect.ownKeys(value).map(key => {
      if (typeof key !== "string") throw new TypeError("Symbol member names are forbidden");
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) throw new TypeError("Object members must be enumerable data properties");
      assertWellFormedUnicode(key);
      const name = key.normalize("NFC");
      if (names.has(name)) throw new TypeError("Object member names collide after NFC normalization");
      names.add(name);
      return [name, descriptor.value];
    });
    entries.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
    for (const [name, member] of entries) out[name] = normalize(member, seen);
    return out;
  } finally { seen.delete(value); }
}
export function canonicalizeReplayV2(value) {
  return JSON.stringify(normalize(value));
}

/* Parse before object materialization so duplicate and NFC-colliding member names fail closed. */
export function parseReplayV2Json(source) {
  if (typeof source !== "string") throw new TypeError("JSON source must be a string");
  if (source.length > 65536 || encoder.encode(source).byteLength > 65536) throw new TypeError("V2 JSON exceeds the 64 KiB input limit");
  let i = 0;
  const fail = () => { throw new TypeError("Invalid JSON, duplicate object member name, or excessive nesting"); };
  const ws = () => { while (i < source.length && /[\t\n\r ]/.test(source[i])) i++; };
  const string = () => {
    const start = i;
    if (source[i++] !== '"') fail();
    while (i < source.length) {
      const c = source[i++];
      if (c === '"') { const parsed = JSON.parse(source.slice(start, i)); assertWellFormedUnicode(parsed); return parsed; }
      if (c === "\\") { if (i >= source.length) fail(); i++; }
      else if (c.charCodeAt(0) < 32) fail();
    }
    return fail();
  };
  const value = (depth = 0) => {
    ws();
    if (depth >= 16 && (source[i] === "{" || source[i] === "[")) fail();
    if (source[i] === '"') return string();
    if (source[i] === "{") {
      i++; ws(); const out = Object.create(null); const names = new Set();
      if (source[i] === "}") { i++; return out; }
      while (true) {
        ws(); const key = string(); assertWellFormedUnicode(key); const normalized = key.normalize("NFC");
        if (names.has(normalized)) fail();
        names.add(normalized); ws(); if (source[i++] !== ":") fail();
        out[key] = value(depth + 1); ws();
        const d = source[i++]; if (d === "}") return out; if (d !== ",") fail();
      }
    }
    if (source[i] === "[") {
      i++; ws(); const out = [];
      if (source[i] === "]") { i++; return out; }
      while (true) {
        out.push(value(depth + 1)); ws();
        const d = source[i++]; if (d === "]") return out; if (d !== ",") fail();
      }
    }
    for (const literal of ["true", "false", "null"]) {
      if (source.startsWith(literal, i)) { i += literal.length; return JSON.parse(literal); }
    }
    const m = source.slice(i).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
    if (!m) return fail();
    if (/[.eE]/.test(m[0])) throw new TypeError("Floating-point JSON values are not permitted in the v2 wire profile");
    i += m[0].length; const n = JSON.parse(m[0]); if (!Number.isSafeInteger(n)) throw new TypeError("Integer exceeds the interoperable safe integer range"); return n;
  };
  const result = value(); ws(); if (i !== source.length) fail(); return result;
}
function text(value, max, field) {
  if (typeof value !== "string" || !value.length || encoder.encode(value).length > max) throw new TypeError(field + " must be non-empty well-formed Unicode within its byte limit");
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) { const n = value.charCodeAt(i + 1); if (i + 1 >= value.length || n < 0xdc00 || n > 0xdfff) throw new TypeError(field + " has malformed Unicode"); i++; }
    else if (c >= 0xdc00 && c <= 0xdfff) throw new TypeError(field + " has malformed Unicode");
  }
}
function pos(v, f) { if (!Number.isSafeInteger(v) || v <= 0) throw new TypeError(f + " must be a positive safe integer"); }
function nonneg(v, f) { if (!Number.isSafeInteger(v) || v < 0) throw new TypeError(f + " must be a non-negative safe integer"); }
function hash(v, f) { if (typeof v !== "string" || !HEX.test(v)) throw new TypeError(f + " must be lowercase SHA-256 hex"); }
function id(v, f) { if (typeof v !== "string" || !ID.test(v)) throw new TypeError(f + " is invalid"); }
function identity(v) {
  exact(v, IDENTITY, "identity"); text(v.issuer, 2048, "identity.issuer"); text(v.workflow_identity, 2048, "identity.workflow_identity");
  pos(v.repository_id, "identity.repository_id"); pos(v.run_id, "identity.run_id"); pos(v.run_attempt, "identity.run_attempt");
}
function request(v) {
  exact(v, REQUEST, "request_core"); if (v.schema_version !== 2) throw new TypeError("request schema_version must be 2");
  text(v.namespace, 128, "request namespace"); identity(v.identity); hash(v.record_sha256, "record_sha256");
  if (v.protocol_version !== "replay-registry-v2") throw new TypeError("protocol_version is invalid");
}
function authorization(v) {
  exact(v, AUTH, "authorization_core"); if (v.schema_version !== 2) throw new TypeError("authorization schema_version must be 2");
  id(v.authorization_id, "authorization_id"); text(v.namespace, 128, "namespace"); identity(v.identity); id(v.operation_id, "operation_id"); hash(v.request_hash, "request_hash");
  pos(v.authority_epoch, "authority_epoch"); if (typeof v.shard_map_version !== "string" || !MAP.test(v.shard_map_version)) throw new TypeError("shard_map_version is invalid");
  id(v.shard_id, "shard_id"); nonneg(v.expected_sequence, "expected_sequence"); hash(v.expected_previous_event_hash, "expected_previous_event_hash");
  pos(v.policy_epoch, "policy_epoch"); text(v.policy_key_id, 128, "policy_key_id"); nonneg(v.max_clock_quality_ms, "max_clock_quality_ms"); pos(v.not_before_ms, "not_before_ms"); pos(v.expires_at_ms, "expires_at_ms");
  if (v.not_before_ms >= v.expires_at_ms) throw new TypeError("authorization validity interval is invalid");
}
function event(v) {
  exact(v, EVENT, "event_core"); if (v.schema_version !== 2) throw new TypeError("event schema_version must be 2");
  text(v.namespace, 128, "namespace"); if (typeof v.shard_map_version !== "string" || !MAP.test(v.shard_map_version)) throw new TypeError("shard_map_version is invalid");
  id(v.shard_id, "shard_id"); pos(v.authority_epoch, "authority_epoch"); pos(v.sequence, "sequence"); hash(v.previous_event_hash, "previous_event_hash");
  id(v.operation_id, "operation_id"); identity(v.identity); hash(v.request_hash, "request_hash"); hash(v.record_sha256, "record_sha256");
  if (!["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"].includes(v.outcome)) throw new TypeError("outcome is invalid");
  pos(v.created_at_ms, "created_at_ms"); nonneg(v.clock_quality_ms, "clock_quality_ms"); text(v.signer_id, 128, "signer_id"); text(v.key_id, 128, "key_id");
  if (v.signature_algorithm !== "Ed25519") throw new TypeError("signature_algorithm must be Ed25519");
  pos(v.key_epoch, "key_epoch"); id(v.policy_authorization_id, "policy_authorization_id"); pos(v.policy_epoch, "policy_epoch"); hash(v.policy_authorization_hash, "policy_authorization_hash");
}
async function digest(domain, core) {
  const prefix = encoder.encode(domain), body = encoder.encode(canonicalizeReplayV2(core)), input = new Uint8Array(prefix.length + body.length);
  input.set(prefix); input.set(body, prefix.length);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
export async function hashReplayRequestV2(core) { request(core); return digest("MASTER-BRAIN-REPLAY-REQUEST-V2\0", core); }
export async function hashReplayAuthorizationV2(core) { authorization(core); return digest("MASTER-BRAIN-REPLAY-AUTHORIZATION-V2\0", core); }
export async function hashReplayEventV2(core) { event(core); return digest("MASTER-BRAIN-REPLAY-EVENT-V2\0", core); }
function decode(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const raw = atob(padded), bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const canonical = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.length === length && canonical === value ? bytes : null;
  } catch { return null; }
}
function hashBytes(v) { return Uint8Array.from(v.match(/../g), p => parseInt(p, 16)); }
async function verify(publicText, signatureText, domain, hashValue) {
  const publicBytes = decode(publicText, 32), signature = decode(signatureText, 64); if (!publicBytes || !signature) return false;
  const prefix = encoder.encode(domain), message = new Uint8Array(prefix.length + 32); message.set(prefix); message.set(hashBytes(hashValue), prefix.length);
  const key = await crypto.subtle.importKey("raw", publicBytes, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
}
function same(a, b) { return canonicalizeReplayV2(a) === canonicalizeReplayV2(b); }
function sameText(a, b) { return typeof a === "string" && typeof b === "string" && a.normalize("NFC") === b.normalize("NFC"); }
export function parseAndValidateReplayV2Envelope(rawEnvelope) {
  if (typeof rawEnvelope !== "string") throw new TypeError("v2 envelope source must be raw JSON");
  const envelope = parseReplayV2Json(rawEnvelope);
  exact(envelope, ENVELOPE, "v2 envelope");
  exact(envelope.policy_authorization, AUTH_ENVELOPE, "policy_authorization");
  const e = envelope.event_core, a = envelope.policy_authorization.authorization_core;
  event(e);
  authorization(a);
  hash(envelope.event_hash, "event_hash");
  hash(envelope.policy_authorization.authorization_hash, "authorization_hash");
  return envelope;
}
export async function verifyReplayV2Envelope(envelope, trustedKeys) {
  try {
    envelope = parseAndValidateReplayV2Envelope(envelope);
    exact(trustedKeys, ["witness", "policy"], "trustedKeys");
    exact(trustedKeys.witness, ["signer_id", "key_id", "key_epoch", "public_key"], "witness key");
    exact(trustedKeys.policy, ["policy_key_id", "policy_epoch", "public_key"], "policy key");
    const e = envelope.event_core, a = envelope.policy_authorization.authorization_core;
    if (!sameText(trustedKeys.witness.signer_id, e.signer_id) || !sameText(trustedKeys.witness.key_id, e.key_id) || trustedKeys.witness.key_epoch !== e.key_epoch) return false;
    if (!sameText(trustedKeys.policy.policy_key_id, a.policy_key_id) || trustedKeys.policy.policy_epoch !== a.policy_epoch) return false;
    if (e.policy_authorization_id !== a.authorization_id || e.policy_authorization_hash !== envelope.policy_authorization.authorization_hash || e.policy_epoch !== a.policy_epoch) return false;
    for (const k of ["operation_id", "request_hash", "authority_epoch", "shard_map_version", "shard_id"]) if (e[k] !== a[k]) return false;
    if (!sameText(e.namespace, a.namespace)) return false;
    if (!same(e.identity, a.identity) || a.expected_sequence >= Number.MAX_SAFE_INTEGER || e.sequence !== a.expected_sequence + 1 || e.previous_event_hash !== a.expected_previous_event_hash) return false;
    if (e.created_at_ms < a.not_before_ms || e.created_at_ms > a.expires_at_ms || e.clock_quality_ms > a.max_clock_quality_ms) return false;
    const requestCore = { schema_version: 2, namespace: e.namespace, identity: e.identity, record_sha256: e.record_sha256, protocol_version: "replay-registry-v2" };
    if (await hashReplayRequestV2(requestCore) !== e.request_hash) return false;
    if (await hashReplayAuthorizationV2(a) !== envelope.policy_authorization.authorization_hash) return false;
    if (await hashReplayEventV2(e) !== envelope.event_hash) return false;
    if (!await verify(trustedKeys.policy.public_key, envelope.policy_authorization.policy_signature, "MASTER-BRAIN-REPLAY-POLICY-SIGNATURE-V2\0", envelope.policy_authorization.authorization_hash)) return false;
    return await verify(trustedKeys.witness.public_key, envelope.witness_signature, "MASTER-BRAIN-REPLAY-SIGNATURE-V2\0", envelope.event_hash);
  } catch { return false; }
}
