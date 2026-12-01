"""Repository contract tests for the pinned attestation consumer."""

import hashlib
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github/workflows/unicode18-source-lock-tests.yml"
POLICY_PATH = ROOT / "docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json"
POLICY_SHA256 = "0595cce954566d7dc2d7c7339c14b51649a8421c0be2cc35b9c8c88187d6e7ae"
GH_VERSION = "2.106.0"
GH_DEB_SHA256 = "d76d387b8fe7619b9b7bfdf40883fa2b38f6e80cf773a3f4b1fcd5e8070ab346"


class AttestationConsumerContractTests(unittest.TestCase):
    def test_policy_digest_and_ci_pin_are_identical(self):
        self.assertTrue(POLICY_PATH.is_file(), "consumer policy must exist")
        actual = hashlib.sha256(POLICY_PATH.read_bytes()).hexdigest()
        self.assertEqual(actual, POLICY_SHA256)
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn(f'UNICODE18_TRUST_POLICY_SHA256: "{POLICY_SHA256}"', workflow)

    def test_ci_verifies_attestations_with_read_only_permission(self):
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("attestations: read", workflow)
        self.assertIn('GH_VERSION: "2.106.0"', workflow)
        self.assertIn(GH_DEB_SHA256, workflow)
        self.assertIn("attestation_consumer.py", workflow)
        self.assertIn("--policy docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json", workflow)

    def test_policy_path_is_a_mutation_ci_trigger(self):
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn(
            '      - "docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json"',
            workflow,
        )

    def test_ci_is_branch_scoped_and_has_no_write_permissions(self):
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn('      - "remediation/r1-u7-c-source-lock-tests"', workflow)
        self.assertNotIn('      - "main"', workflow)
        self.assertNotIn('      - "integration/master-brain-unification-2026-11-15"', workflow)
        self.assertNotIn("workflow_dispatch:", workflow)
        self.assertNotIn("schedule:", workflow)
        self.assertIn("persist-credentials: false", workflow)
        self.assertNotIn("contents: write", workflow)
        self.assertNotIn("attestations: write", workflow)
        self.assertIn("GH_TOKEN: " + chr(36) + "{{ github.token }}", workflow)

    def test_consumer_binds_the_exact_rekor_entry_from_the_verified_bundle(self):
        verifier = (ROOT / "unicode18-audit-tests/attestation_consumer.py").read_text(encoding="utf-8")
        self.assertIn('verification_material.get("tlogEntries")', verifier)
        self.assertIn('entry.get("logIndex"), expected_log_index', verifier)
        self.assertIn('timestamp.get("type") == "Tlog"', verifier)
        self.assertIn('"rekor_log_index": expected_log_index', verifier)

    def test_consumer_policy_declares_external_pin_requirement(self):
        policy = POLICY_PATH.read_text(encoding="utf-8")
        self.assertIn('"independent_repository_trust_root": "PARTIAL"', policy)
        self.assertIn('"consumer_acceptance": "REQUIRES_EXTERNAL_POLICY_PIN"', policy)
        self.assertIn('"automatic_acceptance": false', policy)


if __name__ == "__main__":
    unittest.main(verbosity=2)
