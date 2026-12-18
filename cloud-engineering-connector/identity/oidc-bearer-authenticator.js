const MAX_TOKEN_LENGTH = 8192;
const MAX_JWKS_BYTES = 65_536;
const MAX_JWKS_KEYS = 32;
const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LIFETIME_SECONDS = 3600;

function fail() {
  throw new Error("AUTHENTICATION_FAILED");
}

function canonicalHttpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.search && !url.hash &&
      (url.href === value || (url.pathname === "/" && value === url.origin));
  } catch {
    return false;
  }
}

function decodeSegment(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment) || segment.length % 4 === 1) {
    fail();
  }
  let binary;
  try {
    binary = atob(segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - segment.length % 4) % 4));
  } catch {
    fail();
  }
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail();
  }
}

function decodeSignature(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment) || segment.length % 4 === 1) fail();
  let binary;
  try {
    binary = atob(segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - segment.length % 4) % 4));
  } catch {
    fail();
  }
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function readBoundedText(response) {
  const contentLength = response.headers?.get("content-length");
  if (contentLength && /^\\d+$/.test(contentLength) && Number(contentLength) > MAX_JWKS_BYTES) {
    try { await response.body?.cancel(); } catch {}
    fail();
  }

  const reader = response.body?.getReader();
  if (!reader) fail();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) fail();
      total += value.byteLength;
      if (total > MAX_JWKS_BYTES) {
        try { await reader.cancel(); } catch {}
        fail();
      }
      chunks.push(value);
    }
  } catch {
    try { await reader.cancel(); } catch {}
    fail();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail();
  }
}

function validEmail(value) {
  return typeof value === "string" && value.length <= 254 &&
    value.trim() === value && !value.includes(" ") &&
    value.split("@").length === 2 && value.indexOf("@") > 0 &&
    value.lastIndexOf(".") > value.indexOf("@") + 1 && !value.endsWith(".");
}

/**
 * Verify OIDC-issued RS256 access/id tokens as a resource-server credential.
 * The issuer, audience, and JWKS endpoint are pinned by trusted deployment
 * configuration. Token-provided key URLs and algorithm negotiation are rejected.
 */
export function createOidcBearerAuthenticator({
  issuer,
  audience,
  jwksUrl,
  fetchImpl = globalThis.fetch,
  cryptoImpl = globalThis.crypto,
  clock = () => Date.now(),
} = {}) {
  if (
    !canonicalHttpsUrl(issuer) ||
    typeof audience !== "string" || audience.length < 1 || audience.length > 512 ||
    audience.trim() !== audience ||
    !canonicalHttpsUrl(jwksUrl) ||
    typeof fetchImpl !== "function" ||
    !cryptoImpl?.subtle ||
    typeof cryptoImpl.subtle.importKey !== "function" ||
    typeof cryptoImpl.subtle.verify !== "function" ||
    typeof clock !== "function"
  ) {
    throw new Error("OIDC_CONFIGURATION_INVALID");
  }

  return Object.freeze({
    async authenticate(credential) {
      if (
        typeof credential !== "string" ||
        credential.length > MAX_TOKEN_LENGTH + 7 ||
        !credential.startsWith("Bearer ") ||
        credential.length <= 7
      ) fail();

      const token = credential.slice(7);
      if (token.length > MAX_TOKEN_LENGTH) fail();
      const segments = token.split(".");
      if (segments.length !== 3) fail();

      const header = decodeSegment(segments[0]);
      if (
        !header || typeof header !== "object" || Array.isArray(header) ||
        header.alg !== "RS256" ||
        typeof header.kid !== "string" || !header.kid ||
        header.kid.length > 128 ||
        (header.typ !== undefined && header.typ !== "JWT") ||
        Object.hasOwn(header, "jku") ||
        Object.hasOwn(header, "x5u") ||
        Object.hasOwn(header, "crit") ||
        Object.hasOwn(header, "b64")
      ) fail();

      const claims = decodeSegment(segments[1]);
      if (!claims || typeof claims !== "object" || Array.isArray(claims)) fail();

      const nowSeconds = Math.floor(clock() / 1000);
      const audienceMatches =
        claims.aud === audience ||
        (Array.isArray(claims.aud) && claims.aud.length > 0 && claims.aud.includes(audience));
      const multipleAudiences = Array.isArray(claims.aud) && claims.aud.length > 1;
      if (
        !Number.isFinite(nowSeconds) ||
        claims.iss !== issuer ||
        !audienceMatches ||
        (multipleAudiences && claims.azp !== audience) ||
        (claims.azp !== undefined && claims.azp !== audience) ||
        typeof claims.sub !== "string" || !claims.sub ||
        claims.sub.length > 256 || claims.sub.trim() !== claims.sub ||
        !Number.isFinite(claims.iat) ||
        !Number.isFinite(claims.exp) ||
        claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
        claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS ||
        claims.exp <= claims.iat ||
        claims.exp - claims.iat > MAX_TOKEN_LIFETIME_SECONDS ||
        (claims.nbf !== undefined &&
          (!Number.isFinite(claims.nbf) || claims.nbf > nowSeconds + CLOCK_SKEW_SECONDS)) ||
        !validEmail(claims.email) ||
        claims.email_verified !== true
      ) fail();

      let response;
      try {
        response = await fetchImpl(jwksUrl, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          cache: "no-store",
        });
      } catch {
        fail();
      }
      if (!response?.ok || typeof response.text !== "function") fail();

      const jwksText = await readBoundedText(response);

      let jwks;
      try {
        jwks = JSON.parse(jwksText);
      } catch {
        fail();
      }
      if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length > MAX_JWKS_KEYS) fail();

      const candidates = jwks.keys.filter(key =>
        key && typeof key === "object" && !Array.isArray(key) &&
        key.kid === header.kid && key.kty === "RSA" &&
        (key.use === undefined || key.use === "sig") &&
        (key.alg === undefined || key.alg === "RS256") &&
        (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"))) &&
        !["d", "p", "q", "dp", "dq", "qi", "oth"].some(field => Object.hasOwn(key, field)),
      );
      if (candidates.length !== 1) fail();

      let publicKey;
      try {
        publicKey = await cryptoImpl.subtle.importKey(
          "jwk",
          candidates[0],
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
      } catch {
        fail();
      }

      const signingInput = new TextEncoder().encode(segments[0] + "." + segments[1]);
      const signature = decodeSignature(segments[2]);
      let verified = false;
      try {
        verified = await cryptoImpl.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          publicKey,
          signature,
          signingInput,
        );
      } catch {
        fail();
      }
      if (!verified) fail();

      return Object.freeze({
        authenticated: true,
        issuer,
        subject: claims.sub,
        email: claims.email,
        emailVerified: true,
      });
    },
  });
}
