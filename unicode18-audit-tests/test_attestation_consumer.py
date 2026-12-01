import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from attestation_consumer import (
    build_verify_command,
    load_pinned_policy,
    validate_verification_output,
    verify_consumer_attestation,
)

REPOSITORY = "mohammadrezayaghoobi123-dev/Chat-gpt"
MANIFEST_PATH = "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"
MANIFEST_SHA256 = "3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51"
STABLE_SHA256 = "965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c"
SOURCE_COMMIT = "dc84fe1b66621e90e91359d0a9cdb6ed88a1f657"
SOURCE_REF = "refs/heads/remediation/r1-u7-c-source-lock-tests"
WORKFLOW = REPOSITORY + "/.github/workflows/unicode18-source-lock-attestation.yml"
PREDICATE = "https://slsa.dev/provenance/v1"


def policy_document(subject_sha256=MANIFEST_SHA256):
    return {
        "schema_version": 1,
        "policy_id": "UNICODE18-MANIFEST-CONSUMER-TRUST-V1",
        "subject": {"path": MANIFEST_PATH, "sha256": subject_sha256},
        "source": {
            "repository": REPOSITORY,
            "ref": SOURCE_REF,
            "commit": SOURCE_COMMIT,
        },
        "signer": {"workflow": WORKFLOW, "minimum_gh_cli_version": "2.106.0"},
        "predicate_type": PREDICATE,
        "stable_manifest_sha256": STABLE_SHA256,
        "attestation_record": {
            "github_attestation_id": "74518484",
            "rekor_log_index": 4199971439,
        },
        "trust_assessment": {
            "exact_manifest_subject": "SUPPORTED",
            "exact_source_provenance": "SUPPORTED_FOR_PINNED_COMMIT",
            "independent_repository_trust_root": "PARTIAL",
            "consumer_acceptance": "REQUIRES_EXTERNAL_POLICY_PIN",
            "automatic_acceptance": False,
        },
    }


def report_document(subject_sha256=MANIFEST_SHA256, rekor_log_index=4199971439, timestamp_type="Tlog"):
    return [{
        "attestation": {
            "bundle": {
                "verificationMaterial": {
                    "tlogEntries": [{"logIndex": str(rekor_log_index)}]
                }
            }
        },
        "verificationResult": {
            "signature": {"certificate": {"subject": "workflow identity"}},
            "verifiedTimestamps": [
                {"type": timestamp_type, "uri": "https://rekor.sigstore.dev", "timestamp": "2026-11-25T00:00:00Z"}
            ],
            "statement": {
                "subject": [{"name": MANIFEST_PATH, "digest": {"sha256": subject_sha256}}],
                "predicateType": PREDICATE,
                "predicate": {},
            },
        }
    }]


class AttestationConsumerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.policy_path = self.root / "policy.json"
        self.manifest_path = self.root / MANIFEST_PATH
        self.manifest_path.parent.mkdir(parents=True)
        self.manifest_bytes = b"approved manifest fixture"
        self.manifest_path.write_bytes(self.manifest_bytes)
        self.policy = policy_document(hashlib.sha256(self.manifest_bytes).hexdigest())
        self.policy_path.write_text(json.dumps(self.policy, sort_keys=True), encoding="utf-8")
        self.policy_digest = hashlib.sha256(self.policy_path.read_bytes()).hexdigest()

    def tearDown(self):
        self.temp.cleanup()

    def test_requires_an_out_of_band_policy_digest(self):
        with self.assertRaisesRegex(ValueError, "out-of-band"):
            load_pinned_policy(self.policy_path, None)

    def test_rejects_modified_policy_when_external_digest_is_stale(self):
        self.policy_path.write_text(self.policy_path.read_text() + " ", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "policy SHA-256 mismatch"):
            load_pinned_policy(self.policy_path, self.policy_digest)

    def test_rejects_duplicate_json_keys(self):
        raw = b'{"schema_version":1,"schema_version":1}'
        self.policy_path.write_bytes(raw)
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            load_pinned_policy(self.policy_path, hashlib.sha256(raw).hexdigest())

    def test_rejects_noncanonical_or_incomplete_policy_identity(self):
        doc = policy_document()
        doc["source"]["commit"] = "0" * 40
        self.policy_path.write_text(json.dumps(doc), encoding="utf-8")
        digest = hashlib.sha256(self.policy_path.read_bytes()).hexdigest()
        with self.assertRaisesRegex(ValueError, "source commit"):
            load_pinned_policy(self.policy_path, digest)

    def test_rejects_boolean_instead_of_integer_schema_version(self):
        doc = policy_document()
        doc["schema_version"] = True
        self.policy_path.write_text(json.dumps(doc), encoding="utf-8")
        digest = hashlib.sha256(self.policy_path.read_bytes()).hexdigest()
        with self.assertRaisesRegex(ValueError, "schema version"):
            load_pinned_policy(self.policy_path, digest)

    def test_builds_exact_fail_closed_gh_command(self):
        command = build_verify_command(policy_document(), self.manifest_path)
        self.assertEqual(command[0:3], ["gh", "attestation", "verify"])
        self.assertIn("--repo", command)
        self.assertIn(REPOSITORY, command)
        self.assertIn("--signer-workflow", command)
        self.assertIn(WORKFLOW, command)
        self.assertIn("--source-ref", command)
        self.assertIn(SOURCE_REF, command)
        self.assertIn("--source-digest", command)
        self.assertIn(SOURCE_COMMIT, command)
        self.assertIn("--predicate-type", command)
        self.assertIn(PREDICATE, command)
        self.assertIn("--format", command)
        self.assertIn("json", command)

    def test_accepts_exact_subject_identity_and_verified_timestamp(self):
        result = validate_verification_output(
            json.dumps(report_document()), policy_document()
        )
        self.assertEqual(result["verified_attestations"], 1)
        self.assertEqual(result["subject_sha256"], MANIFEST_SHA256)

    def test_accepts_subject_basename_when_digest_is_exact(self):
        report = report_document()
        report[0]["verificationResult"]["statement"]["subject"][0]["name"] = Path(MANIFEST_PATH).name
        result = validate_verification_output(json.dumps(report), policy_document())
        self.assertEqual(result["subject_sha256"], MANIFEST_SHA256)

    def test_reports_sanitized_shape_when_subject_does_not_match(self):
        report = report_document()
        report[0]["verificationResult"]["statement"]["subject"][0]["name"] = "unexpected-name"
        with self.assertRaisesRegex(ValueError, "output_shape=.*unexpected-name"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_subject_digest_substitution(self):
        report = report_document()
        report[0]["verificationResult"]["statement"]["subject"][0]["digest"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "no verified attestation matches the pinned subject"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_unexpected_predicate(self):
        report = report_document()
        report[0]["verificationResult"]["statement"]["predicateType"] = "https://example.invalid/predicate"
        with self.assertRaisesRegex(ValueError, "no verified attestation matches the pinned subject"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_substituted_rekor_log_index(self):
        report = report_document(rekor_log_index=4199971440)
        with self.assertRaisesRegex(ValueError, "pinned Rekor log index"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_missing_signed_bundle_log_entries(self):
        report = report_document()
        report[0]["attestation"]["bundle"]["verificationMaterial"]["tlogEntries"] = []
        with self.assertRaisesRegex(ValueError, "no transparency-log entries"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_timestamp_authority_without_verified_rekor_timestamp(self):
        report = report_document(timestamp_type="TimestampAuthority")
        with self.assertRaisesRegex(ValueError, "no verified transparency-log timestamp"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_accepts_exact_pinned_rekor_log_index_from_signed_bundle(self):
        report = report_document(rekor_log_index="4199971439")
        result = validate_verification_output(json.dumps(report), policy_document())
        self.assertEqual(result["rekor_log_index"], 4199971439)
        self.assertEqual(result["verified_tlog_timestamps"], 1)

    def test_rejects_missing_verified_transparency_timestamp(self):
        report = report_document()
        report[0]["verificationResult"]["verifiedTimestamps"] = []
        with self.assertRaisesRegex(ValueError, "verified transparency timestamp"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_missing_certificate_identity(self):
        report = report_document()
        report[0]["verificationResult"]["signature"]["certificate"] = {}
        with self.assertRaisesRegex(ValueError, "certificate identity"):
            validate_verification_output(json.dumps(report), policy_document())

    def test_rejects_empty_verification_result(self):
        with self.assertRaisesRegex(ValueError, "no verification results"):
            validate_verification_output("[]", policy_document())

    def test_verifier_rejects_artifact_digest_mismatch_before_cli(self):
        self.manifest_path.write_bytes(b"tampered")
        runner = Mock()
        with self.assertRaisesRegex(ValueError, "artifact SHA-256 mismatch"):
            verify_consumer_attestation(
                self.policy_path, self.policy_digest, self.root, runner=runner
            )
        runner.assert_not_called()

    def test_verifier_runs_version_gate_then_exact_cli_verification(self):
        runner = Mock(side_effect=[
            Mock(returncode=0, stdout="gh version 2.106.0 (2026-11-10)\n", stderr=""),
            Mock(returncode=0, stdout=json.dumps(report_document(self.policy["subject"]["sha256"])), stderr=""),
        ])
        result = verify_consumer_attestation(
            self.policy_path, self.policy_digest, self.root, runner=runner
        )
        self.assertEqual(result["verified_attestations"], 1)
        self.assertEqual(runner.call_count, 2)
        self.assertEqual(runner.call_args_list[1].args[0][0:3], ["gh", "attestation", "verify"])

    def test_verifier_rejects_policy_change_during_verification(self):
        def runner(command, **kwargs):
            if command == ["gh", "version"]:
                return Mock(returncode=0, stdout="gh version 2.106.0\n", stderr="")
            self.policy_path.write_text(self.policy_path.read_text() + " ", encoding="utf-8")
            return Mock(
                returncode=0,
                stdout=json.dumps(report_document(self.policy["subject"]["sha256"])),
                stderr="",
            )

        with self.assertRaisesRegex(ValueError, "policy changed during verification"):
            verify_consumer_attestation(
                self.policy_path, self.policy_digest, self.root, runner=runner
            )

    def test_verifier_rejects_manifest_change_during_verification(self):
        def runner(command, **kwargs):
            if command == ["gh", "version"]:
                return Mock(returncode=0, stdout="gh version 2.106.0\n", stderr="")
            self.manifest_path.write_bytes(b"tampered during verification")
            return Mock(
                returncode=0,
                stdout=json.dumps(report_document(self.policy["subject"]["sha256"])),
                stderr="",
            )

        with self.assertRaisesRegex(ValueError, "artifact changed during verification"):
            verify_consumer_attestation(
                self.policy_path, self.policy_digest, self.root, runner=runner
            )

    def test_verifier_rejects_outdated_gh_cli(self):
        runner = Mock(return_value=Mock(returncode=0, stdout="gh version 2.101.0\n", stderr=""))
        with self.assertRaisesRegex(RuntimeError, "below policy minimum"):
            verify_consumer_attestation(
                self.policy_path, self.policy_digest, self.root, runner=runner
            )
        self.assertEqual(runner.call_count, 1)

    def test_verifier_fails_closed_when_gh_verification_fails(self):
        runner = Mock(side_effect=[
            Mock(returncode=0, stdout="gh version 2.106.0\n", stderr=""),
            Mock(returncode=1, stdout="", stderr="verification failed"),
        ])
        with self.assertRaisesRegex(RuntimeError, "gh attestation verify failed"):
            verify_consumer_attestation(
                self.policy_path, self.policy_digest, self.root, runner=runner
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
