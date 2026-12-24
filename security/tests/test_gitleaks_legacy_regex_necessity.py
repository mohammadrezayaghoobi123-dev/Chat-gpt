import json
import pathlib
import re
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import run_gitleaks_legacy_regex_necessity as runner
from validate_gitleaks_allowlists import EXPECTED_FIXTURES, EXPECTED_LINE_EXCEPTIONS


class LegacyRegexNecessityRunnerTests(unittest.TestCase):
    def test_runner_uses_ordered_minimal_cover_and_never_leaves_empty_regex_scope(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            original = tomllib.load(handle)
        excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
        entries = [
            item for item in original["allowlists"]
            if item.get("description") not in excluded and len(item.get("regexes", [])) > 1
        ]
        by_commit = {
            entry["commits"][0]: entry for entry in entries
        }
        last_pattern_by_commit = {}
        commands = []
        real_run = subprocess.run

        def fake_run(command, **kwargs):
            if command[0] == "git":
                if command[1] == "rev-parse":
                    return subprocess.CompletedProcess(command, 0, "parent-sha\\n", "")
                return real_run(command, **kwargs)
            if command[0] != "gitleaks-test-double":
                raise AssertionError("unexpected subprocess command")

            commands.append(command)
            config_path = pathlib.Path(command[command.index("--config") + 1])
            with config_path.open("rb") as handle:
                reduced = tomllib.load(handle)
            log_option = next(item for item in command if item.startswith("--log-opts="))
            commit = log_option.removeprefix("--log-opts=").split("^..", 1)[0]
            entry = by_commit[commit]
            active = next(
                (item for item in reduced["allowlists"] if item.get("description") == entry["description"]),
                None,
            )
            for item in reduced["allowlists"]:
                if item.get("description") in {value["description"] for value in entries}:
                    self.assertTrue(item.get("regexes"), "an active entry must never retain commit/path scope with no regex")

            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            if active is not None:
                self.assertTrue(active["regexes"])
                if len(active["regexes"]) == 1:
                    last_pattern_by_commit[commit] = active["regexes"][0]
                report_path.write_text("[]\n", encoding="utf-8")
                return subprocess.CompletedProcess(command, 0, "", "")

            pattern = last_pattern_by_commit[commit]
            path_pattern = entry["paths"][0]
            source_path = re.sub(r"\\(.)", r"\1", path_pattern[1:-1])
            source = real_run(
                ["git", "show", f"{commit}:{source_path}"],
                cwd=ROOT, capture_output=True, text=True, check=True,
            ).stdout.splitlines()
            matching_lines = [
                index for index, line in enumerate(source, start=1)
                if re.search(pattern, line)
            ]
            self.assertTrue(matching_lines, "the final active predicate must match its pinned source")
            line_number = matching_lines[0]
            report_path.write_text(json.dumps([{
                "Commit": commit,
                "File": source_path,
                "RuleID": entry["targetRules"][0],
                "StartLine": line_number,
                "StartColumn": 1,
                "EndLine": line_number,
                "EndColumn": 2,
            }]), encoding="utf-8")
            return subprocess.CompletedProcess(command, 2, "", "")

        with tempfile.TemporaryDirectory() as directory:
            workspace = pathlib.Path(directory) / "legacy-regex"
            with (
                mock.patch.object(runner, "GITLEAKS_COMMAND", "gitleaks-test-double"),
                mock.patch.object(runner, "verify_legacy_allowlist_necessity_report", return_value=[]),
                mock.patch.object(runner.subprocess, "run", side_effect=fake_run),
            ):
                    status, evidence = runner.run_regex_necessity_matrix(
                        config_path=ROOT / ".gitleaks.toml",
                        repo_root=ROOT,
                        workspace=workspace,
                    )

            self.assertEqual(status, 1)
            self.assertEqual(len(commands), 2)
            self.assertEqual(len(evidence), 2)
            self.assertEqual(sum(item["status"] == "REDUNDANT" for item in evidence), 1)
            self.assertEqual(sum(item["status"] == "NECESSARY" for item in evidence), 1)
            self.assertTrue((workspace / "legacy-regex-predicate-necessity-evidence.json").is_file())
            persisted = json.loads(
                (workspace / "legacy-regex-predicate-necessity-evidence.json").read_text(encoding="utf-8")
            )
            self.assertEqual(persisted, evidence)
            self.assertTrue(all("Secret" not in item and "Match" not in item for item in evidence))


if __name__ == "__main__":
    unittest.main()
