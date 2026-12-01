"""Adversarial regression tests for the live acquisition workflow contract."""

import unittest
from pathlib import Path

from workflow_contract import validate_workflow_contract


class WorkflowContractMutationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(__file__).resolve().parents[1]
        cls.acquisition = (
            cls.root / ".github/workflows/unicode18-raw-byte-acquisition.yml"
        ).read_text(encoding="utf-8")
        cls.mutation = (
            cls.root / ".github/workflows/unicode18-source-lock-tests.yml"
        ).read_text(encoding="utf-8")

    def assert_rejected(self, acquisition=None, mutation=None, expected=None):
        with self.assertRaisesRegex(ValueError, expected):
            validate_workflow_contract(
                self.acquisition if acquisition is None else acquisition,
                self.mutation if mutation is None else mutation,
            )

    def test_accepts_current_fail_closed_contract(self):
        validate_workflow_contract(self.acquisition, self.mutation)

    def test_rejects_floating_checkout_reference(self):
        changed = self.acquisition.replace(
            "ref: ${{ github.sha }}",
            "ref: remediation/r1-u7-c-source-lock-tests",
            1,
        )
        self.assert_rejected(
            acquisition=changed,
            expected="checkout must use the triggering commit SHA",
        )

    def test_rejects_manifest_preflight_bypass(self):
        changed = self.acquisition.replace(
            "source_lock.verify_manifest_bytes(",
            "source_lock.skip_manifest_verification(",
            1,
        )
        self.assert_rejected(
            acquisition=changed,
            expected="manifest preflight must use source_lock",
        )

    def test_rejects_gate_that_exists_only_in_a_comment(self):
        changed = self.acquisition.replace(
            "                  source_lock.verify_acquisition(",
            "                  # source_lock.verify_acquisition(",
            1,
        )
        self.assert_rejected(
            acquisition=changed,
            expected="must be an executable top-level verification call",
        )

    def test_rejects_acquisition_gate_bypass(self):
        changed = self.acquisition.replace(
            "source_lock.verify_acquisition(",
            "source_lock.skip_acquisition_verification(",
            1,
        )
        self.assert_rejected(
            acquisition=changed,
            expected="acquired bytes must pass the source-lock gate",
        )

    def test_rejects_supported_status_before_gate(self):
        success = '                  report["status"] = "SUPPORTED"\n'
        gate = "                  source_lock.verify_acquisition(\n"
        self.assertEqual(self.acquisition.count(success), 1)
        self.assertEqual(self.acquisition.count(gate), 1)
        changed = self.acquisition.replace(success, "", 1)
        changed = changed.replace(gate, success + gate, 1)
        self.assert_rejected(
            acquisition=changed,
            expected="the lock gate must precede a SUPPORTED report",
        )

    def test_rejects_failure_handler_without_reraise(self):
        failure_tail = "                  emit_report(report)\n                  raise\n"
        self.assertEqual(self.acquisition.count(failure_tail), 1)
        changed = self.acquisition.replace(failure_tail, "                  emit_report(report)\n", 1)
        self.assert_rejected(
            acquisition=changed,
            expected="failure handler must emit BLOCKED evidence and re-raise",
        )

    def test_source_lock_changes_trigger_live_acquisition(self):
        changed = self.acquisition.replace(
            '      - "unicode18-audit-tests/source_lock.py"\n', "", 1
        )
        self.assert_rejected(
            acquisition=changed,
            expected="source-lock verifier changes must trigger live acquisition",
        )

    def test_manifest_changes_trigger_live_acquisition(self):
        changed = self.acquisition.replace(
            '      - "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"\n',
            "",
            1,
        )
        self.assert_rejected(
            acquisition=changed,
            expected="manifest changes must trigger live acquisition",
        )

    def test_mutation_tests_trigger_when_acquisition_workflow_changes(self):
        changed = self.mutation.replace(
            '      - ".github/workflows/unicode18-raw-byte-acquisition.yml"\n',
            "",
            1,
        )
        self.assert_rejected(
            mutation=changed,
            expected="mutation workflow must rerun on acquisition workflow changes",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
