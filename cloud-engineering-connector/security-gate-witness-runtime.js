export class PinnedHttpsWitnessProofProvider {
  constructor(trustPolicy) { this.trustPolicy = trustPolicy; }
  async readCurrentProof(_scope) { throw new Error("NOT_IMPLEMENTED"); }
}
