"""Static contract tests for the pinned manifest provenance workflow."""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github/workflows/unicode18-source-lock-attestation.yml"
MUTATION_WORKFLOW_PATH = ROOT / ".github/workflows/unicode18-source-lock-tests.yml"

REPOSITORY = "mohammadrezayaghoobi123-dev/Chat-gpt"
BRANCH = "remediation/r1-u7-c-source-lock-tests"
MANIFEST_PATH = (
    "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"
)
ATTEST_ACTION_SHA = "1e69f48acb82d1966a394da916b4c1698aa569d6"
GH_VERSION = "2.102.0"
GH_DEB_SHA256 = "7e54a307f90afdc59796c325ec0c49fb09e6c18537727207a8ac7513584ea5b0"


class ManifestAttestationWorkflowTests(unittest.TestCase):
    def test_pinned_workflow_attests_only_after_source_lock_preflight(self):
        self.assertTrue(
            WORKFLOW_PATH.is_file(),
            "a dedicated manifest attestation workflow must exist",
        )
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        mutation = MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")

        for required in (
            f'      - "{BRANCH}"',
            f'      - "{MANIFEST_PATH}"',
            "contents: read",
            "id-token: write",
            "attestations: write",
            "ref: ${{ github.sha }}",
            "persist-credentials: false",
            "validate_workflow_contract",
            "verify_manifest_bytes",
            f"uses: actions/attest@{ATTEST_ACTION_SHA}",
            f"subject-path: {MANIFEST_PATH}",
            f'      GH_VERSION: "{GH_VERSION}"',
            GH_DEB_SHA256,
            "gh attestation verify",
            '--repo "$GITHUB_REPOSITORY"',
            '--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/unicode18-source-lock-attestation.yml"',
            f"--source-ref \"$GITHUB_REF\"",
            f"--source-digest \"$GITHUB_SHA\"",
        ):
            with self.subTest(required=required):
                self.assertIn(required, workflow)

        self.assertLess(
            workflow.index("validate_workflow_contract"),
            workflow.index("uses: actions/attest@"),
        )
        self.assertLess(
            workflow.index("verify_manifest_bytes"),
            workflow.index("uses: actions/attest@"),
        )
        self.assertLess(
            workflow.index("uses: actions/attest@"),
            workflow.index("gh attestation verify"),
        )
        self.assertIn(
            '      - ".github/workflows/unicode18-source-lock-attestation.yml"',
            mutation,
            "mutation CI must rerun when the provenance workflow changes",
        )

    def test_attestation_workflow_never_targets_main_or_integration(self):
        self.assertTrue(WORKFLOW_PATH.is_file())
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertNotIn('"main"', workflow)
        self.assertNotIn('"integration/master-brain-unification-2026-11-15"', workflow)
        self.assertNotIn("workflow_dispatch:", workflow)
        self.assertNotIn("schedule:", workflow)


if __name__ == "__main__":
    unittest.main(verbosity=2)
