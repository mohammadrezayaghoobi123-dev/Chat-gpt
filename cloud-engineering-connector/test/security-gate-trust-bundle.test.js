import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseSignedTrustBundleJson, validateTrustBundle } from "../security-gate-trust-bundle.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-root-key-rotation-v1-vectors.json", import.meta.url), "utf8"));
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicRaw = new Uint8Array(publicKey.export({format:"der",type:"spki"}).subarray(-32));
const encode = value => Buffer.from(value).toString("base64url");
const decode = value => Buffer.from(value, "base64url");

function canonical(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}
function signed(bundle = structuredClone(fixture.bundle)) {
  const message = Buffer.concat([Buffer.from("MBREG1-TRUST-BUNDLE-v1\0"), Buffer.from(canonical(bundle))]);
  return { bundle, signer_key_id:"bundle-authority-1", signature:encode(sign(null, message, privateKey)) };
}
function policy(overrides = {}) {
  return { protocol:"MBREG1", registryId:"registry-a", trustDomain:"security-gate",
    pinnedSignerKeyId:"bundle-authority-1", pinnedSignerPublicKey:publicRaw, minimumVersion:1, ...overrides };
}

test("shared fixture canonical bytes and digest match literal values", async () => {
  const result = await validateTrustBundle(signed(), policy(), {requirePreauthorizedKeyId:"root-new"});
  assert.equal(result.digest, fixture.expected.sha256);
  assert.equal(result.canonicalBundle, fixture.expected.canonical_bundle);
  assert.equal(result.digest, "5c13845dc984e84c25b4bfe3b4860917cfa22b60aa1c864e543e629206ceb493");
});

test("accepts signed bundle and returns immutable preauthorized key", async () => {
  const result = await validateTrustBundle(signed(), policy(), {requirePreauthorizedKeyId:"root-new"});
  assert.equal(result.keys["root-new"].status, "PREAUTHORIZED");
  assert.equal(typeof result.keys["root-new"].publicKeyBase64Url, "string");
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.keys));
});

test("rejects wrong pinned signer", async () => {
  const item = signed(); item.signer_key_id = "attacker";
  await assert.rejects(validateTrustBundle(item, policy(), {requirePreauthorizedKeyId:"root-new"}), /pinned/);
});

test("rejects scope substitution", async () => {
  const bundle = structuredClone(fixture.bundle); bundle.registry_id = "registry-other";
  await assert.rejects(validateTrustBundle(signed(bundle), policy(), {requirePreauthorizedKeyId:"root-new"}), /scope/);
});

test("rejects bundle version rollback", async () => {
  await assert.rejects(validateTrustBundle(signed(), policy({minimumVersion:2}), {requirePreauthorizedKeyId:"root-new"}), /rollback/);
});

test("rejects same-version digest equivocation", async () => {
  await assert.rejects(validateTrustBundle(signed(), policy({currentVersion:1,currentDigest:"0".repeat(64)}), {requirePreauthorizedKeyId:"root-new"}), /different digest/);
});

test("rejects digest pin without its version", async () => {
  await assert.rejects(validateTrustBundle(signed(), policy({currentDigest:"0".repeat(64)}), {requirePreauthorizedKeyId:"root-new"}), /version is required/);
});

test("rejects pinned digest equivocation at a later current version", async () => {
  const bundle = structuredClone(fixture.bundle); bundle.version = 3;
  await assert.rejects(validateTrustBundle(signed(bundle), policy({minimumVersion:1,currentVersion:3,currentDigest:"0".repeat(64)}), {requirePreauthorizedKeyId:"root-new"}), /different digest/);
});

test("rejects uncommitted successor above pinned current version", async () => {
  const bundle = structuredClone(fixture.bundle); bundle.version = 4;
  await assert.rejects(validateTrustBundle(signed(bundle), policy({currentVersion:3,currentDigest:fixture.expected.sha256}), {requirePreauthorizedKeyId:"root-new"}), /atomic advance is required/);
});

test("rejects duplicate public key material under different IDs", async () => {
  const bundle = structuredClone(fixture.bundle);
  bundle.keys[1].public_key = bundle.keys[0].public_key;
  await assert.rejects(validateTrustBundle(signed(bundle), policy(), {requirePreauthorizedKeyId:"root-new"}), /duplicate public key material/);
});

test("treats explicit null current-version pins as an uninitialized bootstrap state", async () => {
  const result = await validateTrustBundle(signed(), policy({currentVersion:null,currentDigest:null}), {requirePreauthorizedKeyId:"root-new"});
  assert.equal(result.digest, fixture.expected.sha256);
});

test("accepts bundle without rotation-specific preauthorization requirement", async () => {
  const result = await validateTrustBundle(signed(), policy(), {rotationRequired:false});
  assert.equal(result.digest, fixture.expected.sha256);
});

test("rotation validation fails closed when preauthorized key ID is omitted", async () => {
  await assert.rejects(validateTrustBundle(signed(), policy()), /required preauthorized key ID/);
});

test("rotation validation rejects non-boolean rotation policy", async () => {
  await assert.rejects(validateTrustBundle(signed(), policy(), {requirePreauthorizedKeyId:"root-new",rotationRequired:1}), /rotationRequired/);
});

test("rejects duplicate key ID", async () => {
  const bundle = structuredClone(fixture.bundle); bundle.keys.push(bundle.keys[0]);
  await assert.rejects(validateTrustBundle(signed(bundle), policy(), {requirePreauthorizedKeyId:"root-new"}), /duplicate/);
});

test("rejects non-preauthorized next key", async () => {
  const bundle = structuredClone(fixture.bundle); bundle.keys[1].status = "ACTIVE";
  await assert.rejects(validateTrustBundle(signed(bundle), policy(), {requirePreauthorizedKeyId:"root-new"}), /preauthorized/);
});

test("rejects invalid signature", async () => {
  const item = signed(), signature = decode(item.signature); signature[0] ^= 1; item.signature = encode(signature);
  await assert.rejects(validateTrustBundle(item, policy(), {requirePreauthorizedKeyId:"root-new"}), /signature/);
});

test("rejects malformed Unicode before canonical signature verification", async () => {
  const bundle = structuredClone(fixture.bundle);
  bundle.bundle_id = "\ud800";
  await assert.rejects(validateTrustBundle(signed(bundle), policy(), {requirePreauthorizedKeyId:"root-new"}), /Unicode/);
});


test("raw JSON boundary rejects malformed Unicode in object member names", async () => {
  const raw = '{"bundle":{"\\ud800":1},"signer_key_id":"bundle-authority-1","signature":"x"}';
  await assert.rejects(parseSignedTrustBundleJson(raw, policy()), /malformed Unicode/);
});

test("raw JSON boundary rejects duplicate root object members", async () => {
  const raw = '{"bundle":{},"bundle":{},"signer_key_id":"x","signature":"x"}';
  await assert.rejects(parseSignedTrustBundleJson(raw, policy(), {requirePreauthorizedKeyId:"root-new"}), /duplicate JSON object member/);
});

test("raw JSON boundary rejects duplicate nested object members", async () => {
  const raw = '{"bundle":{"nested":{"x":1,"x":2}},"signer_key_id":"x","signature":"x"}';
  await assert.rejects(parseSignedTrustBundleJson(raw, policy(), {requirePreauthorizedKeyId:"root-new"}), /duplicate JSON object member/);
});

test("raw JSON boundary rejects oversized input before parsing", async () => {
  await assert.rejects(parseSignedTrustBundleJson(" ".repeat(64 * 1024 + 1), policy()), /byte limit/);
  await assert.rejects(parseSignedTrustBundleJson(new Uint8Array(64 * 1024 + 1), policy()), /byte limit/);
});

test("raw JSON boundary rejects malformed UTF-8 bytes", async () => {
  await assert.rejects(parseSignedTrustBundleJson(new Uint8Array([0xff]), policy()), /UTF-8/);
});

test("raw JSON boundary rejects excessive nesting", async () => {
  const raw = "[".repeat(33) + "0" + "]".repeat(33);
  await assert.rejects(parseSignedTrustBundleJson(raw, policy()), /malformed/);
});

test("raw JSON boundary accepts valid signed UTF-8 payload", async () => {
  const item = signed();
  const raw = JSON.stringify(item);
  const result = await parseSignedTrustBundleJson(new TextEncoder().encode(raw), policy(), {requirePreauthorizedKeyId:"root-new"});
  assert.equal(result.digest, fixture.expected.sha256);
});


test("raw JSON boundary handles escaped delimiters inside strings", async () => {
  const bundle = structuredClone(fixture.bundle);
  bundle.bundle_id = 'bundle-}]-"quoted"\\\\-value';
  const item = signed(bundle);
  const result = await parseSignedTrustBundleJson(JSON.stringify(item), policy(), {requirePreauthorizedKeyId:"root-new"});
  assert.equal(result.bundleId, bundle.bundle_id);
});

test("raw JSON boundary rejects equivalent escaped duplicate member names", async () => {
  const raw = '{"bundle":{"a":1,"\\u0061":2},"signer_key_id":"x","signature":"x"}';
  await assert.rejects(parseSignedTrustBundleJson(raw, policy()), /duplicate JSON object member/);
});


test("raw JSON boundary rejects non-standard non-finite numeric constants", async () => {
  const raw = '{"bundle":{"version":NaN},"signer_key_id":"x","signature":"x"}';
  await assert.rejects(parseSignedTrustBundleJson(raw, policy()), /malformed/);
});
