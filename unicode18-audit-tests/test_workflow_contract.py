"""Regression test proving the acquisition workflow has an enforceable contract."""

import unittest
from pathlib import Path

try:
    from workflow_contract import validate_workflow_contract
except ImportError:
    validate_workflow_contract = None


class WorkflowContractRedTest(unittest.TestCase):
    def test_acquisition_workflow_contract_is_enforced(self):
        self.assertIsNotNone(
            validate_workflow_contract,
            "workflow_contract.validate_workflow_contract must exist to reject bypasses",
        )
        root = Path(__file__).resolve().parents[1]
        acquisition = (
            root / ".github/workflows/unicode18-raw-byte-acquisition.yml"
        ).read_text(encoding="utf-8")
        mutation = (
            root / ".github/workflows/unicode18-source-lock-tests.yml"
        ).read_text(encoding="utf-8")
        validate_workflow_contract(acquisition, mutation)


if __name__ == "__main__":
    unittest.main(verbosity=2)
