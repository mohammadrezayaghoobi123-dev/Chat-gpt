import { ReplayRegistry, handleReplayRegistryConsume } from "./replay-registry.js";

export { ReplayRegistry };

const ENDPOINT_PATH = "/internal/replay-registry/consume";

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
    if (url.pathname !== ENDPOINT_PATH) return json({ error: "Not found." }, 404);
    return handleReplayRegistryConsume(request, env, json);
  }
};
