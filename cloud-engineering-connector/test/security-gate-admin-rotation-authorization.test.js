import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateTrustBundle } from "../security-gate-trust-bundle.js";
import { validateRotationStatement } from "../security-gate-rotation-statement.js";
import { deriveRotationRequestId, parseAdminRotationAuthorizationJson, verifyAdminRotationAuthorization, verifyWitnessHead, isVerifiedAdminRotationAuthorization } from "../security-gate-admin-rotation-authorization.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-r3-pinned-admin-authorization-v1-vectors.json", import.meta.url), "utf8"));
const r2Fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-rotation-statement-v1-vectors.json", import.meta.url), "utf8"));
const encode = value => Buffer.from(value).toString("base64url");
const canonical = value => {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
function pair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey: keys.privateKey,
    publicRaw: new Uint8Array(keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32)),
  };
}
async function context() {
  const bundleSigner = pair(), oldRoot = pair(), newRoot = pair(), admin = pair();
  const bundle = {
    bundle_id: "mbreg1-test-bundle", version: 1, protocol: "MBREG1",
    registry_id: "registry-a", trust_domain: "security-gate",
    keys: [
      { key_id: "root-old", algorithm: "Ed25519", public_key: encode(oldRoot.publicRaw), status: "ACTIVE" },
      { key_id: "root-new", algorithm: "Ed25519", public_key: encode(newRoot.publicRaw), status: "PREAUTHORIZED" },
    ],
  };
  const bundleMessage = Buffer.concat([Buffer.from("MBREG1-TRUST-BUNDLE-v1\0"), Buffer.from(canonical(bundle))]);
  const validated = await validateTrustBundle({
    bundle, signer_key_id: "bundle-authority-1", signature: encode(sign(null, bundleMessage, bundleSigner.privateKey)),
  }, {
    protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate",
    pinnedSignerKeyId: "bundle-authority-1", pinnedSignerPublicKey: bundleSigner.publicRaw, minimumVersion: 1,
  }, { requirePreauthorizedKeyId: "root-new" });
  const statement = {
    ...r2Fixture.statement, protocol: validated.protocol, registry_id: validated.registryId,
    trust_domain: validated.trustDomain, bundle_id: validated.bundleId,
    bundle_version: validated.version, bundle_digest: validated.digest,
  };
  const statementMessage = Buffer.concat([
    Buffer.from("MBREG1-ROOT-ROTATION-STATEMENT-v1\0"), Buffer.from(canonical(statement)),
  ]);
  const signedStatement = {
    statement,
    signatures: {
      old_root: { key_id: "root-old", signature: encode(sign(null, statementMessage, oldRoot.privateKey)) },
      new_root: { key_id: "root-new", signature: encode(sign(null, statementMessage, newRoot.privateKey)) },
    },
  };
  const policy = {
    policyId: "admin-policy-v1", adminKeyId: "rotation-admin-1",
    publicKeyBytes: admin.publicRaw, protocol: "MBREG1", registryId: "registry-a",
    trustDomain: "security-gate", enabled: true, revoked: false,
  };
  const rawWitness = { protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate", revision: 10, sequence: 10, checkpointDigest: "c".repeat(64), rootKeyId: "root-old", payloadDigest: "d".repeat(64), testSignatureValid: true };
  const witness = await verifyWitnessHead(rawWitness, validated, async bytes => JSON.parse(new TextDecoder().decode(bytes)).testSignatureValid === true);
  const rotation = await validateRotationStatement(signedStatement, validated);
  const intent = {
    version: 1, protocol: "MBREG1", registry_id: "registry-a", trust_domain: "security-gate",
    policy_id: "admin-policy-v1", admin_key_id: "rotation-admin-1",
    old_root_key_id: "root-old", new_root_key_id: "root-new", activation_revision: 12,
    bundle_digest: validated.digest, rotation_statement_digest: rotation.statementDigest,
    expected_previous_checkpoint_digest: witness.checkpointDigest,
  };
  const requestId = await deriveRotationRequestId(intent);
  const authorization = { ...intent, request_id: requestId };
  const authMessage = Buffer.concat([
    Buffer.from("MBREG1-ROOT-ROTATION-ADMIN-AUTH-v1\0"), Buffer.from(canonical(authorization)),
  ]);
  const signedAuthorization = { authorization, signature: encode(sign(null, authMessage, admin.privateKey)) };
  return { validated, signedStatement, policy, witness, signedAuthorization, intent, admin };
}

test("shared R3 fixture canonical intent and request ID are literal", async () => {
  assert.equal(canonical(fixture.intent), fixture.expected.canonical_intent);
  assert.equal(await deriveRotationRequestId(fixture.intent), fixture.expected.request_id);
});

test("snapshots the pinned admin key before asynchronous verification", async () => {
  const ctx = await context();
  const operation = verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness, ctx.signedAuthorization
  );
  ctx.policy.publicKeyBytes.fill(0);
  const result = await operation;
  assert.equal(result.adminKeyId, "rotation-admin-1");
});

test("snapshots Witness checkpoint bytes before asynchronous verification", async () => {
  const ctx = await context();
  const raw = { protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate", revision: 10, sequence: 10, checkpointDigest: "c".repeat(64), rootKeyId: "root-old", payloadDigest: "d".repeat(64), testSignatureValid: true };
  const headPromise = verifyWitnessHead(raw, ctx.validated, async bytes => {
    raw.revision = 99;
    return JSON.parse(new TextDecoder().decode(bytes)).revision === 10;
  });
  const head = await headPromise;
  assert.equal(head.revision, 10);
});

test("accepts pinned admin signature and returns proof only", async () => {
  const ctx = await context();
  const result = await verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness, ctx.signedAuthorization
  );
  assert.equal(result.requestId, ctx.signedAuthorization.authorization.request_id);
  assert.equal(result.activationRevision, 12);
  assert.equal(result.adminKeyId, "rotation-admin-1");
  assert.equal(result.authorizationDigest.length, 64);
  assert.ok(Object.isFrozen(result));
  assert.equal(isVerifiedAdminRotationAuthorization(result), true);
  assert.equal(isVerifiedAdminRotationAuthorization({ ...result }), false);
});

test("rejects invalid administrative signature", async () => {
  const ctx = await context();
  ctx.signedAuthorization.signature = encode(sign(null, Buffer.from("wrong"), ctx.admin.privateKey));
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness, ctx.signedAuthorization
  ), /signature/);
});

test("rejects revoked admin key", async () => {
  const ctx = await context();
  const policy = { ...ctx.policy, revoked: true };
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, policy, ctx.witness, ctx.signedAuthorization
  ), /disabled or revoked/);
});

test("rejects wrong policy scope", async () => {
  const ctx = await context();
  const policy = { ...ctx.policy, trustDomain: "other-domain" };
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, policy, ctx.witness, ctx.signedAuthorization
  ), /scope/);
});

test("rejects activation revision at or below Witness floor", async () => {
  const ctx = await context();
  ctx.signedAuthorization.authorization.activation_revision = 10;
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness, ctx.signedAuthorization
  ), /greater than/);
});

test("rejects malformed Unicode in canonical intent", async () => {
  const ctx = await context();
  await assert.rejects(deriveRotationRequestId({ ...ctx.intent, registry_id: "\ud800" }), /malformed Unicode/);
});

test("request ID is deterministic and changes with intent", async () => {
  const ctx = await context();
  const first = await deriveRotationRequestId(ctx.intent);
  assert.equal(first, await deriveRotationRequestId({ ...ctx.intent }));
  assert.notEqual(first, await deriveRotationRequestId({ ...ctx.intent, activation_revision: 13 }));
  const originalSignature = ctx.signedAuthorization.signature;
  ctx.signedAuthorization.signature = encode(sign(null, Buffer.from("signature-not-bound-into-request-id"), ctx.admin.privateKey));
  assert.notEqual(originalSignature, ctx.signedAuthorization.signature);
  assert.equal(first, await deriveRotationRequestId(ctx.intent));
});

test("rejects old-root mismatch with verified Witness head", async () => {
  const ctx = await context();
  const raw = { protocol: "MBREG1", registryId: "registry-a", trustDomain: "security-gate", revision: 10, sequence: 10, checkpointDigest: "c".repeat(64), rootKeyId: "different-root", payloadDigest: "d".repeat(64), testSignatureValid: true };
  const mismatched = await verifyWitnessHead(raw, ctx.validated, async bytes => JSON.parse(new TextDecoder().decode(bytes)).testSignatureValid === true);
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, mismatched, ctx.signedAuthorization
  ), /active Witness checkpoint root key/);
});

test("rejects unbranded Witness head objects", async () => {
  const ctx = await context();
  const forged = { ...ctx.witness };
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, forged, ctx.signedAuthorization
  ), /process-verified Witness head/);
});

test("rejects boolean authorization version", async () => {
  const ctx = await context();
  ctx.signedAuthorization.authorization.version = true;
  await assert.rejects(verifyAdminRotationAuthorization(
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness, ctx.signedAuthorization
  ), /fields do not match/);
});

test("raw JSON boundary rejects duplicate members", async () => {
  const ctx = await context();
  await assert.rejects(parseAdminRotationAuthorizationJson(
    '{"authorization":{},"authorization":{},"signature":"x"}',
    ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness
  ), /duplicate JSON object member/);
});

test("raw JSON boundary rejects malformed UTF-8", async () => {
  const ctx = await context();
  await assert.rejects(parseAdminRotationAuthorizationJson(
    new Uint8Array([0xff]), ctx.signedStatement, ctx.validated, ctx.policy, ctx.witness
  ), /UTF-8/);
});
