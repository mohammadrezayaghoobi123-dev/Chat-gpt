import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import run_gitleaks_legacy_regex_necessity as runner


class LegacyRegexNecessityRunnerTests(unittest.TestCase):
    def test_runner_scans_all_predicates_and_records_redundancy_without_claiming_pass(self):
        commands = []

        def fake_run(command, **kwargs):
            if command[0] == "git":
                return subprocess.CompletedProcess(command, 0, "parent-sha\n", "")
            if command[0] != "gitleaks-test-double":
                raise AssertionError("unexpected subprocess command")
            commands.append(command)
            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            report_path.write_text("[]\\n", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0, "", "")

        with tempfile.TemporaryDirectory() as directory:
            workspace = pathlib.Path(directory) / "legacy-regex"
            with mock.patch.object(runner.subprocess, "run", side_effect=fake_run):
                status, evidence = runner.run_regex_necessity_matrix(
                    gitleaks_bin="gitleaks-test-double",
                    config_path=ROOT / ".gitleaks.toml",
                    repo_root=ROOT,
                    workspace=workspace,
                )

            self.assertEqual(status, 1)
            self.assertEqual(len(commands), 13)
            self.assertEqual(len(evidence), 13)
            self.assertTrue(all(item["status"] == "REDUNDANT" for item in evidence))
            self.assertTrue(all(item["finding_count"] == 0 for item in evidence))
            self.assertTrue((workspace / "legacy-regex-predicate-necessity-evidence.json").is_file())
            persisted = json.loads(
                (workspace / "legacy-regex-predicate-necessity-evidence.json").read_text(encoding="utf-8")
            )
            self.assertEqual(persisted, evidence)
            self.assertTrue(all("Secret" not in item and "Match" not in item for item in evidence))


if __name__ == "__main__":
    unittest.main()
