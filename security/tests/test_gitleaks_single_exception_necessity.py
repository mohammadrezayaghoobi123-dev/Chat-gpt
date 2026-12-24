import copy
import json
import re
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
import run_gitleaks_legacy_necessity as legacy_runner

from validate_gitleaks_allowlists import (
    EXPECTED_LINE_EXCEPTIONS,
    build_single_exception_necessity_config,
    build_single_legacy_allowlist_necessity_config,
    verify_single_exception_necessity_report,
    verify_necessity_report,
    verify_legacy_allowlist_necessity_report,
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
        self.assertEqual(len(original), 50)
        self.assertEqual(len(remaining), 49)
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

    def test_independent_source_oracle_reconstructs_all_seven_coordinates(self):
        manifest = runner.build_independent_source_manifest(ROOT)
        self.assertEqual(len(manifest), len(EXPECTED_LINE_EXCEPTIONS))
        fields = {
            "Commit", "File", "RuleID", "StartLine",
            "StartColumn", "EndLine", "EndColumn",
        }
        self.assertTrue(all(set(record) == fields for record in manifest))
        self.assertTrue(all("Secret" not in record and "Match" not in record and "Line" not in record for record in manifest))
        mutated = copy.deepcopy(manifest)
        mutated[0]["StartColumn"] += 1
        self.assertTrue(verify_necessity_report(mutated, manifest))

    def test_gitleaks_v8301_end_column_is_exclusive_byte_offset(self):
        manifest = runner.build_independent_source_manifest(ROOT)
        record = manifest[0]
        commit, path, line_number = next(iter(EXPECTED_LINE_EXCEPTIONS.values()))
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout.splitlines()
        source_line = source[line_number - 1]
        matches = list(re.finditer(runner.GENERIC_API_KEY_RULE_REGEX, source_line))
        self.assertEqual(len(matches), 1)
        match = matches[0]
        self.assertEqual(
            record["StartColumn"],
            len(source_line[:match.start()].encode("utf-8")) + 1,
        )
        self.assertEqual(
            record["EndColumn"],
            len(source_line[:match.end()].encode("utf-8")),
        )
        self.assertEqual((record["StartColumn"], record["EndColumn"]), (11, 69))

    def test_runner_executes_one_isolated_scan_for_every_pinned_exception(self):
        independent_manifest = runner.build_independent_source_manifest(ROOT)
        oracle_by_key = {
            (record["Commit"], record["File"], record["StartLine"]): record
            for record in independent_manifest
        }
        commands = []
        real_subprocess_run = subprocess.run

        def fake_gitleaks(command, *, cwd, capture_output, text, check):
            if command and command[0] == "git":
                return real_subprocess_run(
                    command, cwd=cwd, capture_output=capture_output, text=text, check=check
                )
            commands.append(command)
            config_path = pathlib.Path(command[command.index("--config") + 1])
            with config_path.open("rb") as handle:
                reduced = tomllib.load(handle)
            observed_descriptions = {item["description"] for item in reduced["allowlists"]}
            removed = set(EXPECTED_LINE_EXCEPTIONS) - observed_descriptions
            self.assertEqual(len(removed), 1)
            description = next(iter(removed))
            commit, path, line_number = EXPECTED_LINE_EXCEPTIONS[description]
            oracle = oracle_by_key[(commit, path, line_number)]
            log_option = next(item for item in command if item.startswith("--log-opts="))
            self.assertEqual(log_option, f"--log-opts={commit}^..{commit}")
            self.assertNotIn(" -- ", log_option)
            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            report_path.write_text(
                json.dumps([{
                    "Commit": commit,
                    "File": path,
                    "RuleID": "generic-api-key",
                    "StartLine": line_number,
                    "StartColumn": oracle["StartColumn"],
                    "EndLine": line_number,
                    "EndColumn": oracle["EndColumn"],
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

    def test_runner_fails_closed_when_scanner_columns_disagree_with_oracle(self):
        independent_manifest = runner.build_independent_source_manifest(ROOT)
        expected = independent_manifest[0]
        real_subprocess_run = subprocess.run

        def fake_gitleaks(command, *, cwd, capture_output, text, check):
            if command and command[0] == "git":
                return real_subprocess_run(
                    command, cwd=cwd, capture_output=capture_output, text=text, check=check
                )
            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            report_path.write_text(json.dumps([{
                "Commit": expected["Commit"],
                "File": expected["File"],
                "RuleID": expected["RuleID"],
                "StartLine": expected["StartLine"],
                "StartColumn": expected["StartColumn"] + 1,
                "EndLine": expected["EndLine"],
                "EndColumn": expected["EndColumn"],
            }]), encoding="utf-8")
            return subprocess.CompletedProcess(command, 2, "", "")

        with tempfile.TemporaryDirectory() as directory:
            with mock.patch.object(runner, "_git_object_exists", return_value=True):
                with mock.patch.object(runner.subprocess, "run", side_effect=fake_gitleaks):
                    status, evidence = runner.run_necessity_matrix(
                        gitleaks_bin="gitleaks-test-double",
                        config_path=ROOT / ".gitleaks.toml",
                        repo_root=ROOT,
                        workspace=pathlib.Path(directory) / "necessity",
                    )
        self.assertEqual(status, 1)
        self.assertEqual(evidence, [])

    def test_removing_one_legacy_allowlist_preserves_every_other_policy_entry(self):
        descriptions = [
            item["description"] for item in self.config["allowlists"]
            if item["description"] not in EXPECTED_LINE_EXCEPTIONS
            and not item["description"].startswith("Synthetic ephemeral HMAC test-key fixture")
        ]
        description = descriptions[0]
        reduced = build_single_legacy_allowlist_necessity_config(self.config, description)
        self.assertEqual(len(reduced["allowlists"]), 49)
        self.assertEqual(
            {item["description"] for item in self.config["allowlists"]}
            - {item["description"] for item in reduced["allowlists"]},
            {description},
        )

    def test_legacy_runner_scans_each_derived_entry_commit_scope(self):
        excluded = set(EXPECTED_LINE_EXCEPTIONS) | {
            item["description"] for item in self.config["allowlists"]
            if item["description"].startswith("Synthetic ephemeral HMAC test-key fixture")
        }
        legacy_entries = [
            item for item in self.config["allowlists"]
            if item["description"] not in excluded
        ]
        expected_scans = sum(len(item["commits"]) for item in legacy_entries)
        matching_lines = {}
        for entry in legacy_entries:
            path_pattern = entry["paths"][0]
            source_path = re.sub(r"\\(.)", r"\1", path_pattern[1:-1])
            for commit in entry["commits"]:
                source = subprocess.run(
                    ["git", "show", f"{commit}:{source_path}"],
                    cwd=ROOT, capture_output=True, text=True, check=True,
                ).stdout.splitlines()
                candidates = [
                    index for index, line in enumerate(source, start=1)
                    if any(re.search(pattern, line) for pattern in entry["regexes"])
                ]
                self.assertTrue(candidates, entry["description"])
                matching_lines[(entry["description"], commit)] = candidates[0]
        commands = []
        real_subprocess_run = subprocess.run

        def fake_gitleaks(command, *, cwd, capture_output, text, check):
            if command and command[0] == "git":
                return real_subprocess_run(
                    command, cwd=cwd, capture_output=capture_output, text=text, check=check
                )
            commands.append(command)
            config_path = pathlib.Path(command[command.index("--config") + 1])
            with config_path.open("rb") as handle:
                reduced = tomllib.load(handle)
            remaining = {item["description"] for item in reduced["allowlists"]}
            removed = {item["description"] for item in self.config["allowlists"]} - remaining
            self.assertEqual(len(removed), 1)
            description = next(iter(removed))
            entry = next(item for item in legacy_entries if item["description"] == description)
            log_option = next(item for item in command if item.startswith("--log-opts="))
            commit = log_option.removeprefix("--log-opts=").split("^..", 1)[0]
            self.assertIn(commit, entry["commits"])
            self.assertNotIn(" -- ", log_option)
            path = re.sub(r"\\(.)", r"\1", entry["paths"][0][1:-1])
            report_path = pathlib.Path(command[command.index("--report-path") + 1])
            line_number = matching_lines[(description, commit)]
            report_path.write_text(
                json.dumps([{
                    "Commit": commit,
                    "File": path,
                    "RuleID": entry["targetRules"][0],
                    "StartLine": line_number,
                    "StartColumn": 1,
                    "EndLine": line_number,
                    "EndColumn": 2,
                    "Secret": "SYNTHETIC_TEST_ONLY",
                }]),
                encoding="utf-8",
            )
            return subprocess.CompletedProcess(command, 2, "", "")

        with tempfile.TemporaryDirectory() as directory:
            workspace = pathlib.Path(directory) / "legacy"
            with mock.patch.object(legacy_runner, "_git_object_exists", return_value=True):
                with mock.patch.object(legacy_runner.subprocess, "run", side_effect=fake_gitleaks):
                    status, evidence = legacy_runner.run_legacy_necessity_matrix(
                        gitleaks_bin="gitleaks-test-double",
                        config_path=ROOT / ".gitleaks.toml",
                        repo_root=ROOT,
                        workspace=workspace,
                    )
            self.assertEqual(status, 0)
            self.assertEqual(len(evidence), expected_scans)
            self.assertEqual(len(commands), expected_scans)
            self.assertEqual(
                {item["entry_id"] for item in evidence},
                {__import__("hashlib").sha256(item["description"].encode()).hexdigest()[:16] for item in legacy_entries},
            )
            self.assertTrue((workspace / "legacy-causal-necessity-evidence.json").is_file())
            self.assertTrue(
                all("Secret" not in finding for item in evidence for finding in item["findings"])
            )

    def test_legacy_necessity_report_is_bound_to_commit_path_and_rule(self):
        entry = next(
            item for item in self.config["allowlists"]
            if item["description"] not in EXPECTED_LINE_EXCEPTIONS
            and not item["description"].startswith("Synthetic ephemeral HMAC test-key fixture")
        )
        commit = entry["commits"][0]
        path_pattern = entry["paths"][0]
        path = __import__("re").sub(r"\\(.)", r"\1", path_pattern[1:-1])
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout.splitlines()
        matching = [
            index for index, line in enumerate(source, start=1)
            if any(re.search(pattern, line) for pattern in entry["regexes"])
        ]
        self.assertTrue(matching)
        finding = {
            "Commit": commit,
            "File": path,
            "RuleID": entry["targetRules"][0],
            "StartLine": matching[0],
            "StartColumn": 1,
            "EndLine": matching[0],
            "EndColumn": 2,
        }
        self.assertEqual(
            verify_legacy_allowlist_necessity_report(
                [finding], commit=commit, entry=entry, repo_root=ROOT
            ),
            [],
        )
        self.assertTrue(
            verify_legacy_allowlist_necessity_report([], commit=commit, entry=entry)
        )
        self.assertTrue(
            verify_legacy_allowlist_necessity_report(
                [dict(finding, StartLine=1, EndLine=1)],
                commit=commit, entry=entry, repo_root=ROOT
            )
        )
        self.assertTrue(
            verify_legacy_allowlist_necessity_report(
                [dict(finding, File="outside/scope.txt")], commit=commit, entry=entry
            )
        )
        self.assertTrue(
            verify_legacy_allowlist_necessity_report(
                [dict(finding, RuleID="other-rule")], commit=commit, entry=entry
            )
        )
        self.assertTrue(
            verify_legacy_allowlist_necessity_report(
                [finding, finding], commit=commit, entry=entry
            )
        )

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
