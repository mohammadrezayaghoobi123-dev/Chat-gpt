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
