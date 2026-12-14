const DOMAIN_SEPARATOR = new TextEncoder().encode("MBREG1-TRUST-BUNDLE-v1\0");
const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_KEYS = 128;
const KID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const validatedTrustBundles = new WeakSet();

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  for (const key of actual) assertWellFormedUnicode(key);
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError("trust bundle contains malformed Unicode");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError("trust bundle contains malformed Unicode");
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
    if (!Number.isSafeInteger(value)) throw new TypeError("trust bundle numbers must be safe integers");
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
  throw new TypeError("trust bundle contains unsupported data");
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

export async function validateTrustBundle(signedBundle, policy, { requirePreauthorizedKeyId, rotationRequired = true } = {}) {
  if (!policy || typeof policy !== "object") throw new TypeError("locally trusted bundle policy is required");
  if (typeof rotationRequired !== "boolean") throw new TypeError("rotationRequired must be a boolean");
  if (!exactKeys(signedBundle, ["bundle", "signer_key_id", "signature"])) {
    throw new TypeError("signed trust bundle has missing or unknown fields");
  }
  if (signedBundle.signer_key_id !== policy.pinnedSignerKeyId) {
    throw new TypeError("trust bundle signer is not the locally pinned authority");
  }
  const bundle = signedBundle.bundle;
  if (!exactKeys(bundle, ["bundle_id", "version", "protocol", "registry_id", "trust_domain", "keys"])) {
    throw new TypeError("trust bundle has missing or unknown fields");
  }
  for (const [field, expected] of [["protocol", policy.protocol], ["registry_id", policy.registryId], ["trust_domain", policy.trustDomain]]) {
    if (bundle[field] !== expected) throw new TypeError(`trust bundle ${field} does not match trusted scope`);
  }
  if (typeof bundle.bundle_id !== "string" || !bundle.bundle_id || bundle.bundle_id.length > 128 || bundle.bundle_id.trim() !== bundle.bundle_id) {
    throw new TypeError("trust bundle bundle_id is malformed");
  }
  if (!Number.isSafeInteger(bundle.version) || bundle.version < 1) throw new TypeError("trust bundle version must be a positive safe integer");
  const minimumVersion = policy.minimumVersion ?? 1;
  if (!Number.isSafeInteger(minimumVersion) || minimumVersion < 1) throw new TypeError("trusted minimum bundle version is malformed");
  const currentVersion = policy.currentVersion;
  const currentDigest = policy.currentDigest;
  if (currentVersion === undefined || currentVersion === null) {
    if (currentDigest !== undefined && currentDigest !== null) throw new TypeError("trusted current bundle version is required when a digest is pinned");
  } else {
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) throw new TypeError("trusted current bundle version is malformed");
    if (typeof currentDigest !== "string" || !HEX_256.test(currentDigest)) throw new TypeError("trusted current bundle digest is malformed");
  }
  const effectiveFloor = Math.max(minimumVersion, currentVersion ?? 1);
  if (bundle.version < effectiveFloor) throw new TypeError("trust bundle version rollback detected");
  if (!Array.isArray(bundle.keys) || bundle.keys.length < 1 || bundle.keys.length > MAX_KEYS) {
    throw new TypeError("trust bundle keys must be a bounded non-empty array");
  }
  const parsed = Object.create(null);
  for (const entry of bundle.keys) {
    if (!exactKeys(entry, ["key_id", "algorithm", "public_key", "status"])) {
      throw new TypeError("trust bundle key entry has missing or unknown fields");
    }
    const { key_id: keyId, algorithm, public_key: encodedKey, status } = entry;
    if (typeof keyId !== "string" || !KID.test(keyId) || Object.hasOwn(parsed, keyId)) {
      throw new TypeError("trust bundle contains malformed or duplicate key ID");
    }
    if (algorithm !== "Ed25519" || !["ACTIVE", "PREAUTHORIZED", "RETIRED", "REVOKED"].includes(status)) {
      throw new TypeError("trust bundle key algorithm or status is unsupported");
    }
    const publicKey = decodeBase64Url(encodedKey, "public_key", 32);
    const publicKeyDigest = await sha256(publicKey);
    if (Object.values(parsed).some(existing => existing.publicKeyDigest === publicKeyDigest)) {
      throw new TypeError("trust bundle contains duplicate public key material");
    }
    parsed[keyId] = Object.freeze({
      keyId, algorithm, publicKeyBase64Url: encodedKey,
      status,
      publicKeyDigest,
    });
  }
  if (rotationRequired || requirePreauthorizedKeyId !== undefined) {
    if (typeof requirePreauthorizedKeyId !== "string" || !KID.test(requirePreauthorizedKeyId)) {
      throw new TypeError("required preauthorized key ID is malformed");
    }
    const target = parsed[requirePreauthorizedKeyId];
    if (!target || target.status !== "PREAUTHORIZED") throw new TypeError("next root key is not preauthorized in the trusted bundle");
  }
  const canonical = canonicalJson(bundle);
  const bytes = new TextEncoder().encode(canonical);
  if (bytes.length === 0 || bytes.length > MAX_BUNDLE_BYTES) throw new TypeError("trust bundle size is outside the configured bound");
  const digest = await sha256(bytes);
  if (currentVersion !== undefined && currentVersion !== null) {
    if (bundle.version > currentVersion) {
      throw new TypeError("trust bundle version is newer than the pinned current version; atomic advance is required");
    }
    if (bundle.version === currentVersion && digest !== currentDigest) {
      throw new TypeError("same trust bundle version has a different digest");
    }
  }
  const pinned = policy.pinnedSignerPublicKey;
  if (!(pinned instanceof Uint8Array) || pinned.length !== 32) throw new TypeError("pinned bundle signer public key is malformed");
  const signature = decodeBase64Url(signedBundle.signature, "signature", 64);
  const key = await crypto.subtle.importKey("raw", pinned, { name: "Ed25519" }, false, ["verify"]);
  const message = new Uint8Array(DOMAIN_SEPARATOR.length + bytes.length);
  message.set(DOMAIN_SEPARATOR);
  message.set(bytes, DOMAIN_SEPARATOR.length);
  const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  if (!valid) throw new TypeError("trust bundle signature verification failed");
  const result = Object.freeze({
    bundleId: bundle.bundle_id, version: bundle.version, digest, canonicalBundle: canonical,
    protocol: bundle.protocol, registryId: bundle.registry_id,
    trustDomain: bundle.trust_domain, keys: Object.freeze(parsed),
  });
  validatedTrustBundles.add(result);
  return result;
}

export function isValidatedTrustBundle(value) {
  return value !== null && typeof value === "object" && validatedTrustBundles.has(value);
}


export function parseStrictJson(text, maxDepth, artifact = "signed trust bundle") {
  let index = 0;
  const fail = () => { throw new TypeError(`${artifact} JSON is malformed`); };
  const whitespace = () => { while (index < text.length && [9, 10, 13, 32].includes(text.charCodeAt(index))) index += 1; };
  function parseString() {
    const start = index;
    if (text[index] !== '"') fail();
    index += 1;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        try { return JSON.parse(text.slice(start, index)); } catch { fail(); }
      }
      if (code < 0x20) fail();
      if (code === 0x5c) {
        index += 1;
        if (index >= text.length) fail();
        const escape = text[index];
        if ('"\\\\/bfnrt'.includes(escape)) {
          index += 1;
        } else if (escape === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(index + 1, index + 5))) fail();
          index += 5;
        } else fail();
      } else {
        index += 1;
      }
    }
    fail();
  }
  function parseValue(depth) {
    whitespace();
    if (depth > maxDepth || index >= text.length) fail();
    const char = text[index];
    if (char === '"') return parseString();
    if (char === "{") {
      index += 1;
      whitespace();
      const value = Object.create(null);
      const seen = new Set();
      if (text[index] === "}") { index += 1; return value; }
      while (true) {
        whitespace();
        const key = parseString();
        if (seen.has(key)) throw new TypeError(`duplicate JSON object member: ${key}`);
        seen.add(key);
        whitespace();
        if (text[index] !== ":") fail();
        index += 1;
        value[key] = parseValue(depth + 1);
        whitespace();
        if (text[index] === "}") { index += 1; return value; }
        if (text[index] !== ",") fail();
        index += 1;
      }
    }
    if (char === "[") {
      index += 1;
      whitespace();
      const value = [];
      if (text[index] === "]") { index += 1; return value; }
      while (true) {
        value.push(parseValue(depth + 1));
        whitespace();
        if (text[index] === "]") { index += 1; return value; }
        if (text[index] !== ",") fail();
        index += 1;
      }
    }
    for (const [literal, value] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(literal, index)) { index += literal.length; return value; }
    }
    const match = text.slice(index).match(/^-?(?:0|[1-9][0-9]*)(?:[.][0-9]+)?(?:[eE][+-]?[0-9]+)?/);
    if (!match) fail();
    index += match[0].length;
    try { return JSON.parse(match[0]); } catch { fail(); }
  }
  const value = parseValue(0);
  whitespace();
  if (index !== text.length) fail();
  return value;
}

export async function parseSignedTrustBundleJson(raw, policy, options = {}) {
  const maxDepth = options.maxDepth ?? 32;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 128) {
    throw new TypeError("signed trust bundle JSON depth limit is invalid");
  }
  let text;
  let byteLength;
  if (typeof raw === "string") {
    if (raw.length > MAX_BUNDLE_BYTES) throw new TypeError("signed trust bundle JSON exceeds the configured byte limit");
    text = raw;
    byteLength = new TextEncoder().encode(text).length;
  } else if (raw instanceof Uint8Array) {
    byteLength = raw.byteLength;
    if (byteLength > MAX_BUNDLE_BYTES) throw new TypeError("signed trust bundle JSON exceeds the configured byte limit");
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new TypeError("signed trust bundle JSON is not valid UTF-8"); }
  } else {
    throw new TypeError("signed trust bundle JSON must be bytes or text");
  }
  if (byteLength > MAX_BUNDLE_BYTES) {
    throw new TypeError("signed trust bundle JSON exceeds the configured byte limit");
  }
  const parsed = parseStrictJson(text, maxDepth);
  return validateTrustBundle(parsed, policy, options);
}

// Untrusted raw JSON must enter through parseSignedTrustBundleJson before signature validation.
