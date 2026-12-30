import { describe, expect, it } from "vitest";
import {
  createInMemoryReplayAuthorities,
  createReplayAuthorityProtocol
} from "../src/replay-authority.js";

const ZERO_HASH = "0".repeat(64);
const event = {
  schema_version: 1,
  namespace: "tenant-runtime",
  shard_map_version: "replay-registry-v1",
  shard_id: "replay-registry-v1-shard-02",
  epoch: 1,
  sequence: 1,
  previous_event_hash: ZERO_HASH,
  operation_id: "runtime-operation-0001",
  identity: {
    issuer: "https://issuer.example",
    workflow_identity: "https://github.com/acme/repo/.github/workflows/build.yml@refs/heads/main",
    repository_id: 123,
    run_id: 789,
    run_attempt: 1
  },
  record_sha256: "d".repeat(64),
  outcome: "CONSUMED",
  signer_id: "test-witness",
  key_id: "test-key-v1"
};

function harness(options = {}) {
  const authorities = createInMemoryReplayAuthorities({
    signEvent: async ({ event: signedEvent, event_hash }) => ({
      event: signedEvent,
      event_hash: options.wrongEventHash ? ZERO_HASH : event_hash,
      signature: options.invalidSignature ? "invalid" : "test-signature"
    }),
    ...options
  });
  const protocol = createReplayAuthorityProtocol({
    ...authorities,
    verifyEventEnvelope: async envelope => envelope.signature === "test-signature",
    verifyAnchorAttestation: async (attestation, envelope) =>
      attestation.valid === true &&
      attestation.event_hash === envelope.event_hash &&
      attestation.sequence === envelope.event.sequence &&
      attestation.shard_id === envelope.event.shard_id
  });
  return { ...authorities, protocol };
}

describe("Cloudflare Workers runtime: deterministic Replay Authority protocol", () => {
  it("requires a verified Witness event and Anchor attestation before COMMITTED", async () => {
    const { protocol, anchor } = harness();
    const result = await protocol.append(event);
    expect(result.status).toBe("COMMITTED");
    expect(result.outcome).toBe("CONSUMED");
    expect(result.anchor_attestation.event_hash).toBe(result.envelope.event_hash);
    expect(anchor.inspect()).toHaveLength(1);
  });

  it("rejects a signed Witness envelope with a noncanonical event hash", async () => {
    const { protocol, anchor } = harness({ wrongEventHash: true });
    await expect(protocol.append(event)).rejects.toMatchObject({ code: "INVALID_EVENT_HASH" });
    expect(anchor.inspect()).toHaveLength(0);
  });

  it("preserves operation idempotency and first-digest identity uniqueness", async () => {
    const { protocol, witness } = harness();
    const first = await protocol.append(event);
    const retry = await protocol.append(event);
    expect(retry).toEqual(first);
    const replay = await protocol.append({ ...event, operation_id: "runtime-operation-0002" });
    expect(replay.outcome).toBe("REPLAY");
    const conflict = await protocol.append({
      ...event,
      operation_id: "runtime-operation-0003",
      record_sha256: "e".repeat(64)
    });
    expect(conflict.outcome).toBe("IDENTITY_CONFLICT");
    expect(witness.inspect()).toHaveLength(3);
  });

  it("recovers a committed Witness event after its acknowledgment is lost", async () => {
    const { protocol, witness } = harness({ loseFirstWitnessAck: true });
    await expect(protocol.append(event)).rejects.toMatchObject({ code: "WITNESS_ACK_UNKNOWN" });
    const recovered = await protocol.recover(event.operation_id);
    expect(recovered.status).toBe("COMMITTED");
    expect(recovered.outcome).toBe("CONSUMED");
    expect(witness.inspect()).toHaveLength(1);
  });

  it("recovers a retained Anchor event after its acknowledgment is lost", async () => {
    const { protocol, anchor } = harness({ loseFirstAnchorAck: true });
    await expect(protocol.append(event)).rejects.toMatchObject({ code: "ANCHOR_ACK_UNKNOWN" });
    const recovered = await protocol.recover(event.operation_id);
    expect(recovered.status).toBe("COMMITTED");
    expect(anchor.inspect()).toHaveLength(1);
  });

  it("fails closed for unavailable authorities and invalid cryptographic evidence", async () => {
    const witnessDown = harness({ witnessAvailable: false });
    await expect(witnessDown.protocol.append(event)).rejects.toMatchObject({ code: "WITNESS_UNAVAILABLE" });
    const anchorDown = harness({ anchorAvailable: false });
    await expect(anchorDown.protocol.append(event)).rejects.toMatchObject({ code: "ANCHOR_UNAVAILABLE" });
    const invalid = harness({ invalidSignature: true });
    await expect(invalid.protocol.append(event)).rejects.toMatchObject({ code: "INVALID_EVENT_SIGNATURE" });
  });
});
