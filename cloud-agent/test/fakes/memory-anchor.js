import { ANCHOR_OUTCOME } from "../../src/replay-witness-contract.js";

export function createMemoryAnchor({ verifyEvent }) {
  if (typeof verifyEvent !== "function") {
    throw new TypeError("Memory Anchor requires an injected test-only verifyEvent callback.");
  }
  const notImplemented = async () => ({ outcome: ANCHOR_OUTCOME.UNAVAILABLE });
  return Object.freeze({
    append: notImplemented,
    lookup: notImplemented,
    getHead: notImplemented,
    readEvents: notImplemented
  });
}
