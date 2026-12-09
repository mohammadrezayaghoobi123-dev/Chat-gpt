import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

const token = "shared-mcp-test-token-".padEnd(48, "x");
const request = nameHeader => new Request("https://example.test/mcp", {
  method: "POST",
  headers: {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": nameHeader,
    "cf-connecting-ip": "203.0.113.21",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: "mcp-name-test-1",
    method: "tools/call",
    params: {
      name: "nonexistent-test-tool",
      arguments: {},
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  }),
});
const env = {
  MCP_AUTH_TOKEN: token,
  MCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
};

test("MCP Base64 sentinel decodes the exact Mcp-Name header", async () => {
  const response = await worker.fetch(request("=?base64?bm9uZXhpc3RlbnQtdGVzdC10b29s?="), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.error.code, -32602);
  assert.equal(body.error.message, "Unknown tool: nonexistent-test-tool");
});

test("MCP rejects malformed Base64 sentinel values without regex backtracking", async () => {
  const response = await worker.fetch(request("=?base64?%%%?="), env);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, -32020);
  assert.match(body.error.message, /Base64 sentinel encoding/);
});
