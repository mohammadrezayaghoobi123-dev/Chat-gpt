const MAX_TOKEN_LENGTH = 16_384;
const MAX_JWKS_BYTES = 65_536;
const MAX_JWKS_KEYS = 32;
const MAX_CLOCK_SKEW_SECONDS = 60;
const ALLOWED_ALGORITHMS = new Set(["RS256", "ES256"]);

function reject() {
  throw new Error("OIDC token rejected.");
}

function nonEmpty(value, maxLength) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    reject();
  }
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  let binary;
  try {
    binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  } catch {
    reject();
  }
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function parseJsonSegment(value) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(value)));
  } catch {
    reject();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject();
  return parsed;
}

function canonicalHttpsUrl(value, label) {
  if (!nonEmpty(value, 2048)) reject();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    reject();
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.toString() !== value
  ) reject();
  return parsed;
}

function validEmail(value) {
  return nonEmpty(value, 254) &&
    !value.includes(" ") &&
    value.split("@").length === 2 &&
    value.indexOf("@") > 0 &&
    value.lastIndexOf(".") > value.indexOf("@") + 1 &&
    !value.endsWith(".");
}

async function loadJwks(jwksUri, fetcher) {
  let response;
  try {
    response = await fetcher(jwksUri, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    reject();
  }
  if (!response || response.status !== 200 || !response.body) reject();
  const contentType = response.headers?.get?.("content-type") || "";
  if (!/^application\\/json(?:\\s*;|$)/i.test(contentType)) reject();
  const declaredLength = response.headers?.get?.("content-length");
  if (declaredLength !== null && declaredLength !== undefined) {
    if (!/^\\d+$/.test(declaredLength) || Number(declaredLength) > MAX_JWKS_BYTES) {
      try { await response.body.cancel(); } catch {}
      reject();
    }
  }

  let bytes;
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) reject();
      totalBytes += value.byteLength;
      if (totalBytes > MAX_JWKS_BYTES) {
        try { await reader.cancel(); } catch {}
        reject();
      }
      chunks.push(value);
    }
  } catch {
    try { await reader.cancel(); } catch {}
    reject();
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (totalBytes === 0) reject();
  bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let document;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    reject();
  }
  if (
    !document ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    !Array.isArray(document.keys) ||
    document.keys.length < 1 ||
    document.keys.length > MAX_JWKS_KEYS
  ) reject();
  return document.keys;
}

function keyMatchesHeader(jwk, header) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return false;
  if (jwk.kid !== header.kid) return false;
  if (jwk.alg !== undefined && jwk.alg !== header.alg) return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  if (jwk.key_ops !== undefined &&
      (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify")) return false;
  if (["d", "p", "q", "dp", "dq", "qi", "oth", "k", "x5u"].some(name =>
    Object.prototype.hasOwnProperty.call(jwk, name)
  )) return false;
  if (header.alg === "RS256") return jwk.kty === "RSA";
  if (header.alg === "ES256") return jwk.kty === "EC" && jwk.crv === "P-256";
  return false;
}

async function verifySignature(header, jwk, signingInput, signature) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) reject();

  let key;
  try {
    if (header.alg === "RS256") {
      key = await subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      return await subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        signature,
        new TextEncoder().encode(signingInput),
      );
    }
    key = await subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      new TextEncoder().encode(signingInput),
    );
  } catch {
    reject();
  }
}

/**
 * Verify a Cloudflare Access for SaaS OIDC ID token.
 *
 * The caller must pass issuer, audience, nonce and JWKS URI obtained from the
 * configured Access SaaS application. This function never trusts decoded
 * claims until the signature and all protocol claims have been verified.
 */
export async function verifyAccessIdToken({
  idToken,
  issuer,
  audience,
  nonce,
  jwksUri,
  fetcher = globalThis.fetch,
  nowMs = Date.now(),
  clockSkewSeconds = MAX_CLOCK_SKEW_SECONDS,
} = {}) {
  try {
    const issuerUrl = canonicalHttpsUrl(issuer, "issuer");
    const jwksUrl = canonicalHttpsUrl(jwksUri, "jwksUri");
    if (jwksUrl.origin !== issuerUrl.origin) reject();
    if (!nonEmpty(audience, 256) || !nonEmpty(nonce, 512)) reject();
    if (typeof fetcher !== "function") reject();
    if (!Number.isSafeInteger(nowMs) || nowMs < 1) reject();
    if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 0 ||
        clockSkewSeconds > MAX_CLOCK_SKEW_SECONDS) reject();
    if (typeof idToken !== "string" || idToken.length < 1 || idToken.length > MAX_TOKEN_LENGTH) reject();

    const parts = idToken.split(".");
    if (parts.length !== 3) reject();
    const header = parseJsonSegment(parts[0]);
    const claims = parseJsonSegment(parts[1]);
    if (
      header.typ !== undefined && header.typ !== "JWT" ||
      !ALLOWED_ALGORITHMS.has(header.alg) ||
      !nonEmpty(header.kid, 128) ||
      ["jku", "x5u", "crit", "b64", "zip"].some(name =>
        Object.prototype.hasOwnProperty.call(header, name)
      )
    ) reject();

    const signature = decodeBase64Url(parts[2]);
    const signingInput = parts[0] + "." + parts[1];
    const keys = await loadJwks(jwksUri, fetcher);
    const matchingKeys = keys.filter(candidate => keyMatchesHeader(candidate, header));
    if (matchingKeys.length !== 1) reject();
    const jwk = matchingKeys[0];
    if (!await verifySignature(header, jwk, signingInput, signature)) reject();

    const nowSeconds = Math.floor(nowMs / 1000);
    const audienceClaimValid =
      typeof claims.aud === "string"
        ? claims.aud === audience
        : Array.isArray(claims.aud) &&
          claims.aud.length > 0 &&
          claims.aud.every(value => nonEmpty(value, 256)) &&
          claims.aud.includes(audience);
    const multipleAudiences = Array.isArray(claims.aud) && claims.aud.length > 1;
    if (
      claims.iss !== issuer ||
      !audienceClaimValid ||
      (multipleAudiences && claims.azp !== audience) ||
      (claims.azp !== undefined && claims.azp !== audience) ||
      claims.nonce !== nonce ||
      !nonEmpty(claims.sub, 256) ||
      !Number.isSafeInteger(claims.exp) ||
      !Number.isSafeInteger(claims.iat) ||
      claims.exp <= nowSeconds - clockSkewSeconds ||
      claims.iat > nowSeconds + clockSkewSeconds ||
      claims.iat < nowSeconds - 86_400 - clockSkewSeconds ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > 86_400 ||
      claims.nbf !== undefined && (
        !Number.isSafeInteger(claims.nbf) ||
        claims.nbf > nowSeconds + clockSkewSeconds
      )
    ) reject();

    // Email claims are profile metadata, never identity or authorization keys.
    // Keep only a syntactically valid email; expose email_verified only when it is
    // a boolean. Missing or malformed optional metadata does not invalidate issuer+subject.
    const identity = {
      authenticated: true,
      issuer,
      subject: claims.sub,
    };
    if (validEmail(claims.email)) {
      identity.email = claims.email;
      if (typeof claims.email_verified === "boolean") {
        identity.emailVerified = claims.email_verified;
      }
    }
    return Object.freeze(identity);
  } catch {
    reject();
  }
}
