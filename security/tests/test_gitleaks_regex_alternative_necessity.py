import copy
import json
import pathlib
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import run_gitleaks_regex_alternative_necessity as runner


class RegexAlternativeNecessityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)
        cls.entries = {
            entry["description"]: entry
            for entry in cls.config["allowlists"]
            if isinstance(entry, dict) and isinstance(entry.get("description"), str)
        }

    def test_multi_regex_inventory_is_exactly_pinned(self):
        actual = {
            description: len(self.entries[description]["regexes"])
            for description in runner.EXPECTED_MULTI_REGEX_ENTRIES
            if description in self.entries
        }
        self.assertEqual(actual, runner.EXPECTED_MULTI_REGEX_ENTRIES)
        self.assertEqual(sum(actual.values()), 13)

    def test_source_inventory_identifies_exactly_one_redundant_alternative(self):
        witnessed = 0
        redundant = set()
        for description, expected_count in runner.EXPECTED_MULTI_REGEX_ENTRIES.items():
            entry = self.entries[description]
            path = runner._literal_path(entry["paths"][0])
            self.assertIsNotNone(path)
            commit = entry["commits"][0]
            lines = runner._source_lines(ROOT, commit, path)
            self.assertIsNotNone(lines)
            self.assertEqual(len(entry["regexes"]), expected_count)
            for index, removed in enumerate(entry["regexes"]):
                remaining = entry["regexes"][:index] + entry["regexes"][index + 1:]
                candidates = runner._unique_candidate_line_numbers(lines, removed, remaining)
                key = (description, index + 1)
                if key in runner.EXPECTED_REDUNDANT_REGEX_ALTERNATIVES:
                    self.assertFalse(candidates, f"{description} alternative {index + 1} unexpectedly has a unique line")
                    redundant.add(key)
                else:
                    self.assertTrue(candidates, f"{description} alternative {index + 1} has no unique line")
                    witnessed += 1
        self.assertEqual(redundant, runner.EXPECTED_REDUNDANT_REGEX_ALTERNATIVES)
        self.assertEqual(witnessed, 11)

    def test_verifier_accepts_only_the_removed_alternative_on_exact_scope(self):
        description = next(iter(runner.EXPECTED_MULTI_REGEX_ENTRIES))
        entry = self.entries[description]
        path = runner._literal_path(entry["paths"][0])
        commit = entry["commits"][0]
        lines = runner._source_lines(ROOT, commit, path)
        removed = entry["regexes"][0]
        remaining = entry["regexes"][1:]
        candidates = runner._unique_candidate_line_numbers(lines, removed, remaining)
        line_number = min(candidates)
        report = [{
            "Commit": commit,
            "File": path,
            "RuleID": "generic-api-key",
            "StartLine": line_number,
            "StartColumn": 1,
            "EndLine": line_number,
            "EndColumn": 2,
        }]
        self.assertEqual(
            runner.verify_regex_alternative_necessity_report(
                report, commit=commit, entry=entry, removed_pattern=removed,
                remaining_patterns=remaining, candidate_line_numbers=candidates, repo_root=ROOT,
            ),
            [],
        )
        self.assertTrue(
            runner.verify_regex_alternative_necessity_report(
                report, commit=commit, entry=entry, removed_pattern=removed,
                remaining_patterns=[removed], candidate_line_numbers=candidates, repo_root=ROOT,
            )
        )
        wrong_scope = copy.deepcopy(report)
        wrong_scope[0]["Commit"] = "0" * 40
        self.assertTrue(
            runner.verify_regex_alternative_necessity_report(
                wrong_scope, commit=commit, entry=entry, removed_pattern=removed,
                remaining_patterns=remaining, candidate_line_numbers=candidates, repo_root=ROOT,
            )
        )

    def test_runner_scans_all_thirteen_alternatives_and_writes_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = pathlib.Path(temp) / "workspace"
            real_run = subprocess.run

            def fake_run(command, **kwargs):
                if command and command[0] == "/fake/gitleaks":
                    config_path = pathlib.Path(command[command.index("--config") + 1])
                    with config_path.open("rb") as handle:
                        reduced = tomllib.load(handle)
                    reduced_entries = {
                        entry["description"]: entry
                        for entry in reduced["allowlists"]
                        if isinstance(entry, dict) and isinstance(entry.get("description"), str)
                    }
                    removed = []
                    for description in runner.EXPECTED_MULTI_REGEX_ENTRIES:
                        original = self.entries[description]["regexes"]
                        current = reduced_entries[description]["regexes"]
                        removed_patterns = [pattern for pattern in original if pattern not in current]
                        if removed_patterns:
                            self.assertEqual(len(removed_patterns), 1)
                            removed.append((description, removed_patterns[0]))
                    self.assertEqual(len(removed), 1)
                    description, removed_pattern = removed[0]
                    entry = self.entries[description]
                    path = runner._literal_path(entry["paths"][0])
                    commit = entry["commits"][0]
                    lines = runner._source_lines(ROOT, commit, path)
                    remaining = [p for p in entry["regexes"] if p != removed_pattern]
                    candidates = runner._unique_candidate_line_numbers(lines, removed_pattern, remaining)
                    report = [{
                        "Commit": commit,
                        "File": path,
                        "RuleID": "generic-api-key",
                        "StartLine": line_number,
                        "StartColumn": 1,
                        "EndLine": line_number,
                        "EndColumn": 2,
                    } for line_number in sorted(candidates)]
                    report_path = pathlib.Path(command[command.index("--report-path") + 1])
                    report_path.write_text(json.dumps(report), encoding="utf-8")
                    exit_code = 0 if not candidates else 2
                    return subprocess.CompletedProcess(command, exit_code, "", "")
                return real_run(command, **kwargs)

            with mock.patch.object(runner.subprocess, "run", side_effect=fake_run):
                status, evidence = runner.run_regex_alternative_necessity_matrix(
                    gitleaks_bin="/fake/gitleaks",
                    config_path=ROOT / ".gitleaks.toml",
                    repo_root=ROOT,
                    workspace=workspace,
                )
            self.assertEqual(status, 1)
            self.assertEqual(len(evidence), 13)
            self.assertEqual(sum(item.get("status") == "REDUNDANT" for item in evidence), 2)
            self.assertTrue((workspace / "regex-alternative-causal-necessity-evidence.json").is_file())

    def test_runner_fails_closed_when_an_alternative_is_not_causally_necessary(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = pathlib.Path(temp) / "workspace"
            real_run = subprocess.run

            def fake_run(command, **kwargs):
                if command and command[0] == "/fake/gitleaks":
                    report_path = pathlib.Path(command[command.index("--report-path") + 1])
                    report_path.write_text("[]", encoding="utf-8")
                    return subprocess.CompletedProcess(command, 0, "", "")
                return real_run(command, **kwargs)

            with mock.patch.object(runner.subprocess, "run", side_effect=fake_run):
                status, evidence = runner.run_regex_alternative_necessity_matrix(
                    gitleaks_bin="/fake/gitleaks",
                    config_path=ROOT / ".gitleaks.toml",
                    repo_root=ROOT,
                    workspace=workspace,
                )
            self.assertEqual(status, 1)
            self.assertEqual(evidence, [])


if __name__ == "__main__":
    unittest.main()
