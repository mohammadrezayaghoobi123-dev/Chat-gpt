const MAX_DISCOVERY_BYTES = 64 * 1024;
const MAX_JWKS_BYTES = 64 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_ID_TOKEN_BYTES = 16 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 60;
const MAX_ID_TOKEN_LIFETIME_SECONDS = 3600;

function reject(code = "OIDC_CONFIGURATION_REJECTED") {
  return Object.assign(new Error("OIDC authentication request rejected."), { code });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function nonEmptyString(value, max = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function parseJsonString(source, index) {
  if (source[index] !== '"') throw reject();
  const start = index++;
  while (index < source.length) {
    const character = source[index];
    if (character === "\\") {
      if (index + 1 >= source.length) throw reject();
      index += 2;
      continue;
    }
    if (character === '"') {
      try {
        return { value: JSON.parse(source.slice(start, index + 1)), next: index + 1 };
      } catch {
        throw reject();
      }
    }
    if (source.charCodeAt(index) < 0x20) throw reject();
    index += 1;
  }
  throw reject();
}

function isJsonWhitespace(character) {
  const code = character.charCodeAt(0);
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipWhitespace(source, index) {
  while (index < source.length && isJsonWhitespace(source[index])) index += 1;
  return index;
}

function scanJsonValue(source, index, depth) {
  if (depth > 32) throw reject();
  index = skipWhitespace(source, index);
  const marker = source[index];
  if (marker === '"') return parseJsonString(source, index).next;
  if (marker === "{") {
    index = skipWhitespace(source, index + 1);
    const names = new Set();
    if (source[index] === "}") return index + 1;
    while (index < source.length) {
      const key = parseJsonString(source, index);
      if (names.has(key.value)) throw reject();
      names.add(key.value);
      index = skipWhitespace(source, key.next);
      if (source[index] !== ":") throw reject();
      index = scanJsonValue(source, index + 1, depth + 1);
      index = skipWhitespace(source, index);
      if (source[index] === "}") return index + 1;
      if (source[index] !== ",") throw reject();
      index = skipWhitespace(source, index + 1);
    }
    throw reject();
  }
  if (marker === "[") {
    index = skipWhitespace(source, index + 1);
    if (source[index] === "]") return index + 1;
    while (index < source.length) {
      index = scanJsonValue(source, index, depth + 1);
      index = skipWhitespace(source, index);
      if (source[index] === "]") return index + 1;
      if (source[index] !== ",") throw reject();
      index = skipWhitespace(source, index + 1);
    }
    throw reject();
  }
  const start = index;
  while (index < source.length && !isJsonWhitespace(source[index]) &&
      source[index] !== "," && source[index] !== "}" && source[index] !== "]") index += 1;
  if (index === start) throw reject();
  return index;
}

function parseJsonWithUniqueKeys(source, maxBytes = MAX_JWKS_BYTES) {
  if (typeof source !== "string" || new TextEncoder().encode(source).byteLength > maxBytes) throw reject();
  const end = scanJsonValue(source, 0, 0);
  if (skipWhitespace(source, end) !== source.length) throw reject();
  try {
    return JSON.parse(source);
  } catch {
    throw reject();
  }
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value, maxBytes = MAX_ID_TOKEN_BYTES) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw reject("OIDC_ID_TOKEN_REJECTED");
  }
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  let binary;
  try {
    binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  } catch {
    throw reject("OIDC_ID_TOKEN_REJECTED");
  }
  if (binary.length > maxBytes) throw reject("OIDC_ID_TOKEN_REJECTED");
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) throw reject("OIDC_ID_TOKEN_REJECTED");
  return bytes;
}

function decodeJsonSegment(value) {
  try {
    return parseJsonWithUniqueKeys(
      new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(value)),
      MAX_ID_TOKEN_BYTES,
    );
  } catch {
    throw reject("OIDC_ID_TOKEN_REJECTED");
  }
}

function canonicalIssuer(value) {
  if (!nonEmptyString(value, 512)) throw reject();
  let parsed;
  try { parsed = new URL(value); } catch { throw reject(); }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.origin === "null") throw reject();
  const canonical = parsed.toString().replace(/\/$/, "");
  if (value !== canonical) throw reject();
  return canonical;
}

function parseAllowedOrigins(value) {
  let list = value;
  if (typeof list === "string") {
    try { list = JSON.parse(list); } catch { throw reject(); }
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) throw reject();
  const origins = new Set();
  for (const item of list) {
    if (typeof item !== "string") throw reject();
    let parsed;
    try { parsed = new URL(item); } catch { throw reject(); }
    if (parsed.protocol !== "https:" || parsed.origin !== item || parsed.pathname !== "/" ||
        parsed.search || parsed.hash || parsed.username || parsed.password) throw reject();
    origins.add(parsed.origin);
  }
  return origins;
}

function endpointUrl(value, allowedOrigins) {
  if (!nonEmptyString(value, 2048)) throw reject();
  let parsed;
  try { parsed = new URL(value); } catch { throw reject(); }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password ||
      parsed.hash || !allowedOrigins.has(parsed.origin)) throw reject();
  return parsed.toString();
}

async function readBoundedResponse(response, maxBytes) {
  if (!response || response.status !== 200 || response.redirected) throw reject();
  const type = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json" && type !== "application/jwk-set+json") throw reject();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw reject();
  if (!response.body) throw reject();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw reject();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true }).decode(bytes), maxBytes);
  } catch {
    throw reject();
  }
}

async function fetchJson(url, { fetchImpl = fetch, maxBytes, headers = {}, method = "GET", body } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { accept: "application/json", ...headers },
      ...(body !== undefined ? { body } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw reject();
  }
  return readBoundedResponse(response, maxBytes);
}

export async function discoverOidcProvider({
  issuer,
  allowedEndpointOrigins,
  fetchImpl = fetch,
} = {}) {
  try {
    const normalizedIssuer = canonicalIssuer(issuer);
    const allowed = parseAllowedOrigins(allowedEndpointOrigins);
    if (!allowed.has(new URL(normalizedIssuer).origin)) throw reject();
    const metadata = await fetchJson(
      normalizedIssuer + "/.well-known/openid-configuration",
      { fetchImpl, maxBytes: MAX_DISCOVERY_BYTES },
    );
    if (!isRecord(metadata) || metadata.issuer !== normalizedIssuer ||
        !Array.isArray(metadata.response_types_supported) ||
        !metadata.response_types_supported.includes("code") ||
        !Array.isArray(metadata.id_token_signing_alg_values_supported) ||
        !metadata.id_token_signing_alg_values_supported.includes("RS256")) throw reject();
    if (metadata.subject_types_supported &&
        (!Array.isArray(metadata.subject_types_supported) || !metadata.subject_types_supported.includes("public"))) {
      throw reject();
    }
    if (metadata.token_endpoint_auth_methods_supported &&
        (!Array.isArray(metadata.token_endpoint_auth_methods_supported) ||
          !metadata.token_endpoint_auth_methods_supported.includes("client_secret_basic"))) {
      throw reject();
    }
    return Object.freeze({
      issuer: normalizedIssuer,
      authorizationEndpoint: endpointUrl(metadata.authorization_endpoint, allowed),
      tokenEndpoint: endpointUrl(metadata.token_endpoint, allowed),
      jwksUri: endpointUrl(metadata.jwks_uri, allowed),
    });
  } catch {
    throw reject("OIDC_DISCOVERY_REJECTED");
  }
}

export async function createOidcTransactionSecrets() {
  const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Object.freeze({ verifier, nonce, challenge: encodeBase64Url(new Uint8Array(digest)) });
}

export function buildOidcAuthorizationUrl({
  metadata,
  clientId,
  redirectUri,
  state,
  nonce,
  challenge,
} = {}) {
  try {
    if (!metadata || typeof metadata.authorizationEndpoint !== "string" ||
        !nonEmptyString(clientId) || !nonEmptyString(state) ||
        !nonEmptyString(nonce) || !nonEmptyString(challenge)) throw reject();
    const redirect = new URL(redirectUri);
    if (redirect.protocol !== "https:" || redirect.username || redirect.password ||
        redirect.hash || redirect.search) throw reject();
    const url = new URL(metadata.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirect.toString());
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  } catch {
    throw reject("OIDC_AUTHORIZATION_REQUEST_REJECTED");
  }
}

function encodeBasicCredentials(clientId, clientSecret) {
  const bytes = new TextEncoder().encode(clientId + ":" + clientSecret);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function exchangeOidcAuthorizationCode({
  code,
  verifier,
  redirectUri,
  clientId,
  clientSecret,
  metadata,
  fetchImpl = fetch,
} = {}) {
  try {
    if (!nonEmptyString(code, 4096) || !nonEmptyString(verifier, 128) || verifier.length < 43 ||
        !nonEmptyString(clientId) || !nonEmptyString(clientSecret, 4096) ||
        !metadata || typeof metadata.tokenEndpoint !== "string") throw reject();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const result = await fetchJson(metadata.tokenEndpoint, {
      fetchImpl,
      maxBytes: MAX_TOKEN_RESPONSE_BYTES,
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Basic " + encodeBasicCredentials(clientId, clientSecret),
      },
      body,
    });
    if (!isRecord(result) || typeof result.id_token !== "string" ||
        Object.prototype.hasOwnProperty.call(result, "error")) throw reject();
    return result.id_token;
  } catch {
    throw reject("OIDC_CODE_EXCHANGE_REJECTED");
  }
}

export async function verifyOidcIdToken({
  idToken,
  issuer,
  clientId,
  nonce,
  jwksUri,
  allowedEndpointOrigins,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  try {
    const normalizedIssuer = canonicalIssuer(issuer);
    const allowed = parseAllowedOrigins(allowedEndpointOrigins);
    const trustedJwksUri = endpointUrl(jwksUri, allowed);
    if (!allowed.has(new URL(normalizedIssuer).origin) ||
        !nonEmptyString(idToken, MAX_ID_TOKEN_BYTES) ||
        !nonEmptyString(clientId) || !nonEmptyString(nonce) ||
        !Number.isSafeInteger(nowMs) || nowMs < 1) throw reject("OIDC_ID_TOKEN_REJECTED");

    const parts = idToken.split(".");
    if (parts.length !== 3) throw reject("OIDC_ID_TOKEN_REJECTED");
    const header = decodeJsonSegment(parts[0]);
    const claims = decodeJsonSegment(parts[1]);
    if (!isRecord(header) || header.alg !== "RS256" ||
        !nonEmptyString(header.kid, 128) ||
        (header.typ !== undefined && header.typ !== "JWT") ||
        Object.keys(header).some(key => !["alg", "kid", "typ"].includes(key))) {
      throw reject("OIDC_ID_TOKEN_REJECTED");
    }

    const jwks = await fetchJson(trustedJwksUri, { fetchImpl, maxBytes: MAX_JWKS_BYTES });
    if (!isRecord(jwks) || !Array.isArray(jwks.keys) || jwks.keys.length < 1 || jwks.keys.length > 100) {
      throw reject("OIDC_ID_TOKEN_REJECTED");
    }
    const matches = jwks.keys.filter(key => key && key.kid === header.kid);
    if (matches.length !== 1) throw reject("OIDC_ID_TOKEN_REJECTED");
    const jwk = matches[0];
    const privateMembers = ["d", "p", "q", "dp", "dq", "qi", "oth"];
    if (!isRecord(jwk) || jwk.kty !== "RSA" ||
        (jwk.alg !== undefined && jwk.alg !== "RS256") ||
        (jwk.use !== undefined && jwk.use !== "sig") ||
        (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes("verify"))) ||
        privateMembers.some(name => Object.prototype.hasOwnProperty.call(jwk, name)) ||
        typeof jwk.n !== "string" || typeof jwk.e !== "string") throw reject("OIDC_ID_TOKEN_REJECTED");
    const modulus = decodeBase64Url(jwk.n, 1024);
    const exponent = decodeBase64Url(jwk.e, 8);
    if (modulus.byteLength < 256 || exponent.length !== 3 ||
        exponent[0] !== 1 || exponent[1] !== 0 || exponent[2] !== 1) {
      throw reject("OIDC_ID_TOKEN_REJECTED");
    }

    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true, key_ops: ["verify"] },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signature = decodeBase64Url(parts[2], 1024);
    const signingInput = parts[0] + "." + parts[1];
    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      signature,
      new TextEncoder().encode(signingInput),
    );
    if (!valid) throw reject("OIDC_ID_TOKEN_REJECTED");

    const audience = claims?.aud;
    const audiences = typeof audience === "string" ? [audience] :
      Array.isArray(audience) && audience.length > 0 && audience.length <= 10 ? audience : [];
    const nowSeconds = Math.floor(nowMs / 1000);
    if (!isRecord(claims) || claims.iss !== normalizedIssuer ||
        !audiences.every(value => typeof value === "string") ||
        new Set(audiences).size !== audiences.length || !audiences.includes(clientId) ||
        (audiences.length > 1 && claims.azp !== clientId) ||
        (claims.azp !== undefined && claims.azp !== clientId) ||
        !nonEmptyString(claims.sub) ||
        claims.nonce !== nonce ||
        !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
        claims.exp <= nowSeconds || claims.iat < 1 || claims.iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS ||
        claims.exp <= claims.iat || claims.exp - claims.iat > MAX_ID_TOKEN_LIFETIME_SECONDS ||
        (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > nowSeconds + MAX_CLOCK_SKEW_SECONDS)) ||
        !nonEmptyString(claims.email, 254) || claims.email.includes(" ") ||
        claims.email.split("@").length !== 2 || claims.email.indexOf("@") <= 0 ||
        claims.email.lastIndexOf(".") <= claims.email.indexOf("@") + 1 ||
        claims.email.endsWith(".") || claims.email_verified !== true) {
      throw reject("OIDC_ID_TOKEN_REJECTED");
    }
    return Object.freeze({
      authenticated: true,
      issuer: normalizedIssuer,
      subject: claims.sub,
      email: claims.email,
      emailVerified: true,
    });
  } catch {
    throw reject("OIDC_ID_TOKEN_REJECTED");
  }
}
