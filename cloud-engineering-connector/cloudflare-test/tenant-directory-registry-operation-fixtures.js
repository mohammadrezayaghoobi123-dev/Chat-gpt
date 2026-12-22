import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";

const keyId = "registryA";
const policyRevision = 7;

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function makeRegistryPermit({
  keyPair,
  tenantId,
  projectId = "project-registry-001",
  taskId = "task-registry-001",
  operationType = "execution_start",
  schedulerNamespace = "scheduler-default",
  scheduledWindow = "window-001",
  attemptNumber = 1,
  permitId = "trp-permit-001",
  permitJti = "trp-jti-001",
  tenantRevision = 1,
  pauseEpoch = 0,
  policyVersion = "policy-v1",
  nowMs = Date.now(),
  permitKeyPolicyRevision = policyRevision,
} = {}) {
  const operationIdentity = {
    environment: "staging",
    tenantId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  };
  const identityDigest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(operationIdentity)),
  ));
  const operationId = "op-" + Array.from(identityDigest,
    byte => byte.toString(16).padStart(2, "0")).join("");
  identityDigest.fill(0);
  const operationPayload = {
    tenantId,
    projectId,
    taskId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  };
  const requestDigest = await sha256Canonical(operationPayload);
  const issuedAt = Math.floor(nowMs / 1000);
  const claims = {
    v: 1,
    iss: "tenant-registry",
    aud: "tenant-directory",
    purpose: "tenant-registry-operation",
    op: "acceptRegistryOperation",
    env: "staging",
    tenantId,
    projectId,
    taskId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
    operationId,
    permitId,
    attemptNumber,
    tenantRevision,
    pauseEpoch,
    policyVersion,
    permitKeyPolicyRevision,
    requestDigest,
    iat: issuedAt,
    exp: issuedAt + 30,
    jti: permitJti,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "trp1." + keyId + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  ));
  return {
    permit: signingInput + "." + encodeBase64Url(signature),
    operationPayload,
    operationId,
    requestDigest,
    permitId,
    permitJti,
    attemptNumber,
    tenantId,
    projectId,
    taskId,
  };
}

export async function makeDirectorySigningKey() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  return {
    keyPair,
    publicKeySet: JSON.stringify({ [keyId]: encodeBase64Url(publicKey) }),
  };
}

export async function prepareDirectory(tenantId, directoryNamespace = env.TENANT_DIRECTORY) {
  if (!directoryNamespace?.get || !directoryNamespace?.idFromName) {
    throw new TypeError("TenantDirectory Durable Object namespace is unavailable in this test environment.");
  }
  const stub = directoryNamespace.get(directoryNamespace.idFromName(tenantId));
  const { keyPair, publicKeySet } = await makeDirectorySigningKey();
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ENVIRONMENT = "staging";
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = JSON.stringify({ workerA: "a".repeat(64) });
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS = publicKeySet;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY = JSON.stringify({
      revision: policyRevision,
      activeKid: keyId,
      verifyOnlyUntil: {},
    });
  });
  return { stub, keyPair, publicKeySet };
}
