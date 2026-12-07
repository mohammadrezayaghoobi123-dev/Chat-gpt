import test from "node:test";
import assert from "node:assert/strict";

test("TenantRegistry is exported from the Worker entrypoint", async () => {
  const entrypoint = await import("../index.js");
  assert.equal(typeof entrypoint.TenantRegistry, "function");
});
