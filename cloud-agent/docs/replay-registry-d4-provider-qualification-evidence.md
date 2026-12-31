# Replay Registry D4 Provider Qualification Evidence Contract

**Status:** Contract and structural preflight only. No provider is qualified by this document or by the preflight code.
**Parent:** PR #915 exact head `dee88294faa5eddea11075a24ad38185901bf863`.
**Scope:** Define the minimum evidence package for Phase D4 before any provider adapter, Staging connection, key provisioning, or runtime consume-path integration.

## 1. Purpose and boundary

D4 qualifies operational provider deployments, not vendor product names or API interfaces. A pair of services, buckets, tables, or Workers inside one administrative control plane is not independent merely because the resources have different names.

The required logical roles are:

1. `WITNESS` — authoritative linearizable append/decision log.
2. `ANCHOR` — independently administered complete-event archive.
3. `POLICY_KEY_AUTHORITY` — one-time append authorization and signed keyset authority.
4. `THIRD_DOMAIN_OBSERVER` — append-only observation of Anchor and Keyset checkpoint heads, independent of all other roles.
5. `CONSUMER` — durable PREPARED intent and same-operation recovery boundary.

TRA is an orchestration/reconciliation facade, not a sixth authority domain. It must not receive a competing decision log, revision counter, or authority signing key.

The current Cloudflare connection and any in-memory/test-only provider fakes are not D4 evidence. A manifest can be structurally complete while every operational claim remains unverified.

## 2. Independence acceptance rules

Every role must identify a distinct, non-production deployment boundary. At minimum, the qualification package must demonstrate:

- distinct organization, account, and project/security-project identifiers for each role;
- distinct effective administrative domains, including root, break-glass, support escalation, and delegated organization-level control;
- distinct backup/restore administrators and recovery control planes;
- distinct deployment principals and service identities;
- distinct key-custody domains and non-exportable signing-key evidence where the role signs authoritative material;
- no shared privileged human or machine principal across roles, including inherited group membership and federation paths;
- no single deploy identity, organization administrator, backup administrator, support role, or mutable root credential able to alter both Witness and Anchor or to rewrite the third-domain observation;
- a third-domain provider/control plane distinct from Witness, Anchor, Policy/Key Authority, and Consumer.

A different cloud account number alone is insufficient if one organization administrator or support principal can administer both accounts. A different vendor name alone is insufficient if custody, deployment, or recovery remains shared. If the effective control boundary cannot be established from provider-signed control-plane evidence, independence is `UNKNOWN`.

Provider choice is not prescribed. A common provider may host Witness and Anchor only if effective administrative, deployment, backup, key-custody, and privileged-principal boundaries are separately evidenced and no common control principal can mutate both. The third-domain observer must use a separate provider/control plane for this qualification profile.

## 3. Required evidence by role

Each evidence item must be immutable, content-addressed, time-bounded, attributable to an issuer, and independently verifiable. Screenshots or operator-entered statements may be supporting context but cannot be the sole evidence for a hard gate.

| Role | Required evidence kinds |
|---|---|
| WITNESS | `atomic_append`, `same_operation_retry`, `strong_readback`, `concurrency_race`, `restart_recovery`, `backup_restore`, `audit_export` |
| ANCHOR | `signature_validation`, `immutable_retention`, `complete_range_read`, `idempotent_archive_retry`, `backup_restore`, `audit_export` |
| POLICY_KEY_AUTHORITY | `one_time_authorization`, `keyset_checkpoint`, `key_rotation_revocation`, `key_custody`, `audit_export` |
| THIRD_DOMAIN_OBSERVER | `append_only_observation`, `independent_signer`, `rollback_detection`, `readback`, `audit_export` |
| CONSUMER | `durable_prepared`, `same_operation_id_retry`, `restart_recovery`, `projection_rebuild`, `backup_restore` |

The evidence must be produced against isolated non-production resources and include reproducible test identifiers, exact software/configuration digests, provider/resource identity, timestamps, and observed outcomes. It must not include secret values, private keys, access tokens, recovery codes, or raw credential-bearing logs.

## 4. Manifest v2 structure

The structural preflight accepts one exact top-level object:

- `schema_version`: integer exactly `2`.
- `qualification_id`: stable ASCII identifier.
- `domains`: zero to five role records; partial submissions are allowed but cannot pass.
- `artifacts`: content-addressed evidence artifact descriptors.

Each domain record has exactly:

`role`, `domain_id`, `provider_id`, `organization_id`, `account_id`, `project_id`, `admin_domain_id`, `backup_admin_domain_id`, `deployment_principal_id`, `key_custody_domain_id`, `privileged_principal_fingerprints`, and `evidence`.

Each `evidence` object contains exactly the required role-specific evidence keys from Section 3. A value is either an artifact ID or `null` for an evidence item not yet supplied. Principal fingerprints are lowercase SHA-256 digests computed as `SHA-256(UTF8("MASTER-BRAIN-D4-PRIVILEGED-PRINCIPAL-V1\\0") || JCS_NFC({identity_authority_id, principal_type, stable_subject_id}))`. The verifier must derive `stable_subject_id` from a common immutable identity inventory across all roles (including federated and local break-glass/service identities), not from display names or email addresses. If the same human or machine principal cannot be mapped consistently across roles, non-overlap is UNKNOWN and D4 cannot pass. Raw subjects and email addresses must not appear in the manifest.

Each artifact record has exactly:

`artifact_id`, `kind`, `issuer_domain_id`, `sha256`, `immutable_locator`, `signature_ref`, `issued_at_ms`, and `expires_at_ms`.

The artifact's `kind` must equal the evidence key it satisfies, and `issuer_domain_id` must resolve to one of the unique `domain_id` values declared in the manifest. A distinct declared authority may issue an artifact; the external verifier must independently establish that issuer's authority for the specific evidence kind. Structural resolution is not proof of issuer authorization. Artifact IDs are unique and may be referenced exactly once. Unreferenced artifacts, duplicate IDs, expired/invalid validity intervals, or mismatched evidence bindings cannot be silently ignored.

## 5. Structural preflight outcomes

`validateReplayRegistryD4QualificationManifest` is a pure, provider-neutral structural gate. Schema version 2 adds an explicit, unique authority domain_id and requires every artifact issuer reference to resolve to a declared authority domain. It rejects non-plain objects, inherited or accessor-backed fields, unknown fields, malformed arrays, duplicate roles, shared administrative identifiers, shared privileged-principal fingerprints, third-domain provider reuse, invalid artifact metadata, and cross-bound evidence references.

| Status | Meaning |
|---|---|
| `INCOMPLETE` | A required role or evidence artifact is absent or unreferenced. |
| `UNKNOWN` | The manifest is malformed or cannot be safely inspected. |
| `QUARANTINED` | The manifest explicitly declares conflicting authority boundaries or artifact bindings. |
| `READY_FOR_EXTERNAL_VERIFICATION` | Structural checks passed; cryptographic and operational qualification has not yet occurred. |

The preflight MUST NEVER return `QUALIFIED`. In particular, it does not verify artifact signatures, contact provider APIs, evaluate inherited cloud IAM policies, prove effective administrator separation, test retention lock, run concurrency/recovery drills, or independently attest a provider.

A structural pass is only permission to begin the separate verification procedure. It is not a D4 pass, a staging authorization, or a production-readiness claim.

## 6. External verification procedure

The policy-authorized issuer grant and keyset-bound composition is specified in [Replay Registry D4 Policy-Keyset Issuer Grant v1](replay-registry-d4-policy-keyset-issuer-grant-v1.md). It still requires caller-owned durable keyset high-water persistence and independent bootstrap-root/time provisioning.


The single-artifact cryptographic binding contract is defined in [Replay Registry D4 Artifact Signature Verification v1](replay-registry-d4-artifact-verifier-v1.md). Passing that verifier proves only one artifact's content, issuer-policy, time, and signature checks; it does not qualify any provider.


A separate verifier must:

1. Retrieve each artifact by immutable locator and recompute its SHA-256 digest.
2. Verify the issuer signature against an independently provisioned trust root and verify the issuer's authority for the stated evidence kind.
3. Check evidence issue/expiry times against trusted current time and reject stale, revoked, or unverifiable attestations.
4. Query provider control planes directly to enumerate effective administrators, inherited groups, support access, deployment identities, backup/restore principals, and key-custody policies.
5. Compute the cross-role privileged-principal intersection using the canonical fingerprint profile; any intersection is a hard failure.
6. Execute Witness atomic-append/concurrency/retry/restart drills and Anchor signature/retention/range-read/idempotency drills against isolated non-production resources.
7. Execute Key Authority one-time authorization, key rotation/revocation, and historical verification drills.
8. Publish a signed third-domain observation of exact Anchor and Keyset checkpoint heads, then restore a deliberately stale test snapshot and prove rollback detection without modifying authoritative history.
9. Preserve verifier output, exact tested SHAs, configuration digests, test run IDs, and artifact hashes in an append-only qualification record.

Any missing, stale, contradictory, provider-self-asserted-only, or unverifiable evidence leaves the affected role `UNKNOWN` or `INCOMPLETE`. A failed security invariant is `QUARANTINED`. No fallback to a local Worker, shared database, or another authority is permitted.

## 7. Security and implementation limits

- The manifest contains opaque identifiers and evidence references only; never include credentials, private keys, raw identity attributes, or unredacted provider logs.
- The structural validator uses exact own-data-property schemas and fails closed. Schema version 2 adds an explicit, unique authority domain_id and requires each artifact issuer reference to resolve to a declared authority domain; cryptographic issuer authorization remains an external-verifier responsibility. It is not an authenticator or an IAM policy evaluator.
- Test fixtures use synthetic identifiers and hashes. They are not provider evidence and must never be copied into a qualification submission.
- D4 remains blocked until all five roles have externally verified evidence and the independent observer proves rollback detection.
- D5 Staging remains a separate gate requiring explicit authorization. This change does not authorize Staging, deployment, migration, or production use.
- `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.

## 8. TDD acceptance coverage

The accompanying unit tests cover complete-but-not-qualified manifests, partial submissions, missing evidence, shared admin domains, shared privileged principals, third-domain provider reuse, artifact-kind mismatch, artifact reuse, unreferenced artifacts, unknown fields, accessor/inherited-property rejection, duplicate roles, invalid hashes, and invalid validity intervals.

These are structural preflight tests only. They do not count as the provider-boundary, multi-process, backup/restore, HSM/KMS, or independent administration evidence required by D4.
