import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { validateReplayRegistryD4QualificationManifest } from "../src/replay-registry-d4-qualification.js";

const REQUIREMENTS = {
  WITNESS: ["atomic_append", "same_operation_retry", "strong_readback", "concurrency_race", "restart_recovery", "backup_restore", "audit_export"],
  ANCHOR: ["signature_validation", "immutable_retention", "complete_range_read", "idempotent_archive_retry", "backup_restore", "audit_export"],
  POLICY_KEY_AUTHORITY: ["one_time_authorization", "keyset_checkpoint", "key_rotation_revocation", "key_custody", "audit_export"],
  THIRD_DOMAIN_OBSERVER: ["append_only_observation", "independent_signer", "rollback_detection", "readback", "audit_export"],
  CONSUMER: ["durable_prepared", "same_operation_id_retry", "restart_recovery", "projection_rebuild", "backup_restore"]
};
const ROLES = Object.keys(REQUIREMENTS);

function hash(index) {
  return Number(index).toString(16).padStart(64, "0");
}

function manifestFixture() {
  const artifacts = [];
  let artifactIndex = 1;
  const domains = ROLES.map((role, index) => {
    const evidence = {};
    for (const kind of REQUIREMENTS[role]) {
      const artifactId = `artifact-${artifactIndex}`;
      artifacts.push({
        artifact_id: artifactId,
        kind,
        issuer_domain_id: "domain-" + role,
        sha256: hash(artifactIndex),
        immutable_locator: `immutable-ref-${artifactIndex}`,
        signature_ref: `signature-ref-${artifactIndex}`,
        issued_at_ms: 100,
        expires_at_ms: 200
      });
      evidence[kind] = artifactId;
      artifactIndex += 1;
    }
    return {
      role,
      domain_id: "domain-" + role,
      provider_id: "provider-" + role,
      organization_id: `organization-${role}`,
      account_id: `account-${role}`,
      project_id: `project-${role}`,
      admin_domain_id: `admin-${role}`,
      backup_admin_domain_id: `backup-admin-${role}`,
      deployment_principal_id: `deployer-${role}`,
      key_custody_domain_id: `key-custody-${role}`,
      privileged_principal_fingerprints: [hash(index + 100)],
      evidence
    };
  });
  return { schema_version: 2, qualification_id: "d4-qualification-1", domains, artifacts };
}

test("D4 evidence documentation names the active manifest schema version", () => {
  const documentation = fs.readFileSync(
    new URL("../docs/replay-registry-d4-provider-qualification-evidence.md", import.meta.url),
    "utf8"
  );
  assert.match(documentation, /^## 4[.] Manifest v2 structure$/m);
  assert.doesNotMatch(documentation, /^## 4[.] Manifest v1 structure$/m);
  assert.match(documentation, /schema_version.*integer exactly.*2/);
});
test("complete D4 manifest is only ready for external verification, never qualified", () => {
  const result = validateReplayRegistryD4QualificationManifest(manifestFixture());
  assert.deepEqual(result, {
    status: "READY_FOR_EXTERNAL_VERIFICATION",
    reason: "STRUCTURAL_PREFLIGHT_ONLY"
  });
  assert.notEqual(result.status, "QUALIFIED");
});

test("artifact issuer must reference a declared authority domain", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].issuer_domain_id = "spoofed-issuer-domain";
  assert.deepEqual(validateReplayRegistryD4QualificationManifest(manifest), {
    status: "QUARANTINED",
    reason: "ARTIFACT_ISSUER_DOMAIN_UNDECLARED"
  });
});

test("a distinct declared authority may issue evidence pending external authority verification", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].issuer_domain_id = manifest.domains[1].domain_id;
  assert.deepEqual(validateReplayRegistryD4QualificationManifest(manifest), {
    status: "READY_FOR_EXTERNAL_VERIFICATION",
    reason: "STRUCTURAL_PREFLIGHT_ONLY"
  });
});

test("partial manifest remains INCOMPLETE", () => {
  const manifest = manifestFixture();
  manifest.domains = manifest.domains.slice(0, 4);
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "INCOMPLETE");
});

test("missing required evidence reference remains INCOMPLETE", () => {
  const manifest = manifestFixture();
  manifest.domains[0].evidence.atomic_append = null;
  manifest.artifacts = manifest.artifacts.filter(item => item.kind !== "atomic_append");
  assert.deepEqual(validateReplayRegistryD4QualificationManifest(manifest), {
    status: "INCOMPLETE",
    reason: "REQUIRED_EVIDENCE_MISSING_OR_UNREFERENCED"
  });
});

test("shared administrative domain is quarantined", () => {
  const manifest = manifestFixture();
  manifest.domains[1].admin_domain_id = manifest.domains[0].admin_domain_id;
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "SHARED_CROSS_DOMAIN_ADMIN_DOMAIN_ID");
});

test("shared privileged principal fingerprint is quarantined", () => {
  const manifest = manifestFixture();
  manifest.domains[1].privileged_principal_fingerprints[0] =
    manifest.domains[0].privileged_principal_fingerprints[0];
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "SHARED_PRIVILEGED_PRINCIPAL");
});

test("third-domain observer cannot share the provider with another authority", () => {
  const manifest = manifestFixture();
  manifest.domains[3].provider_id = manifest.domains[0].provider_id;
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "THIRD_DOMAIN_PROVIDER_NOT_INDEPENDENT");
});

test("artifact kind cannot be rebound to another required control", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].kind = "different_control";
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "ARTIFACT_BINDING_CONFLICT");
});

test("an artifact cannot be reused by two control requirements", () => {
  const manifest = manifestFixture();
  manifest.domains[1].evidence.signature_validation =
    manifest.domains[0].evidence.atomic_append;
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "ARTIFACT_BINDING_CONFLICT");
});

test("unreferenced artifacts prevent preflight completion", () => {
  const manifest = manifestFixture();
  manifest.artifacts.push({
    artifact_id: "orphan-artifact",
    kind: "orphan",
    issuer_domain_id: "issuer-orphan",
    sha256: hash(90),
    immutable_locator: "immutable-orphan",
    signature_ref: "signature-orphan",
    issued_at_ms: 100,
    expires_at_ms: 200
  });
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "INCOMPLETE");
});

test("unknown fields are rejected fail-closed", () => {
  const manifest = manifestFixture();
  manifest.unreviewed_override = true;
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
});

test("accessor-backed manifest fields are rejected without invoking getters", () => {
  const manifest = manifestFixture();
  let invoked = false;
  Object.defineProperty(manifest, "qualification_id", {
    enumerable: true,
    get() { invoked = true; return "d4-qualification-1"; }
  });
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
  assert.equal(invoked, false);
});

test("inherited manifest fields are rejected", () => {
  const manifest = manifestFixture();
  const inherited = Object.assign(Object.create({ injected: true }), manifest);
  assert.equal(validateReplayRegistryD4QualificationManifest(inherited).status, "UNKNOWN");
});

test("duplicate authority roles are quarantined", () => {
  const manifest = manifestFixture();
  manifest.domains[4].role = "WITNESS";
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "DUPLICATE_AUTHORITY_ROLE");
});

test("invalid artifact hash is rejected", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].sha256 = "not-a-hash";
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
});

test("invalid evidence validity interval is rejected", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].expires_at_ms = manifest.artifacts[0].issued_at_ms;
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "INVALID_ARTIFACT_METADATA");
});


test("object-valued role is rejected without invoking coercion", () => {
  const manifest = manifestFixture();
  let invoked = false;
  manifest.domains[0].role = {
    toString() { invoked = true; return "WITNESS"; }
  };
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
  assert.equal(invoked, false);
});

test("object-valued artifact digest is rejected without invoking coercion", () => {
  const manifest = manifestFixture();
  let invoked = false;
  manifest.artifacts[0].sha256 = {
    toString() { invoked = true; return hash(1); }
  };
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
  assert.equal(invoked, false);
});


test("all effective control-plane boundaries must be disjoint", () => {
  for (const field of [
    "domain_id", "organization_id", "account_id", "project_id", "admin_domain_id",
    "backup_admin_domain_id", "deployment_principal_id", "key_custody_domain_id"
  ]) {
    const manifest = manifestFixture();
    manifest.domains[1][field] = manifest.domains[0][field];
    assert.equal(
      validateReplayRegistryD4QualificationManifest(manifest).reason,
      `SHARED_CROSS_DOMAIN_${field.toUpperCase()}`,
      field
    );
  }
});

test("duplicate privileged principals inside one role are quarantined", () => {
  const manifest = manifestFixture();
  manifest.domains[0].privileged_principal_fingerprints.push(
    manifest.domains[0].privileged_principal_fingerprints[0]
  );
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).reason,
    "DUPLICATE_PRIVILEGED_PRINCIPAL");
});


test("identifier validation rejects trailing line terminators", () => {
  const manifest = manifestFixture();
  manifest.qualification_id += "\n";
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
});

test("artifact digest validation rejects trailing line terminators", () => {
  const manifest = manifestFixture();
  manifest.artifacts[0].sha256 += "\n";
  assert.equal(validateReplayRegistryD4QualificationManifest(manifest).status, "UNKNOWN");
});

const sharedGoldenCases = JSON.parse(fs.readFileSync(
  new URL("./fixtures/replay-registry-d4-parity-v2.json", import.meta.url),
  "utf8"
));

test("shared D4 golden fixtures preserve cross-language status and reason semantics", () => {
  for (const item of sharedGoldenCases) {
    assert.deepEqual(
      validateReplayRegistryD4QualificationManifest(item.manifest),
      item.expected,
      item.case_id
    );
  }
});
