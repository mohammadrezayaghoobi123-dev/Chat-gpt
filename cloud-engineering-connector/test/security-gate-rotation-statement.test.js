import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateTrustBundle } from "../security-gate-trust-bundle.js";
import { parseSignedRotationStatementJson, validateRotationStatement } from "../security-gate-rotation-statement.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-rotation-statement-v1-vectors.json", import.meta.url), "utf8"));
const encode = value => Buffer.from(value).toString("base64url");
function canonical(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}
function pair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey: keys.privateKey,
    publicRaw: new Uint8Array(keys.publicKey.export({format:"der",type:"spki"}).subarray(-32)),
  };
}
async function validatedBundle() {
  const authority = pair(), oldRoot = pair(), newRoot = pair();
  const bundle = {
    bundle_id: "mbreg1-test-bundle",
    version: 1,
    protocol: "MBREG1",
    registry_id: "registry-a",
    trust_domain: "security-gate",
    keys: [
      {key_id:"root-old",algorithm:"Ed25519",public_key:encode(oldRoot.publicRaw),status:"ACTIVE"},
      {key_id:"root-new",algorithm:"Ed25519",public_key:encode(newRoot.publicRaw),status:"PREAUTHORIZED"},
    ],
  };
  const bundleCanonical = canonical(bundle);
  const bundleMessage = Buffer.concat([Buffer.from("MBREG1-TRUST-BUNDLE-v1\0"), Buffer.from(bundleCanonical)]);
  const signedBundle = {
    bundle, signer_key_id:"bundle-authority-1",
    signature:encode(sign(null, bundleMessage, authority.privateKey)),
  };
  const policy = {
    protocol:"MBREG1",registryId:"registry-a",trustDomain:"security-gate",
    pinnedSignerKeyId:"bundle-authority-1",pinnedSignerPublicKey:authority.publicRaw,minimumVersion:1,
  };
  const validated = await validateTrustBundle(signedBundle, policy, {requirePreauthorizedKeyId:"root-new"});
  return {validated,oldRoot,newRoot};
}
async function signedStatement(bundleContext) {
  const {validated,oldRoot,newRoot}=bundleContext;
  const statement = {
    ...fixture.statement,
    bundle_id:validated.bundleId,
    bundle_version:validated.version,
    bundle_digest:validated.digest,
    protocol:validated.protocol,
    registry_id:validated.registryId,
    trust_domain:validated.trustDomain,
  };
  const message = Buffer.concat([
    Buffer.from("MBREG1-ROOT-ROTATION-STATEMENT-v1\0"),
    Buffer.from(canonical(statement)),
  ]);
  return {
    statement,
    signatures: {
      old_root:{key_id:"root-old",signature:encode(sign(null,message,oldRoot.privateKey))},
      new_root:{key_id:"root-new",signature:encode(sign(null,message,newRoot.privateKey))},
    },
  };
}

test("shared rotation statement fixture canonical bytes and digest are literal", () => {
  const raw = canonical(fixture.statement);
  assert.equal(raw, fixture.expected.canonical_statement);
  assert.equal(requireDigest(raw), fixture.expected.sha256);
});
function requireDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}

test("accepts dual-signed statement and returns proposal only", async () => {
  const context = await validatedBundle();
  const result = await validateRotationStatement(await signedStatement(context), context.validated);
  assert.equal(result.oldRootKeyId,"root-old");
  assert.equal(result.newRootKeyId,"root-new");
  assert.equal(result.bundleDigest,context.validated.digest);
  assert.equal(result.proposedTransition.fromRootKeyId,"root-old");
  assert.equal(result.proposedTransition.toRootKeyId,"root-new");
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.proposedTransition));
});

test("rejects invalid old-root signature", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.signatures.old_root.signature = signedValue.signatures.new_root.signature;
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/old_root.*signature/);
});

test("rejects invalid new-root signature", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.signatures.new_root.signature = signedValue.signatures.old_root.signature;
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/new_root.*signature/);
});

test("rejects statement scope substitution", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.registry_id = "registry-other";
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/registry_id/);
});

test("rejects bundle digest substitution", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.bundle_digest = "0".repeat(64);
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/bundle_digest/);
});

test("rejects identical old and new root key IDs", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.new_root_key_id = "root-old";
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/distinct/);
});

test("rejects signature key ID substitution", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.signatures.new_root.key_id = "root-old";
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/key ID/);
});

test("requires exactly two signature roles", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  delete signedValue.signatures.new_root;
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/exactly old_root and new_root/);
});

test("rejects unknown statement fields", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.activate_now = true;
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/unknown fields/);
});


test("rejects forged validated Trust Bundle object", async () => {
  const context = await validatedBundle();
  const forged = {
    ...context.validated,
    keys: context.validated.keys,
  };
  await assert.rejects(validateRotationStatement(await signedStatement(context), forged), /validated/);
});


test("raw JSON boundary accepts a valid dual-signed rotation statement", async () => {
  const context = await validatedBundle();
  const raw = new TextEncoder().encode(JSON.stringify(await signedStatement(context)));
  const result = await parseSignedRotationStatementJson(raw, context.validated);
  assert.equal(result.oldRootKeyId,"root-old");
  assert.equal(result.newRootKeyId,"root-new");
});

test("raw JSON boundary rejects duplicate root object members", async () => {
  const context = await validatedBundle();
  const raw = '{"statement":{},"statement":{},"signatures":{}}';
  await assert.rejects(parseSignedRotationStatementJson(raw,context.validated),/duplicate JSON object member/);
});

test("raw JSON boundary rejects duplicate nested object members", async () => {
  const context = await validatedBundle();
  const raw = '{"statement":{"nested":{"x":1,"x":2}},"signatures":{}}';
  await assert.rejects(parseSignedRotationStatementJson(raw,context.validated),/duplicate JSON object member/);
});

test("raw JSON boundary rejects malformed UTF-8 bytes", async () => {
  const context = await validatedBundle();
  await assert.rejects(parseSignedRotationStatementJson(new Uint8Array([0xff]),context.validated),/UTF-8/);
});

test("raw JSON boundary rejects oversized input", async () => {
  const context = await validatedBundle();
  await assert.rejects(parseSignedRotationStatementJson(" ".repeat(16 * 1024 + 1),context.validated),/byte limit/);
});

test("raw JSON boundary rejects excessive nesting", async () => {
  const context = await validatedBundle();
  const raw = "[".repeat(33) + "0" + "]".repeat(33);
  await assert.rejects(parseSignedRotationStatementJson(raw,context.validated),/malformed/);
});


test("rejects boolean bundle version instead of integer", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.bundle_version = true;
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/bundle_version/);
});

test("statement ID limit is measured in UTF-8 bytes", async () => {
  const context = await validatedBundle(), signedValue = await signedStatement(context);
  signedValue.statement.statement_id = "😀".repeat(33);
  await assert.rejects(validateRotationStatement(signedValue,context.validated),/ID is malformed/);
});


test("strict parser reports rotation-specific malformed JSON errors", async () => {
  await assert.rejects(
    parseSignedRotationStatementJson("{", null),
    /signed rotation statement JSON is malformed/
  );
});

test("strict parser rejects oversized byte input before UTF-8 decoding", async () => {
  await assert.rejects(
    parseSignedRotationStatementJson(new Uint8Array(16 * 1024 + 1), null),
    /byte limit/
  );
});
