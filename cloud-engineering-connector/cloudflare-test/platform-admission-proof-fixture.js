import { canonicalJson } from "../orchestrator-protocol.js";
import { taskAdmissionProofDigest, taskAdmissionRequestDigest } from "../orchestrator-admission.js";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function makeProofKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  delete publicJwk.alg;
  delete publicJwk.d;
  return { privateKey: pair.privateKey, publicKeys: JSON.stringify({ test: publicJwk }) };
}

async function signProof(prefix, claims, privateKey) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = prefix + ".test." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, privateKey, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

export async function createPlatformAdmissionProofFixture(expected, nowMs = expected.nowMs ?? Date.now(), options = {}) {
  const requestDigest = await taskAdmissionRequestDigest(expected);
  const issuedAt = expected.issuedAt ?? Math.floor(nowMs / 1000);
  const expiresAt = expected.expiresAt ?? issuedAt + 120;
  const scheduler = await makeProofKeyPair();
  const directory = await makeProofKeyPair();

  const schedulerClaims = {
    v: 1,
    iss: "platform-scheduler",
    aud: "platform-admission-signer",
    sub: "orchestrator-scheduler",
    operation: "issueTaskAdmission",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    admissionId: expected.admissionId,
    requestDigest,
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    jti: "scheduler-proof-" + crypto.randomUUID(),
    iat: issuedAt,
    exp: expiresAt,
  };
  const directoryClaims = {
    v: 1,
    iss: "tenant-directory",
    aud: "platform-admission-signer",
    decision: options.directoryDecision ?? "allow",
    principalId: expected.principalId,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    action: expected.action,
    resourceDigest: expected.resourceDigest,
    taskDigest: expected.taskDigest,
    requestDigest,
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    jti: "directory-proof-" + crypto.randomUUID(),
    iat: issuedAt,
    exp: expiresAt,
  };

  const schedulerAssertion = await signProof("psa1", schedulerClaims, scheduler.privateKey);
  const directoryReceipt = await signProof("pdr1", directoryClaims, directory.privateKey);
  return {
    schedulerAssertion,
    trustedSchedulerPublicKeys: scheduler.publicKeys,
    directoryReceipt,
    trustedDirectoryPublicKeys: directory.publicKeys,
    requestDigest,
    schedulerAssertionDigest: await taskAdmissionProofDigest(schedulerAssertion),
    directoryReceiptDigest: await taskAdmissionProofDigest(directoryReceipt),
    nowMs,
  };
}
