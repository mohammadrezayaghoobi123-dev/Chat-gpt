import copy
import json
import subprocess
import pathlib
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import run_gitleaks_line_necessity as runner

from validate_gitleaks_allowlists import (
    EXPECTED_LINE_EXCEPTIONS,
    build_single_exception_necessity_config,
    verify_single_exception_necessity_report,
)


class SingleExceptionNecessityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)

    def test_removing_one_exception_preserves_every_other_policy_entry(self):
        description = next(iter(EXPECTED_LINE_EXCEPTIONS))
        reduced = build_single_exception_necessity_config(self.config, description)
        original = self.config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 49)
        self.assertEqual(len(remaining), 48)
        self.assertEqual(
            {entry["description"] for entry in original}
            - {entry["description"] for entry in remaining},
            {description},
        )
        self.assertEqual(
            [entry for entry in original if entry["description"] != description],
            remaining,
        )

    def test_unknown_or_ambiguous_exception_cannot_generate_a_scan(self):
        for description in ("unknown exception", next(iter(EXPECTED_LINE_EXCEPTIONS))):
            malformed = copy.deepcopy(self.config)
            if description != "unknown exception":
                target = next(item for item in malformed["allowlists"] if item["description"] == description)
                malformed["allowlists"].append(copy.deepcopy(target))
            with self.subTest(description=description):
                with self.assertRaises(ValueError):
                    build_single_exception_necessity_config(malformed, description)

    def test_runner_executes_one_isolated_scan_for_every_pinned_exception(self):
        commands = []

        def fake_gitleaks(command, *, cwd, capture_output, text, check):
            commands.append(command)
            config_path = pathlib.Path(command[command.index("--config") + 1])
            with config_path.open("rb") as handle:
                reduced = tomllib.load(handle)
            observed_descriptions = {item["description"] for item in reduced["allowlists"]}
            removed = set(EXPECTED_LINE_EXCEPTIONS) - observed_descriptions
            self.assertEqual(len(removed), 1)
            description = next(iter(removed))
            commit, path, line_number = EXPECTED_LINE_EXCEPTIONS[description]
            log_option = next(item for item in command if item.startswith("--log-opts="))
            self.assertEqual(
                log_option,
                f"--log-opts={commit}^..{commit} -- {path}",
            )
            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            report_path.write_text(
                json.dumps([{
                    "Commit": commit,
                    "File": path,
                    "RuleID": "generic-api-key",
                    "StartLine": line_number,
                    "StartColumn": 2,
                    "EndLine": line_number,
                    "EndColumn": 20,
                    "Secret": "SYNTHETIC_TEST_ONLY",
                }]),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(command, 2, "", "")

        with tempfile.TemporaryDirectory() as directory:
            workspace = pathlib.Path(directory) / "necessity"
            with mock.patch.object(runner, "_git_object_exists", return_value=True):
                with mock.patch.object(runner.subprocess, "run", side_effect=fake_gitleaks):
                    status, evidence = runner.run_necessity_matrix(
                        gitleaks_bin="gitleaks-test-double",
                        config_path=ROOT / ".gitleaks.toml",
                        repo_root=ROOT,
                        workspace=workspace,
                    )
            self.assertEqual(status, 0)
            self.assertEqual(len(evidence), len(EXPECTED_LINE_EXCEPTIONS))
            self.assertEqual(len(commands), len(EXPECTED_LINE_EXCEPTIONS))
            self.assertTrue((workspace / "causal-necessity-evidence.json").is_file())
            self.assertTrue(all("Secret" not in item for item in evidence))

    def test_causal_scan_requires_one_exact_finding_for_the_pinned_source(self):
        description, (commit, path, line_number) = next(iter(EXPECTED_LINE_EXCEPTIONS.items()))
        finding = {
            "Commit": commit,
            "File": path,
            "RuleID": "generic-api-key",
            "StartLine": line_number,
            "StartColumn": 5,
            "EndLine": line_number,
            "EndColumn": 37,
        }
        self.assertEqual(
            verify_single_exception_necessity_report(
                [finding], commit=commit, path=path, line_number=line_number
            ),
            [],
        )
        self.assertTrue(
            verify_single_exception_necessity_report(
                [], commit=commit, path=path, line_number=line_number
            )
        )
        self.assertTrue(
            verify_single_exception_necessity_report(
                [finding, finding], commit=commit, path=path, line_number=line_number
            )
        )
        moved = dict(finding, StartLine=line_number + 1)
        self.assertTrue(
            verify_single_exception_necessity_report(
                [moved], commit=commit, path=path, line_number=line_number
            )
        )
        unrelated = dict(finding, Secret="MUST_NOT_BE_EMITTED")
        errors = verify_single_exception_necessity_report(
            [unrelated], commit=commit, path=path, line_number=line_number
        )
        self.assertEqual(errors, [])
        self.assertNotIn("MUST_NOT_BE_EMITTED", "\n".join(errors))


if __name__ == "__main__":
    unittest.main()
