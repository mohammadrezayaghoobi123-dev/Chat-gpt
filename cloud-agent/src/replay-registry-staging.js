import { ReplayRegistry, handleReplayRegistryConsume, handleReplayRegistryReceipt } from "./replay-registry.js";

export { ReplayRegistry };

const ENDPOINT_PATHS = new Set([
  "/internal/replay-registry/consume",
  "/internal/replay-registry/receipt"
]);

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!ENDPOINT_PATHS.has(url.pathname)) return json({ error: "Not found." }, 404);
    if (url.pathname === "/internal/replay-registry/receipt") {
      return handleReplayRegistryReceipt(request, env, json);
    }
    return handleReplayRegistryConsume(request, env, json);
  }
};
