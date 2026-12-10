import { verifyTenantDirectorySignerAssertion } from "../identity/tenant-directory-signer-assertion.js";
import { decodeTaskAdmissionGrantClaims } from "../orchestrator-admission.js";

const MAX_JSON_BYTES = 65_536;
const MAX_MESSAGE_BYTES = 32_768;
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_ADMISSION_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TASK_ADMISSION_KEYSET_MAX_BYTES = 16_384;
const TASK_ADMISSION_MAX_LIFETIME_SECONDS = 300;
const TASK_ADMISSION_MAX_FUTURE_SKEW_SECONDS = 30;
const ENVELOPE_VERSION = 1;
const ED25519 = Object.freeze({ name: "Ed25519" });
const textEncoder = new TextEncoder();

function jsonError(status, code, message) {
  return Response.json({ error: { code, message } }, { status });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIdentifier(value, pattern = TENANT_PATTERN) {
  return typeof value === "string" && pattern.test(value);
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

function base64ToBytes(value, expectedLength = null, maxLength = 65_536) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > Math.ceil(maxLength / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new TypeError("Invalid base64 value.");
  }
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (bytes.length > maxLength || (expectedLength !== null && bytes.length !== expectedLength)) {
    bytes.fill(0);
    throw new TypeError("Invalid base64 byte length.");
  }
  return bytes;
}

async function readJsonLimited(request) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declaredLength = Number(contentLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > MAX_JSON_BYTES) {
      throw Object.assign(new Error("Request body exceeds the allowed size."), { status: 413 });
    }
  }
  if (!request.body) throw Object.assign(new Error("A JSON body is required."), { status: 400 });

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BYTES) {
        await reader.cancel();
        throw Object.assign(new Error("Request body exceeds the allowed size."), { status: 413 });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isRecord(parsed)) throw new TypeError("A JSON object is required.");
    return parsed;
  } catch {
    throw Object.assign(new Error("Request body must be a valid UTF-8 JSON object."), { status: 400 });
  } finally {
    body.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function parseMasterKeyRing(env) {
  const raw = env?.ADMISSION_SIGNER_MASTER_KEYS;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 16_384) {
    throw Object.assign(new Error("Signer key material is unavailable."), { code: "SIGNER_NOT_CONFIGURED" });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Signer key material is malformed."), { code: "SIGNER_NOT_CONFIGURED" });
  }

  if (!isRecord(parsed) || !validIdentifier(parsed.activeKeyId, KEY_ID_PATTERN) || !isRecord(parsed.keys)) {
    throw Object.assign(new Error("Signer key material is malformed."), { code: "SIGNER_NOT_CONFIGURED" });
  }

  const keys = new Map();
  for (const [keyId, encodedKey] of Object.entries(parsed.keys)) {
    if (!validIdentifier(keyId, KEY_ID_PATTERN)) {
      throw Object.assign(new Error("Signer key identifiers are malformed."), { code: "SIGNER_NOT_CONFIGURED" });
    }
    try {
      const keyBytes = base64ToBytes(encodedKey, 32, 32);
      keys.set(keyId, keyBytes);
    } catch {
      for (const keyBytes of keys.values()) keyBytes.fill(0);
      throw Object.assign(new Error("Signer key material is malformed."), { code: "SIGNER_NOT_CONFIGURED" });
    }
  }

  if (!keys.has(parsed.activeKeyId)) {
    for (const keyBytes of keys.values()) keyBytes.fill(0);
    throw Object.assign(new Error("The active signer key is unavailable."), { code: "SIGNER_NOT_CONFIGURED" });
  }

  return { activeKeyId: parsed.activeKeyId, keys };
}

function canonicalJson(value) {
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + JSON.stringify(value[key])).join(",") + "}";
}

async function digestHex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function encodeBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value, expectedLength) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url key material.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value ||
      (expectedLength !== undefined && bytes.byteLength !== expectedLength)) {
    bytes.fill(0);
    throw new TypeError("Invalid base64url key length.");
  }
  return bytes;
}

function parseTaskAdmissionKeyset(env) {
  const raw = env?.ADMISSION_SIGNER_TASK_ADMISSION_KEYSET;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > TASK_ADMISSION_KEYSET_MAX_BYTES) {
    throw Object.assign(new Error("Task Admission signing keys are unavailable."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Task Admission signing keyset is malformed."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }

  if (!isRecord(parsed) ||
      Object.keys(parsed).sort().join(",") !== "activeKeyId,privateKey,publicKeys" ||
      !TASK_ADMISSION_KEY_ID_PATTERN.test(parsed.activeKeyId ?? "") ||
      !isRecord(parsed.privateKey) || !isRecord(parsed.publicKeys)) {
    throw Object.assign(new Error("Task Admission signing keyset is malformed."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }

  const publicEntries = Object.entries(parsed.publicKeys);
  if (publicEntries.length < 1 || publicEntries.length > 4 ||
      !Object.prototype.hasOwnProperty.call(parsed.publicKeys, parsed.activeKeyId)) {
    throw Object.assign(new Error("Task Admission public key ring is malformed."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }

  for (const [keyId, jwk] of publicEntries) {
    if (!TASK_ADMISSION_KEY_ID_PATTERN.test(keyId) || !isRecord(jwk) ||
        Object.keys(jwk).sort().join(",") !== "crv,kty,x" ||
        jwk.kty !== "OKP" || jwk.crv !== "Ed25519") {
      throw Object.assign(new Error("Task Admission public key is malformed."), {
        code: "SIGNER_NOT_CONFIGURED",
      });
    }
    decodeBase64Url(jwk.x, 32).fill(0);
  }

  const privateJwk = parsed.privateKey;
  if (Object.keys(privateJwk).sort().join(",") !== "crv,d,kty,x" ||
      privateJwk.kty !== "OKP" || privateJwk.crv !== "Ed25519") {
    throw Object.assign(new Error("Task Admission private key is malformed."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }
  decodeBase64Url(privateJwk.x, 32).fill(0);
  decodeBase64Url(privateJwk.d, 32).fill(0);
  if (privateJwk.x !== parsed.publicKeys[parsed.activeKeyId].x) {
    throw Object.assign(new Error("Task Admission active public and private keys do not match."), {
      code: "SIGNER_NOT_CONFIGURED",
    });
  }

  return {
    activeKeyId: parsed.activeKeyId,
    privateKey: { kty: "OKP", crv: "Ed25519", x: privateJwk.x, d: privateJwk.d },
    publicKeys: Object.fromEntries(publicEntries.map(([keyId, jwk]) => [
      keyId,
      { kty: "OKP", crv: "Ed25519", x: jwk.x },
    ])),
  };
}

async function taskAdmissionPublicKeys(env) {
  let keyset;
  try {
    keyset = parseTaskAdmissionKeyset(env);
    for (const [keyId, jwk] of Object.entries(keyset.publicKeys)) {
      const publicKey = await crypto.subtle.importKey(
        "jwk", { ...jwk, ext: false, key_ops: ["verify"] }, ED25519, false, ["verify"],
      );
      if (!publicKey) throw new TypeError("Task Admission public key import failed.");
    }
  } catch {
    return jsonError(503, "SIGNER_NOT_CONFIGURED", "Task Admission public verification keys are unavailable.");
  }
  return Response.json(keyset.publicKeys, {
    headers: {
      "cache-control": "no-store",
      "x-task-admission-active-kid": keyset.activeKeyId,
    },
  });
}

async function signTaskAdmissionGrant(env, body) {
  const allowedFields = [
    "assertion", "keyId", "messageDigest", "projectId", "requestDigest",
    "signingInput", "taskId", "tenantId",
  ];
  if (!isRecord(body) ||
      Object.keys(body).sort().join(",") !== allowedFields.join(",")) {
    return jsonError(400, "TASK_ADMISSION_REQUEST_INVALID", "The Task Admission signing request fields are invalid.");
  }

  const { tenantId, projectId, taskId, keyId, requestDigest, messageDigest, signingInput } = body;
  if (!validIdentifier(tenantId) || !validIdentifier(projectId) || !validIdentifier(taskId) ||
      !TASK_ADMISSION_KEY_ID_PATTERN.test(keyId ?? "") ||
      typeof signingInput !== "string" || signingInput.length > MAX_MESSAGE_BYTES ||
      typeof requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(requestDigest) ||
      typeof messageDigest !== "string" || !/^[a-f0-9]{64}$/.test(messageDigest)) {
    return jsonError(400, "TASK_ADMISSION_REQUEST_INVALID", "The Task Admission signing request scope is invalid.");
  }

  const segments = signingInput.split(".");
  if (segments.length !== 3 || segments[0] !== "ad1" || segments[1] !== keyId) {
    return jsonError(400, "TASK_ADMISSION_REQUEST_INVALID", "The signing input is not a canonical Task Admission message.");
  }

  let decoded;
  try {
    decoded = decodeTaskAdmissionGrantClaims(signingInput + ".AA");
  } catch {
    return jsonError(400, "TASK_ADMISSION_REQUEST_INVALID", "The Task Admission claims are invalid.");
  }
  const claims = decoded.claims;
  if (decoded.keyId !== keyId || claims.tenantId !== tenantId ||
      claims.projectId !== projectId || claims.taskId !== taskId) {
    return jsonError(400, "TASK_ADMISSION_SCOPE_MISMATCH", "The signing input does not match the requested tenant, project, task, and key.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat < 1 || claims.exp <= nowSeconds ||
      claims.iat > nowSeconds + TASK_ADMISSION_MAX_FUTURE_SKEW_SECONDS ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > TASK_ADMISSION_MAX_LIFETIME_SECONDS) {
    return jsonError(400, "TASK_ADMISSION_TIME_INVALID", "The Task Admission grant is expired or outside the permitted issuance window.");
  }

  let actualRequestDigest;
  let actualMessageDigest;
  try {
    actualRequestDigest = await digestHex(textEncoder.encode(canonicalJson(claims)));
    actualMessageDigest = await digestHex(textEncoder.encode(signingInput));
  } catch {
    return jsonError(400, "TASK_ADMISSION_REQUEST_INVALID", "The Task Admission digests could not be calculated.");
  }
  if (actualRequestDigest !== requestDigest || actualMessageDigest !== messageDigest) {
    return jsonError(400, "TASK_ADMISSION_DIGEST_MISMATCH", "The Task Admission claims or signing message digest does not match.");
  }

  try {
    await verifyTenantDirectorySignerAssertion(
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS,
      body.assertion,
      {
        operation: "signTaskAdmissionGrant",
        tenantId,
        keyId,
        projectId,
        taskId,
        startReservationId: null,
        leaseRenewalReservationId: null,
        requestDigest,
        messageDigest,
        nowMs: Date.now(),
      },
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY,
    );
  } catch {
    return jsonError(401, "SIGNER_CALLER_UNAUTHENTICATED", "A valid TenantDirectory Task Admission signing assertion is required.");
  }

  let keyset;
  try {
    keyset = parseTaskAdmissionKeyset(env);
  } catch {
    return jsonError(503, "SIGNER_NOT_CONFIGURED", "Task Admission signing keys are unavailable.");
  }
  if (keyset.activeKeyId !== keyId) {
    return jsonError(409, "TASK_ADMISSION_KEY_NOT_ACTIVE", "The requested Task Admission key is not the active signing key.");
  }

  let signatureBytes;
  try {
    const privateKey = await crypto.subtle.importKey(
      "jwk", { ...keyset.privateKey, ext: false, key_ops: ["sign"] },
      ED25519, false, ["sign"],
    );
    signatureBytes = new Uint8Array(await crypto.subtle.sign(
      ED25519, privateKey, textEncoder.encode(signingInput),
    ));
    const publicKey = await crypto.subtle.importKey(
      "jwk", { ...keyset.publicKeys[keyId], ext: false, key_ops: ["verify"] },
      ED25519, false, ["verify"],
    );
    const matched = await crypto.subtle.verify(
      ED25519, publicKey, signatureBytes, textEncoder.encode(signingInput),
    );
    if (!matched) throw new TypeError("Task Admission signing key pair mismatch.");
    return Response.json({
      keyId,
      algorithm: "Ed25519",
      signature: encodeBase64Url(signatureBytes),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch {
    return jsonError(503, "SIGNER_UNAVAILABLE", "Task Admission signing could not be completed safely.");
  } finally {
    signatureBytes?.fill(0);
  }
}

function envelopeAssociatedData(envelope) {
  return textEncoder.encode(JSON.stringify({
    version: ENVELOPE_VERSION,
    tenantId: envelope.tenantId,
    keyId: envelope.keyId,
    wrappingKeyId: envelope.wrappingKeyId,
    publicKey: envelope.publicKey,
    kdfSalt: envelope.kdfSalt,
  }));
}

function wrappingKeyInfo(envelope) {
  return textEncoder.encode(
    "master-brain/admission-private-key-wrap/v1/" +
    envelope.tenantId + "/" + envelope.keyId + "/" + envelope.wrappingKeyId,
  );
}

async function deriveWrappingKey(masterKeyBytes, envelope, usages) {
  const kdfSalt = base64ToBytes(envelope.kdfSalt, 32, 32);
  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      masterKeyBytes,
      "HKDF",
      false,
      ["deriveKey"],
    );
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: kdfSalt,
        info: wrappingKeyInfo(envelope),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      usages,
    );
  } finally {
    kdfSalt.fill(0);
  }
}

async function createTenantKey(env, body) {
  const tenantId = body.tenantId;
  const keyId = body.keyId ?? crypto.randomUUID();
  if (!validIdentifier(tenantId)) {
    return jsonError(400, "INVALID_TENANT_ID", "A valid tenant identifier is required.");
  }
  if (!validIdentifier(keyId, KEY_ID_PATTERN)) {
    return jsonError(400, "INVALID_KEY_ID", "A valid signing key identifier is required.");
  }

  try {
    await verifyTenantDirectorySignerAssertion(
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS,
      body.assertion,
      {
        operation: "provisionExecutionKey",
        tenantId,
        keyId,
        projectId: null,
        taskId: null,
        startReservationId: null,
        requestDigest: null,
        messageDigest: null,
        nowMs: Date.now(),
      },
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY,
    );
  } catch {
    return jsonError(401, "SIGNER_CALLER_UNAUTHENTICATED", "A valid TenantDirectory key-provisioning assertion is required.");
  }

  const ring = parseMasterKeyRing(env);
  let privateKeyBytes;
  try {
    const keyPair = await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"]);
    privateKeyBytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    const envelope = {
      version: ENVELOPE_VERSION,
      tenantId,
      keyId,
      wrappingKeyId: ring.activeKeyId,
      publicKey: bytesToBase64(publicKeyBytes),
      kdfSalt: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
    };
    const wrappingKeyBytes = ring.keys.get(ring.activeKeyId);
    const wrappingKey = await deriveWrappingKey(wrappingKeyBytes, envelope, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wrappedPrivateKey = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: envelopeAssociatedData(envelope),
        tagLength: 128,
      },
      wrappingKey,
      privateKeyBytes,
    );
    publicKeyBytes.fill(0);
    return Response.json({
      ...envelope,
      iv: bytesToBase64(iv),
      wrappedPrivateKey: bytesToBase64(new Uint8Array(wrappedPrivateKey)),
    }, { status: 201 });
  } finally {
    if (privateKeyBytes) privateKeyBytes.fill(0);
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
  }
}

function validateEnvelope(body) {
  if (
    body.version !== ENVELOPE_VERSION ||
    !validIdentifier(body.tenantId) ||
    !validIdentifier(body.keyId, KEY_ID_PATTERN) ||
    !validIdentifier(body.wrappingKeyId, KEY_ID_PATTERN) ||
    typeof body.publicKey !== "string" ||
    typeof body.kdfSalt !== "string" ||
    typeof body.iv !== "string" ||
    typeof body.wrappedPrivateKey !== "string"
  ) {
    throw new TypeError("Invalid signing key envelope.");
  }
  const publicKey = base64ToBytes(body.publicKey, 32, 32);
  publicKey.fill(0);
  const kdfSalt = base64ToBytes(body.kdfSalt, 32, 32);
  kdfSalt.fill(0);
  const iv = base64ToBytes(body.iv, 12, 12);
  iv.fill(0);
  base64ToBytes(body.wrappedPrivateKey, null, 4_096).fill(0);
}

async function rewrapTenantKey(env, body) {
  const envelope = body.envelope;
  try {
    if (!isRecord(envelope)) throw new TypeError("Invalid envelope.");
    validateEnvelope(envelope);
  } catch {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope is invalid.");
  }
  if (body.tenantId !== envelope.tenantId || body.keyId !== envelope.keyId ||
      !validIdentifier(body.tenantId) || !validIdentifier(body.keyId, KEY_ID_PATTERN) ||
      !validIdentifier(body.targetWrappingKeyId, KEY_ID_PATTERN)) {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope scope is invalid.");
  }

  const messageDigest = await digestHex(textEncoder.encode(canonicalJson(envelope)));
  const requestDigest = await digestHex(textEncoder.encode(canonicalJson({
    tenantId: envelope.tenantId,
    keyId: envelope.keyId,
    targetWrappingKeyId: body.targetWrappingKeyId,
    messageDigest,
  })));
  if (body.requestDigest !== requestDigest) {
    return jsonError(400, "REWRAP_REQUEST_INVALID", "The envelope rewrap request digest is invalid.");
  }

  try {
    await verifyTenantDirectorySignerAssertion(
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS,
      body.assertion,
      {
        operation: "rewrapExecutionKey",
        tenantId: envelope.tenantId,
        keyId: envelope.keyId,
        projectId: null,
        taskId: null,
        startReservationId: null,
        requestDigest,
        messageDigest,
        nowMs: Date.now(),
      },
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY,
    );
  } catch {
    return jsonError(401, "SIGNER_CALLER_UNAUTHENTICATED", "A valid TenantDirectory envelope-rewrap assertion is required.");
  }

  const ring = parseMasterKeyRing(env);
  if (body.targetWrappingKeyId !== ring.activeKeyId) {
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
    return jsonError(409, "WRAPPING_KEY_TARGET_NOT_ACTIVE", "The requested wrapping key is not the active master key.");
  }
  if (envelope.wrappingKeyId === ring.activeKeyId) {
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
    return Response.json({ rewrapped: false, envelope });
  }
  const oldMasterKeyBytes = ring.keys.get(envelope.wrappingKeyId);
  if (!oldMasterKeyBytes) {
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
    return jsonError(409, "WRAPPING_KEY_RETIRED", "The envelope's original wrapping key is unavailable.");
  }

  let privateKeyBytes;
  let roundTripBytes;
  let oldIv;
  let oldCiphertext;
  let newIv;
  let newCiphertext;
  let publicKeyBytes;
  let challenge;
  let challengeSignature;
  try {
    const oldWrappingKey = await deriveWrappingKey(oldMasterKeyBytes, envelope, ["decrypt"]);
    oldIv = base64ToBytes(envelope.iv, 12, 12);
    oldCiphertext = base64ToBytes(envelope.wrappedPrivateKey, null, 4_096);
    privateKeyBytes = new Uint8Array(await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: oldIv,
        additionalData: envelopeAssociatedData(envelope),
        tagLength: 128,
      },
      oldWrappingKey,
      oldCiphertext,
    ));

    const nextEnvelope = {
      version: ENVELOPE_VERSION,
      tenantId: envelope.tenantId,
      keyId: envelope.keyId,
      wrappingKeyId: ring.activeKeyId,
      publicKey: envelope.publicKey,
      kdfSalt: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
    };
    const newWrappingKey = await deriveWrappingKey(ring.keys.get(ring.activeKeyId), nextEnvelope, ["encrypt"]);
    newIv = crypto.getRandomValues(new Uint8Array(12));
    newCiphertext = new Uint8Array(await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: newIv,
        additionalData: envelopeAssociatedData(nextEnvelope),
        tagLength: 128,
      },
      newWrappingKey,
      privateKeyBytes,
    ));
    const resultEnvelope = {
      ...nextEnvelope,
      iv: bytesToBase64(newIv),
      wrappedPrivateKey: bytesToBase64(newCiphertext),
    };

    const verifyWrappingKey = await deriveWrappingKey(
      ring.keys.get(ring.activeKeyId), resultEnvelope, ["decrypt"],
    );
    roundTripBytes = new Uint8Array(await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: newIv,
        additionalData: envelopeAssociatedData(resultEnvelope),
        tagLength: 128,
      },
      verifyWrappingKey,
      newCiphertext,
    ));
    if (roundTripBytes.length !== privateKeyBytes.length ||
        !roundTripBytes.every((byte, index) => byte === privateKeyBytes[index])) {
      throw new TypeError("Rewrapped private key integrity check failed.");
    }

    publicKeyBytes = base64ToBytes(envelope.publicKey, 32, 32);
    const privateKey = await crypto.subtle.importKey("pkcs8", roundTripBytes, ED25519, false, ["sign"]);
    const publicKey = await crypto.subtle.importKey("raw", publicKeyBytes, ED25519, false, ["verify"]);
    challenge = crypto.getRandomValues(new Uint8Array(32));
    challengeSignature = new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, challenge));
    const keyPairMatches = await crypto.subtle.verify(ED25519, publicKey, challengeSignature, challenge);
    if (!keyPairMatches) throw new TypeError("Rewrapped private key does not match the stored public key.");

    return Response.json({ rewrapped: true, envelope: resultEnvelope });
  } catch {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope could not be safely rewrapped.");
  } finally {
    privateKeyBytes?.fill(0);
    roundTripBytes?.fill(0);
    oldIv?.fill(0);
    oldCiphertext?.fill(0);
    newIv?.fill(0);
    newCiphertext?.fill(0);
    publicKeyBytes?.fill(0);
    challenge?.fill(0);
    challengeSignature?.fill(0);
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
  }
}

async function signWithTenantKey(env, body) {
  const envelope = {
    version: body.version,
    tenantId: body.tenantId,
    keyId: body.keyId,
    wrappingKeyId: body.wrappingKeyId,
    publicKey: body.publicKey,
    kdfSalt: body.kdfSalt,
    iv: body.iv,
    wrappedPrivateKey: body.wrappedPrivateKey,
  };
  try {
    validateEnvelope(envelope);
  } catch {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope is invalid.");
  }

  if (body.tenantId !== envelope.tenantId || !validIdentifier(body.tenantId)) {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope is invalid.");
  }
  if (typeof body.message !== "string") {
    return jsonError(400, "SIGNING_MESSAGE_INVALID", "A base64-encoded signing message is required.");
  }

  let messageBytes;
  try {
    messageBytes = base64ToBytes(body.message, null, MAX_MESSAGE_BYTES);
  } catch {
    return jsonError(400, "SIGNING_MESSAGE_INVALID", "The signing message is invalid or too large.");
  }

  const requestDigest = body.requestDigest;
  const projectId = body.projectId;
  const taskId = body.taskId;
  const startReservationId = body.startReservationId ?? null;
  const leaseRenewalReservationId = body.leaseRenewalReservationId ?? null;
  const isLeaseRenewal = leaseRenewalReservationId !== null;
  if (!validIdentifier(projectId) || !validIdentifier(taskId) ||
      (isLeaseRenewal
        ? (!validIdentifier(leaseRenewalReservationId) || startReservationId !== null)
        : (!validIdentifier(startReservationId) || leaseRenewalReservationId !== null)) ||
      typeof requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(requestDigest)) {
    messageBytes.fill(0);
    return jsonError(400, "SIGNING_SCOPE_INVALID", "The signing scope must bind exactly one Start or Lease-renewal reservation.");
  }
  const messageHashBytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", messageBytes),
  );
  const messageDigest = Array.from(messageHashBytes, byte => byte.toString(16).padStart(2, "0")).join("");
  messageHashBytes.fill(0);
  const signingOperation = isLeaseRenewal ? "signLeaseRenewalPermit" : "signExecutionPermit";
  try {
    await verifyTenantDirectorySignerAssertion(
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEYS,
      body.assertion,
      {
        operation: signingOperation,
        tenantId: envelope.tenantId,
        keyId: envelope.keyId,
        projectId,
        taskId,
        startReservationId: isLeaseRenewal ? null : startReservationId,
        leaseRenewalReservationId: isLeaseRenewal ? leaseRenewalReservationId : null,
        requestDigest,
        messageDigest,
        nowMs: Date.now(),
      },
      env?.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY,
    );
  } catch {
    messageBytes.fill(0);
    return jsonError(401, "SIGNER_CALLER_UNAUTHENTICATED", "A valid TenantDirectory signing assertion for the requested operation is required.");
  }

  const ring = parseMasterKeyRing(env);
  const masterKeyBytes = ring.keys.get(envelope.wrappingKeyId);
  if (!masterKeyBytes) {
    messageBytes.fill(0);
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
    return jsonError(409, "WRAPPING_KEY_RETIRED", "The envelope wrapping key is no longer available.");
  }

  let privateKeyBytes;
  try {
    const wrappingKey = await deriveWrappingKey(masterKeyBytes, envelope, ["decrypt"]);
    const iv = base64ToBytes(envelope.iv, 12, 12);
    const ciphertext = base64ToBytes(envelope.wrappedPrivateKey, null, 4_096);
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: envelopeAssociatedData(envelope),
          tagLength: 128,
        },
        wrappingKey,
        ciphertext,
      );
      privateKeyBytes = new Uint8Array(plaintext);
    } finally {
      iv.fill(0);
      ciphertext.fill(0);
    }

    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      privateKeyBytes,
      ED25519,
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(ED25519, privateKey, messageBytes);
    return Response.json({
      keyId: envelope.keyId,
      algorithm: "Ed25519",
      signature: bytesToBase64(new Uint8Array(signature)),
    });
  } catch {
    return jsonError(400, "SIGNING_KEY_INVALID", "The signing key envelope is invalid.");
  } finally {
    if (privateKeyBytes) privateKeyBytes.fill(0);
    messageBytes.fill(0);
    for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const taskAdmissionKeysPath = url.pathname === "/internal/v1/task-admission/keys";
    const taskAdmissionSignPath = url.pathname === "/internal/v1/task-admission/sign";
    const executionPath =
      url.pathname === "/internal/v1/tenant-keys" ||
      url.pathname === "/internal/v1/sign" ||
      url.pathname === "/internal/v1/rewrap";
    if (!taskAdmissionKeysPath && !taskAdmissionSignPath && !executionPath) {
      return jsonError(404, "NOT_FOUND", "The requested route does not exist.");
    }

    if (taskAdmissionKeysPath) {
      if (request.method !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Only GET is supported for the public verification-key projection.");
      }
      return taskAdmissionPublicKeys(env);
    }

    if (request.method !== "POST") {
      return jsonError(405, "METHOD_NOT_ALLOWED", "Only POST is supported for this route.");
    }
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request body is required.");
    }

    let body;
    try {
      body = await readJsonLimited(request);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 400;
      return jsonError(status, status === 413 ? "REQUEST_TOO_LARGE" : "INVALID_JSON", error.message);
    }

    if (taskAdmissionSignPath) {
      return signTaskAdmissionGrant(env, body);
    }

    let ring;
    try {
      ring = parseMasterKeyRing(env);
      for (const keyBytes of ring.keys.values()) keyBytes.fill(0);
    } catch {
      return jsonError(503, "SIGNER_NOT_CONFIGURED", "The admission signer is not configured.");
    }

    try {
      if (url.pathname === "/internal/v1/tenant-keys") return await createTenantKey(env, body);
      if (url.pathname === "/internal/v1/rewrap") return await rewrapTenantKey(env, body);
      return await signWithTenantKey(env, body);
    } catch {
      return jsonError(503, "SIGNER_UNAVAILABLE", "The admission signer is unavailable.");
    }
  },
};
