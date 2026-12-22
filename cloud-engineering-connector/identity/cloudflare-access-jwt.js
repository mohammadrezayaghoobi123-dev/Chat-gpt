const JWKS_CACHE = new Map();
const JWKS_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const MAX_JWKS_BYTES = 65_536;
const MAX_JWKS_KEYS = 32;

function unavailable() {
  return Object.assign(new Error("Cloudflare Access signing keys are unavailable."), {
    code: "ACCESS_JWKS_UNAVAILABLE",
  });
}

function decodeBase64Url(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment) || segment.length > 16_384) {
    throw new Error("Invalid JWT encoding.");
  }
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function parseJwtObject(segment) {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(segment)));
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("Invalid JWT JSON object.");
  }
  return value;
}

async function readJsonResponseLimited(response) {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_JWKS_BYTES)) {
    try { await response.body?.cancel(); } catch {}
    throw unavailable();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JWKS_BYTES) {
        try { await reader.cancel(); } catch {}
        throw unavailable();
      }
      chunks.push(value);
    }
  } catch {
    throw unavailable();
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw unavailable();
  }
}

function validJwksDocument(document) {
  return Boolean(document && typeof document === "object" && !Array.isArray(document) &&
    Array.isArray(document.keys) && document.keys.length >= 1 && document.keys.length <= MAX_JWKS_KEYS &&
    document.keys.every(key => key && typeof key === "object" && !Array.isArray(key) &&
      typeof key.kid === "string" && key.kid.length >= 1 && key.kid.length <= 128 &&
      key.kty === "RSA" && typeof key.n === "string" && typeof key.e === "string" &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.use === undefined || key.use === "sig") &&
      (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify")))) &&
    new Set(document.keys.map(key => key.kid)).size === document.keys.length);
}

async function fetchJwks(issuer, forceRefresh = false) {
  const now = Date.now();
  const cached = JWKS_CACHE.get(issuer);
  if (!forceRefresh && cached && now - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;

  let response;
  try {
    response = await fetch(issuer + "/cdn-cgi/access/certs", {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw unavailable();
  }
  if (!response || response.status !== 200 || response.redirected === true ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers?.get("content-type") ?? "")) {
    throw unavailable();
  }

  const document = await readJsonResponseLimited(response);
  if (!validJwksDocument(document)) throw unavailable();
  JWKS_CACHE.set(issuer, { fetchedAt: now, keys: document.keys });
  while (JWKS_CACHE.size > 8) JWKS_CACHE.delete(JWKS_CACHE.keys().next().value);
  return document.keys;
}

function validIssuer(issuer) {
  if (typeof issuer !== "string" || issuer.length > 256) return false;
  try {
    const url = new URL(issuer);
    return url.protocol === "https:" && url.origin === issuer &&
      url.hostname.endsWith(".cloudflareaccess.com") && url.hostname !== "cloudflareaccess.com" &&
      url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Verify a Cloudflare Access Service Auth application JWT.
 * Returns "valid", "invalid", or "unavailable"; callers must fail closed for both non-valid states.
 */
export async function verifyCloudflareAccessServiceToken(token, {
  issuer,
  audience,
  serviceTokenClientId,
} = {}) {
  if (!validIssuer(issuer) || typeof audience !== "string" || !audience || audience.length > 512 ||
      typeof serviceTokenClientId !== "string" || !serviceTokenClientId || serviceTokenClientId.length > 512) {
    return "unavailable";
  }

  try {
    if (typeof token !== "string" || !token || token.length > 16_384) return "invalid";
    const parts = token.split(".");
    if (parts.length !== 3) return "invalid";
    const header = parseJwtObject(parts[0]);
    const payload = parseJwtObject(parts[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid ||
        header.kid.length > 128 || header.jku !== undefined || header.x5u !== undefined ||
        header.crit !== undefined || (header.typ !== undefined && header.typ !== "JWT")) {
      return "invalid";
    }

    const now = Math.floor(Date.now() / 1000);
    const audienceMatches = payload.aud === audience ||
      (Array.isArray(payload.aud) && payload.aud.length <= 16 && payload.aud.includes(audience));
    if (payload.iss !== issuer || !audienceMatches ||
        !Number.isSafeInteger(payload.exp) || payload.exp <= now ||
        !Number.isSafeInteger(payload.iat) || payload.iat > now + CLOCK_SKEW_SECONDS ||
        payload.iat >= payload.exp ||
        (payload.nbf !== undefined &&
          (!Number.isSafeInteger(payload.nbf) || payload.nbf > now + CLOCK_SKEW_SECONDS)) ||
        payload.type !== "app" || payload.sub !== "" || payload.common_name !== serviceTokenClientId) {
      return "invalid";
    }

    let keys = await fetchJwks(issuer);
    let jwk = keys.find(key => key.kid === header.kid);
    if (!jwk) {
      keys = await fetchJwks(issuer, true);
      jwk = keys.find(key => key.kid === header.kid);
    }
    if (!jwk) return "invalid";

    const verificationKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const validSignature = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      verificationKey,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    return validSignature ? "valid" : "invalid";
  } catch (error) {
    return error?.code === "ACCESS_JWKS_UNAVAILABLE" ? "unavailable" : "invalid";
  }
}
