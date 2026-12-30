import { ANCHOR_APPEND_STATUS, WITNESS_APPEND_STATUS, OPERATION_STATUS, FINALIZE_STATUS } from "../../src/replay-registry-protocol.js";
export const TEST_FAULT_POINT = Object.freeze({
  WITNESS_BEFORE_APPEND: "witness.before_append",
  WITNESS_AFTER_APPEND: "witness.after_append",
  WITNESS_AFTER_FINALIZE: "witness.after_finalize",
  ANCHOR_BEFORE_APPEND: "anchor.before_append",
  ANCHOR_AFTER_APPEND: "anchor.after_append"
});
export class SimulatedAuthorityFailure extends Error {
  constructor(point, ambiguous = false) {
    super("Simulated authority failure: " + point);
    this.name = "SimulatedAuthorityFailure"; this.point = point; this.ambiguous = ambiguous;
  }
}
export class InMemoryReplayWitness {
  constructor() { this.statuses = { WITNESS_APPEND_STATUS, OPERATION_STATUS, FINALIZE_STATUS }; }
  injectFault() {}
  async append() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.append"); }
  async getHead() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.getHead"); }
  async getOperation() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.getOperation"); }
  async getIdentityBinding() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.getIdentityBinding"); }
  async finalize() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.finalize"); }
  async readEvents() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayWitness.readEvents"); }
}
export class InMemoryReplayAnchor {
  constructor() { this.statuses = { ANCHOR_APPEND_STATUS }; }
  injectFault() {}
  async append() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayAnchor.append"); }
  async getCheckpoint() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayAnchor.getCheckpoint"); }
  async readEvents() { throw new Error("NOT_IMPLEMENTED: InMemoryReplayAnchor.readEvents"); }
}
