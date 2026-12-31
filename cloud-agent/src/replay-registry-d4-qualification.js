import { canonicalizeReplayV2 } from "./replay-receipt-v2.js";

const HASH = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;

const REQUIREMENTS = Object.freeze({
  WITNESS: Object.freeze([
    "atomic_append", "same_operation_retry", "strong_readback",
    "concurrency_race", "restart_recovery", "backup_restore", "audit_export"
  ]),
  ANCHOR: Object.freeze([
    "signature_validation", "immutable_retention", "complete_range_read",
    "idempotent_archive_retry", "backup_restore", "audit_export"
  ]),
  POLICY_KEY_AUTHORITY: Object.freeze([
    "one_time_authorization", "keyset_checkpoint", "key_rotation_revocation",
    "key_custody", "audit_export"
  ]),
  THIRD_DOMAIN_OBSERVER: Object.freeze([
    "append_only_observation", "independent_signer", "rollback_detection",
    "readback", "audit_export"
  ]),
  CONSUMER: Object.freeze([
    "durable_prepared", "same_operation_id_retry", "restart_recovery",
    "projection_rebuild", "backup_restore"
  ])
});

const DOMAIN_FIELDS = Object.freeze([
  "role", "domain_id", "provider_id", "organization_id", "account_id", "project_id",
  "admin_domain_id", "backup_admin_domain_id", "deployment_principal_id",
  "key_custody_domain_id", "privileged_principal_fingerprints", "evidence"
]);
const ARTIFACT_FIELDS = Object.freeze([
  "artifact_id", "kind", "issuer_domain_id", "sha256", "immutable_locator",
  "signature_ref", "issued_at_ms", "expires_at_ms"
]);
const ROOT_FIELDS = Object.freeze(["schema_version", "qualification_id", "domains", "artifacts"]);
const IS_DATA = descriptor => descriptor && Object.hasOwn(descriptor, "value") && descriptor.enumerable;

function exactRecord(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && keys.every(key => {
    if (typeof key !== "string" || !fields.includes(key)) return false;
    return IS_DATA(Object.getOwnPropertyDescriptor(value, key));
  });
}

function exactArray(value, maximum) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > maximum) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1 || !keys.includes("length")) return false;
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!IS_DATA(descriptor)) return false;
  }
  return true;
}

function read(record, key) {
  return Object.getOwnPropertyDescriptor(record, key).value;
}

function identifier(value) {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function result(status, reason) {
  return Object.freeze({ status, reason });
}

/**
 * Structural preflight for a D4 provider-qualification evidence manifest.
 *
 * This function does not verify signatures, contact provider APIs, prove
 * effective administrative independence, or qualify a provider. A successful
 * result means only that the declared evidence package is structurally ready
 * for a separate cryptographic and operational verification process.
 */
export function validateReplayRegistryD4QualificationManifest(input) {
  try {
    if (!exactRecord(input, ROOT_FIELDS) ||
        read(input, "schema_version") !== 2 ||
        !identifier(read(input, "qualification_id"))) {
      return result("UNKNOWN", "INVALID_MANIFEST_SCHEMA");
    }

    const domains = read(input, "domains");
    const artifacts = read(input, "artifacts");
    if (!exactArray(domains, 5) || !exactArray(artifacts, 64)) {
      return result("UNKNOWN", "INVALID_MANIFEST_COLLECTION");
    }

    const byRole = new Map();
    for (const domain of domains) {
      if (!exactRecord(domain, DOMAIN_FIELDS)) {
        return result("UNKNOWN", "INVALID_DOMAIN_SCHEMA");
      }
      const role = read(domain, "role");
      if (typeof role !== "string" || !Object.hasOwn(REQUIREMENTS, role)) {
        return result("UNKNOWN", "UNKNOWN_AUTHORITY_ROLE");
      }
      if (byRole.has(role)) {
        return result("QUARANTINED", "DUPLICATE_AUTHORITY_ROLE");
      }
      byRole.set(role, domain);

      for (const field of DOMAIN_FIELDS.slice(1, 10)) {
        if (field === "privileged_principal_fingerprints" || field === "evidence") continue;
        if (!identifier(read(domain, field))) {
          return result("UNKNOWN", "INVALID_DOMAIN_IDENTIFIER");
        }
      }

      const principals = read(domain, "privileged_principal_fingerprints");
      if (!exactArray(principals, 256) || principals.length === 0 ||
          principals.some(value => typeof value !== "string" || !HASH.test(value))) {
        return result("UNKNOWN", "INVALID_PRIVILEGED_PRINCIPAL_INVENTORY");
      }
      if (new Set(principals).size !== principals.length) {
        return result("QUARANTINED", "DUPLICATE_PRIVILEGED_PRINCIPAL");
      }

      const required = REQUIREMENTS[role];
      const evidence = read(domain, "evidence");
      if (!exactRecord(evidence, required)) {
        return result("UNKNOWN", "INVALID_ROLE_EVIDENCE_SCHEMA");
      }
      for (const key of required) {
        const reference = read(evidence, key);
        if (reference !== null && !identifier(reference)) {
          return result("UNKNOWN", "INVALID_EVIDENCE_REFERENCE");
        }
      }
    }

    const roles = Object.keys(REQUIREMENTS);
    if (roles.some(role => !byRole.has(role))) {
      return result("INCOMPLETE", "REQUIRED_AUTHORITY_DOMAIN_MISSING");
    }
    const domainIds = new Set(roles.map(role => read(byRole.get(role), "domain_id")));
    if (domainIds.size !== roles.length) {
      return result("QUARANTINED", "SHARED_CROSS_DOMAIN_DOMAIN_ID");
    }

    const artifactsById = new Map();
    for (const artifact of artifacts) {
      if (!exactRecord(artifact, ARTIFACT_FIELDS)) {
        return result("UNKNOWN", "INVALID_ARTIFACT_SCHEMA");
      }
      const id = read(artifact, "artifact_id");
      if (!identifier(id) || artifactsById.has(id)) {
        return result("QUARANTINED", "DUPLICATE_OR_INVALID_ARTIFACT_ID");
      }
      if (!identifier(read(artifact, "kind")) ||
          !identifier(read(artifact, "issuer_domain_id")) ||
          !identifier(read(artifact, "immutable_locator")) ||
          !identifier(read(artifact, "signature_ref")) ||
          typeof read(artifact, "sha256") !== "string" || !HASH.test(read(artifact, "sha256")) ||
          !positiveSafeInteger(read(artifact, "issued_at_ms")) ||
          !positiveSafeInteger(read(artifact, "expires_at_ms")) ||
          read(artifact, "expires_at_ms") <= read(artifact, "issued_at_ms")) {
        return result("UNKNOWN", "INVALID_ARTIFACT_METADATA");
      }
      artifactsById.set(id, artifact);
    }

    const usedArtifacts = new Set();
    let missingEvidence = false;
    for (const role of roles) {
      const domain = byRole.get(role);
      const evidence = read(domain, "evidence");
      for (const kind of REQUIREMENTS[role]) {
        const reference = read(evidence, kind);
        if (reference === null) {
          missingEvidence = true;
          continue;
        }
        const artifact = artifactsById.get(reference);
        if (!artifact) {
          missingEvidence = true;
          continue;
        }
        if (read(artifact, "kind") !== kind || usedArtifacts.has(reference)) {
          return result("QUARANTINED", "ARTIFACT_BINDING_CONFLICT");
        }
        if (!domainIds.has(read(artifact, "issuer_domain_id"))) {
          return result("QUARANTINED", "ARTIFACT_ISSUER_DOMAIN_UNDECLARED");
        }
        usedArtifacts.add(reference);
      }
    }
    if (missingEvidence || usedArtifacts.size !== artifactsById.size) {
      return result("INCOMPLETE", "REQUIRED_EVIDENCE_MISSING_OR_UNREFERENCED");
    }

    const uniqueFields = [
      "organization_id", "account_id", "project_id", "admin_domain_id",
      "backup_admin_domain_id", "deployment_principal_id", "key_custody_domain_id"
    ];
    for (const field of uniqueFields) {
      const values = roles.map(role => read(byRole.get(role), field));
      if (new Set(values).size !== values.length) {
        return result("QUARANTINED", `SHARED_CROSS_DOMAIN_${field.toUpperCase()}`);
      }
    }

    const observerProvider = read(byRole.get("THIRD_DOMAIN_OBSERVER"), "provider_id");
    if (roles.some(role => role !== "THIRD_DOMAIN_OBSERVER" &&
        read(byRole.get(role), "provider_id") === observerProvider)) {
      return result("QUARANTINED", "THIRD_DOMAIN_PROVIDER_NOT_INDEPENDENT");
    }

    const principalOwners = new Map();
    for (const role of roles) {
      for (const fingerprint of read(byRole.get(role), "privileged_principal_fingerprints")) {
        const previous = principalOwners.get(fingerprint);
        if (previous) {
          return result("QUARANTINED", "SHARED_PRIVILEGED_PRINCIPAL");
        }
        principalOwners.set(fingerprint, role);
      }
    }

    return result("READY_FOR_EXTERNAL_VERIFICATION", "STRUCTURAL_PREFLIGHT_ONLY");
  } catch {
    return result("UNKNOWN", "INVALID_OR_UNREADABLE_MANIFEST");
  }
}


const D4_ARTIFACT_SIGNATURE_INPUT_FIELDS = [
  "qualification_id", "artifact", "declared_domain_ids", "artifact_bytes",
  "signature_envelope", "trusted_issuer", "trusted_now_ms"
];
const D4_SIGNATURE_ENVELOPE_FIELDS = ["key_id", "signature"];
const D4_TRUSTED_ISSUER_FIELDS = [
  "issuer_domain_id", "key_id", "algorithm", "public_key",
  "activated_at_ms", "revoked_at_ms", "allowed_kinds"
];
const D4_SIGNATURE_DOMAIN = "MASTER-BRAIN-D4-EVIDENCE-ARTIFACT-SIGNATURE-V1";
const d4Encoder = new TextEncoder();

function decodeD4Base64Url(value, expectedLength) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4);
    const raw = atob(padded);
    const bytes = Uint8Array.from(raw, character => character.charCodeAt(0));
    const canonical = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.length === expectedLength && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

function d4BytesToHex(bytes) {
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}

function validateD4ArtifactDescriptor(artifact) {
  if (!exactRecord(artifact, ARTIFACT_FIELDS)) return false;
  return identifier(read(artifact, "artifact_id")) &&
    identifier(read(artifact, "kind")) &&
    identifier(read(artifact, "issuer_domain_id")) &&
    identifier(read(artifact, "immutable_locator")) &&
    identifier(read(artifact, "signature_ref")) &&
    typeof read(artifact, "sha256") === "string" &&
    HASH.test(read(artifact, "sha256")) &&
    positiveSafeInteger(read(artifact, "issued_at_ms")) &&
    positiveSafeInteger(read(artifact, "expires_at_ms")) &&
    read(artifact, "expires_at_ms") > read(artifact, "issued_at_ms");
}

export async function buildReplayRegistryD4ArtifactSignatureMessageV1(
  qualificationId, artifact, keyId
) {
  if (!identifier(qualificationId) || !validateD4ArtifactDescriptor(artifact) ||
      !identifier(keyId)) {
    throw new TypeError("D4 artifact signature core is invalid");
  }
  const core = {
    schema_version: 1,
    qualification_id: qualificationId,
    artifact_id: read(artifact, "artifact_id"),
    kind: read(artifact, "kind"),
    issuer_domain_id: read(artifact, "issuer_domain_id"),
    sha256: read(artifact, "sha256"),
    immutable_locator: read(artifact, "immutable_locator"),
    signature_ref: read(artifact, "signature_ref"),
    issued_at_ms: read(artifact, "issued_at_ms"),
    expires_at_ms: read(artifact, "expires_at_ms"),
    key_id: keyId
  };
  const canonical = d4Encoder.encode(canonicalizeReplayV2(core));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", canonical));
  const prefix = d4Encoder.encode(D4_SIGNATURE_DOMAIN + "\0");
  const message = new Uint8Array(prefix.length + digest.length);
  message.set(prefix);
  message.set(digest, prefix.length);
  return message;
}

export async function verifyReplayRegistryD4ArtifactV1(input, signatureVerifier) {
  try {
    if (!exactRecord(input, D4_ARTIFACT_SIGNATURE_INPUT_FIELDS)) {
      return result("UNKNOWN", "INVALID_VERIFIER_INPUT");
    }
    const qualificationId = read(input, "qualification_id");
    const artifact = read(input, "artifact");
    const declaredDomainIds = read(input, "declared_domain_ids");
    const artifactBytes = read(input, "artifact_bytes");
    const envelope = read(input, "signature_envelope");
    const trustedIssuer = read(input, "trusted_issuer");
    const trustedNow = read(input, "trusted_now_ms");
    if (!identifier(qualificationId) || !validateD4ArtifactDescriptor(artifact) ||
        !exactArray(declaredDomainIds, 5) || declaredDomainIds.length === 0 ||
        !Number.isSafeInteger(trustedNow) || trustedNow <= 0 ||
        !(artifactBytes instanceof Uint8Array) || artifactBytes.byteLength === 0) {
      return result("UNKNOWN", "INVALID_VERIFIER_INPUT");
    }
    const domainSet = new Set();
    for (const domainId of declaredDomainIds) {
      if (!identifier(domainId) || domainSet.has(domainId)) {
        return result("UNKNOWN", "INVALID_DECLARED_DOMAIN_INVENTORY");
      }
      domainSet.add(domainId);
    }
    const issuerDomain = read(artifact, "issuer_domain_id");
    if (!domainSet.has(issuerDomain)) {
      return result("QUARANTINED", "ARTIFACT_ISSUER_DOMAIN_UNDECLARED");
    }
    if (!exactRecord(envelope, D4_SIGNATURE_ENVELOPE_FIELDS) ||
        !identifier(read(envelope, "key_id"))) {
      return result("UNKNOWN", "INVALID_SIGNATURE_ENVELOPE");
    }
    const signature = decodeD4Base64Url(read(envelope, "signature"), 64);
    if (!signature) return result("UNKNOWN", "INVALID_SIGNATURE_ENVELOPE");
    if (!exactRecord(trustedIssuer, D4_TRUSTED_ISSUER_FIELDS) ||
        !identifier(read(trustedIssuer, "issuer_domain_id")) ||
        !identifier(read(trustedIssuer, "key_id")) ||
        read(trustedIssuer, "algorithm") !== "Ed25519" ||
        !positiveSafeInteger(read(trustedIssuer, "activated_at_ms")) ||
        !Number.isSafeInteger(read(trustedIssuer, "revoked_at_ms")) ||
        read(trustedIssuer, "revoked_at_ms") < 0 ||
        (read(trustedIssuer, "revoked_at_ms") !== 0 &&
          read(trustedIssuer, "revoked_at_ms") <= read(trustedIssuer, "activated_at_ms"))) {
      return result("UNKNOWN", "INVALID_TRUST_RECORD");
    }
    const publicKey = decodeD4Base64Url(read(trustedIssuer, "public_key"), 32);
    if (!publicKey) return result("UNKNOWN", "INVALID_TRUST_RECORD");
    const allowedKinds = read(trustedIssuer, "allowed_kinds");
    if (!exactArray(allowedKinds, 64) || allowedKinds.length === 0) {
      return result("UNKNOWN", "INVALID_TRUST_RECORD");
    }
    const allowedSet = new Set();
    for (const kind of allowedKinds) {
      if (!identifier(kind) || allowedSet.has(kind)) return result("UNKNOWN", "INVALID_TRUST_RECORD");
      allowedSet.add(kind);
    }
    const keyId = read(envelope, "key_id");
    const activatedAt = read(trustedIssuer, "activated_at_ms");
    const revokedAt = read(trustedIssuer, "revoked_at_ms");
    const issuedAt = read(artifact, "issued_at_ms");
    if (read(trustedIssuer, "issuer_domain_id") !== issuerDomain) {
      return result("QUARANTINED", "TRUSTED_ISSUER_DOMAIN_MISMATCH");
    }
    if (read(trustedIssuer, "key_id") !== keyId) {
      return result("QUARANTINED", "SIGNING_KEY_ID_MISMATCH");
    }
    if (!allowedSet.has(read(artifact, "kind"))) {
      return result("QUARANTINED", "ISSUER_NOT_AUTHORIZED_FOR_EVIDENCE_KIND");
    }
    if (trustedNow < issuedAt || trustedNow >= read(artifact, "expires_at_ms")) {
      return result("QUARANTINED", "ARTIFACT_OUTSIDE_TRUSTED_VALIDITY");
    }
    if (issuedAt < activatedAt || (revokedAt !== 0 && issuedAt >= revokedAt)) {
      return result("QUARANTINED", "SIGNING_KEY_OUTSIDE_VALIDITY");
    }
    if (revokedAt !== 0 && trustedNow >= revokedAt) {
      return result("QUARANTINED", "SIGNING_KEY_REVOKED");
    }
    const actualDigest = d4BytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", artifactBytes))
    );
    if (actualDigest !== read(artifact, "sha256")) {
      return result("QUARANTINED", "ARTIFACT_CONTENT_HASH_MISMATCH");
    }
    if (typeof signatureVerifier !== "function") {
      return result("UNKNOWN", "SIGNATURE_VERIFIER_UNAVAILABLE");
    }
    const message = await buildReplayRegistryD4ArtifactSignatureMessageV1(
      qualificationId, artifact, keyId
    );
    let verified;
    try {
      verified = await signatureVerifier(publicKey, signature, message);
    } catch {
      return result("UNKNOWN", "SIGNATURE_VERIFIER_UNAVAILABLE");
    }
    if (verified === false) return result("QUARANTINED", "INVALID_ARTIFACT_SIGNATURE");
    if (verified !== true) return result("UNKNOWN", "INVALID_SIGNATURE_VERIFIER_RESULT");
    return Object.freeze({
      status: "ARTIFACT_VERIFIED",
      reason: "CONTENT_SIGNATURE_AND_ISSUER_POLICY_VALID",
      artifact_id: read(artifact, "artifact_id"),
      issuer_domain_id: issuerDomain,
      key_id: keyId
    });
  } catch {
    return result("UNKNOWN", "INVALID_OR_UNREADABLE_ARTIFACT_EVIDENCE");
  }
}
