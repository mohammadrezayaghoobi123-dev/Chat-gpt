import { isValidatedTrustBundle, parseStrictJson } from "./security-gate-trust-bundle.js";
const DOMAIN_SEPARATOR = new TextEncoder().encode("MBREG1-ROOT-ROTATION-STATEMENT-v1\0");
const MAX_STATEMENT_BYTES = 16 * 1024;
const STATEMENT_FIELDS = [
  "statement_id", "version", "protocol", "registry_id", "trust_domain",
  "bundle_id", "bundle_version", "bundle_digest", "old_root_key_id", "new_root_key_id",
];
const HEX_256 = /^[0-9a-f]{64}$/;

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError("rotation statement contains malformed Unicode");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("rotation statement contains malformed Unicode");
    }
  }
}
function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("rotation statement numbers must be safe integers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => {
      assertWellFormedUnicode(key);
      return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
    }).join(",")}}`;
  }
  throw new TypeError("rotation statement contains unsupported data");
}
function decodeBase64Url(value, field, expectedLength) {
  if (typeof value !== "string" || !value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError(`${field} must be canonical unpadded Base64URL`);
  }
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
  let binary;
  try { binary = atob(padded); } catch { throw new TypeError(`${field} is invalid Base64URL`); }
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const canonical = btoa(raw).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  if (bytes.length !== expectedLength || canonical !== value) throw new TypeError(`${field} has invalid length or encoding`);
  return bytes;
}
async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function validateRotationStatement(signedStatement, validatedBundle) {
  if (!isValidatedTrustBundle(validatedBundle) || !validatedBundle.keys) {
    throw new TypeError("a validated, locally trusted bundle is required");
  }
  if (!exactKeys(signedStatement, ["statement", "signatures"])) {
    throw new TypeError("signed rotation statement has missing or unknown fields");
  }
  const statement = signedStatement.statement;
  if (!exactKeys(statement, STATEMENT_FIELDS)) {
    throw new TypeError("rotation statement has missing or unknown fields");
  }
  if (typeof statement.statement_id !== "string" || !statement.statement_id
      || new TextEncoder().encode(statement.statement_id).length > 128 || statement.statement_id.trim() !== statement.statement_id) {
    throw new TypeError("rotation statement ID is malformed");
  }
  if (!Number.isSafeInteger(statement.version) || statement.version !== 1) {
    throw new TypeError("rotation statement version is unsupported");
  }
  const expected = {
    protocol: validatedBundle.protocol,
    registry_id: validatedBundle.registryId,
    trust_domain: validatedBundle.trustDomain,
    bundle_id: validatedBundle.bundleId,
    bundle_version: validatedBundle.version,
    bundle_digest: validatedBundle.digest,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (statement[field] !== value) throw new TypeError(`rotation statement ${field} does not match the validated trust bundle`);
  }
  const oldId = statement.old_root_key_id;
  const newId = statement.new_root_key_id;
  if (typeof oldId !== "string" || typeof newId !== "string" || oldId === newId) {
    throw new TypeError("rotation statement must identify distinct old and new root keys");
  }
  const oldKey = validatedBundle.keys[oldId];
  const newKey = validatedBundle.keys[newId];
  if (!oldKey || oldKey.status !== "ACTIVE") throw new TypeError("old root key is not ACTIVE in the validated trust bundle");
  if (!newKey || newKey.status !== "PREAUTHORIZED") throw new TypeError("new root key is not PREAUTHORIZED in the validated trust bundle");
  if (oldKey.algorithm !== "Ed25519" || newKey.algorithm !== "Ed25519") {
    throw new TypeError("rotation statement requires Ed25519 root keys");
  }
  const signatures = signedStatement.signatures;
  if (!exactKeys(signatures, ["old_root", "new_root"])) {
    throw new TypeError("rotation statement requires exactly old_root and new_root signatures");
  }
  for (const [role, expectedId] of [["old_root", oldId], ["new_root", newId]]) {
    const item = signatures[role];
    if (!exactKeys(item, ["key_id", "signature"])) throw new TypeError(`${role} signature record has missing or unknown fields`);
    if (item.key_id !== expectedId) throw new TypeError(`${role} signature key ID does not match the statement`);
  }
  const canonical = canonicalJson(statement);
  const bytes = new TextEncoder().encode(canonical);
  if (!bytes.length || bytes.length > MAX_STATEMENT_BYTES) throw new TypeError("rotation statement size is outside the configured bound");
  const message = new Uint8Array(DOMAIN_SEPARATOR.length + bytes.length);
  message.set(DOMAIN_SEPARATOR);
  message.set(bytes, DOMAIN_SEPARATOR.length);

  for (const [role, keyRecord] of [["old_root", oldKey], ["new_root", newKey]]) {
    const publicKeyBytes = decodeBase64Url(keyRecord.publicKeyBase64Url, `${role} public key`, 32);
    const signature = decodeBase64Url(signatures[role].signature, `${role} signature`, 64);
    const key = await crypto.subtle.importKey("raw", publicKeyBytes, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
    if (!valid) throw new TypeError(`${role} rotation statement signature verification failed`);
  }

  const statementDigest = await sha256(bytes);
  const proposedTransition = Object.freeze({
    fromRootKeyId: oldId,
    toRootKeyId: newId,
    trustBundleDigest: validatedBundle.digest,
  });
  return Object.freeze({
    statementId: statement.statement_id,
    oldRootKeyId: oldId,
    newRootKeyId: newId,
    bundleDigest: validatedBundle.digest,
    statementDigest,
    canonicalStatement: canonical,
    proposedTransition,
  });
}


export async function parseSignedRotationStatementJson(raw, validatedBundle, { maxDepth = 32 } = {}) {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 128) {
    throw new TypeError("rotation statement JSON depth limit is invalid");
  }
  let text;
  let byteLength;
  if (typeof raw === "string") {
    if (raw.length > MAX_STATEMENT_BYTES) throw new TypeError("rotation statement JSON exceeds the configured byte limit");
    text = raw;
    byteLength = new TextEncoder().encode(text).length;
  } else if (raw instanceof Uint8Array) {
    byteLength = raw.byteLength;
    if (byteLength > MAX_STATEMENT_BYTES) throw new TypeError("rotation statement JSON exceeds the configured byte limit");
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new TypeError("rotation statement JSON is not valid UTF-8"); }
  } else {
    throw new TypeError("rotation statement JSON must be bytes or text");
  }
  if (byteLength > MAX_STATEMENT_BYTES) throw new TypeError("rotation statement JSON exceeds the configured byte limit");
  return validateRotationStatement(parseStrictJson(text, maxDepth, "signed rotation statement"), validatedBundle);
}
