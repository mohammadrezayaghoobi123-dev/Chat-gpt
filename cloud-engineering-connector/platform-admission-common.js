const SECURITY_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export function jsonError(status, code, message) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: SECURITY_HEADERS,
  });
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(
    atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)),
    character => character.charCodeAt(0),
  );
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    bytes.fill(0);
    throw new TypeError("Invalid decoded length.");
  }
  return bytes;
}

export function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function readJsonLimited(request, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("A positive JSON request limit is required.");
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number(contentLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
      throw Object.assign(new Error("Request too large."), { status: 413 });
    }
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw Object.assign(new Error("Request too large."), { status: 413 });
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON."), { status: 400 });
  }
  if (!isRecord(body)) {
    throw Object.assign(new Error("A JSON object is required."), { status: 400 });
  }
  return body;
}

export async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  ));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}
