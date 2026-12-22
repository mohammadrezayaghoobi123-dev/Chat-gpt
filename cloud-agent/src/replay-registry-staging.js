import { ReplayRegistry, replayRegistryObjectName, validateReplayPayload } from "./replay-registry.js";
import { readTextBounded } from "./core.js";

// Isolated staging entrypoint. The ReplayRegistry Durable Object implementation
// is imported unchanged from the feature branch; this wrapper exposes only the
// authenticated consume endpoint and does not expose the Cloud Agent UI/API.
export { ReplayRegistry };

const ENDPOINT_PATH = "/internal/replay-registry/consume";
const MAX_BODY_BYTES = 4_096;

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      ...headers
    }
  });
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeHexEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function consume(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { allow: "POST" });
  }

  const configuredSecret = env.REPLAY_REGISTRY_AUTH_TOKEN;
  if (typeof configuredSecret !== "string" ||
      configuredSecret.length < 32 || configuredSecret.length > 512) {
    return json({ error: "Replay registry authentication is unavailable." }, 503);
  }

  const authorization = request.headers.get("authorization") || "";
  const match = /^Bearer ([^ ]+)$/.exec(authorization);
  if (!match || match[1].length !== configuredSecret.length) {
    return json({ error: "Unauthorized." }, 401, { "www-authenticate": "Bearer" });
  }

  const [suppliedHash, expectedHash] = await Promise.all([
    sha256Hex(match[1]),
    sha256Hex(configuredSecret)
  ]);
  if (!constantTimeHexEqual(suppliedHash, expectedHash)) {
    return json({ error: "Unauthorized." }, 401, { "www-authenticate": "Bearer" });
  }

  let payload;
  try {
    const bodyText = await readTextBounded(
      request.body,
      request.headers.get("content-length"),
      MAX_BODY_BYTES
    );
    payload = validateReplayPayload(JSON.parse(bodyText));
  } catch {
    return json({ error: "Invalid replay registry request." }, 400);
  }
  if (!payload) return json({ error: "Invalid replay registry identity or digest." }, 400);

  if (!env.REPLAY_REGISTRY ||
      typeof env.REPLAY_REGISTRY.idFromName !== "function" ||
      typeof env.REPLAY_REGISTRY.get !== "function") {
    return json({ error: "Replay registry storage is unavailable." }, 503);
  }

  try {
    const objectName = await replayRegistryObjectName(payload);
    const stub = env.REPLAY_REGISTRY.get(env.REPLAY_REGISTRY.idFromName(objectName));
    const response = await stub.fetch(new Request("https://replay-registry.internal/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }));
    if (![201, 409].includes(response.status)) {
      return json({ error: "Replay registry transaction failed closed." }, 503);
    }
    const result = await response.json();
    if (!result || !["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"].includes(result.status)) {
      return json({ error: "Replay registry returned an invalid response." }, 503);
    }
    return json(result, response.status);
  } catch {
    return json({ error: "Replay registry is unavailable; consumption was not confirmed." }, 503);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== ENDPOINT_PATH) return json({ error: "Not found." }, 404);
    return consume(request, env);
  }
};
