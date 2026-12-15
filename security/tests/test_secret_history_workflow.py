import pathlib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "secret-history-scan.yml"


class SecretHistoryWorkflowTests(unittest.TestCase):
    def test_secret_history_scan_uses_license_free_pinned_oss_cli(self):
        workflow = WORKFLOW.read_text(encoding="utf-8")

        self.assertNotIn("gitleaks/gitleaks-action", workflow)
        self.assertNotIn("GITLEAKS_LICENSE", workflow)
        self.assertNotIn("go install", workflow)
        self.assertNotIn("actions/setup-go", workflow)
        self.assertIn("gitleaks_8.30.1_linux_x64.tar.gz", workflow)
        self.assertIn("551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb", workflow)
        self.assertIn("sha256sum --check --status", workflow)
        self.assertIn("curl --fail --location", workflow)
        self.assertIn("--proto '=https' --proto-redir '=https'", workflow)
        self.assertIn("tar -xzf", workflow)
        self.assertIn("/tmp/gitleaks-8.30.1/gitleaks", workflow)
        self.assertIn('"$GITLEAKS_BIN" git', workflow)
        self.assertIn("Scan pull request change range", workflow)
        self.assertIn("Scan every two-parent merge resolution diff", workflow)
        self.assertIn("Scan every fetched Git ref and reachable commit", workflow)

        install = workflow.index("Install pinned Gitleaks OSS CLI")
        pull_range = workflow.index("Scan pull request change range")
        merge_scan = workflow.index("Scan every two-parent merge resolution diff")
        history_scan = workflow.index("Scan every fetched Git ref and reachable commit")
        self.assertLess(install, pull_range)
        self.assertLess(pull_range, merge_scan)
        self.assertLess(merge_scan, history_scan)


if __name__ == "__main__":
    unittest.main()
