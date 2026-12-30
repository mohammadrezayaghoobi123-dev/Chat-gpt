import assert from "node:assert/strict";
import test from "node:test";

const anchorModule = await import("./fakes/memory-anchor.js").catch(() => ({}));

test("Memory Anchor exposes the provider-neutral append-only port", () => {
  assert.equal(typeof anchorModule.createMemoryAnchor, "function");
  const anchor = anchorModule.createMemoryAnchor({
    verifyEvent: async () => true
  });
  assert.equal(typeof anchor.append, "function");
  assert.equal(typeof anchor.lookup, "function");
  assert.equal(typeof anchor.getHead, "function");
  assert.equal(typeof anchor.readEvents, "function");
});
