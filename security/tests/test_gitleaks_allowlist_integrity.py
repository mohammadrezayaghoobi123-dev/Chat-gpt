import copy
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))
from validate_gitleaks_allowlists import EXPECTED_FIXTURES, EXPECTED_LINE_EXCEPTIONS, RETIRED_LEGACY_ALLOWLISTS, TRUSTED_BASELINE_COMMIT, _source_fixture_line, validate_config


class GitleaksAllowlistIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)

    def test_repository_allowlists_pass_integrity_validation(self):
        self.assertEqual(validate_config(self.config, ROOT), [])

    def test_each_pinned_exception_is_required(self):
        for description in EXPECTED_FIXTURES:
            with self.subTest(description=description):
                mutated = copy.deepcopy(self.config)
                mutated["allowlists"] = [
                    entry for entry in mutated["allowlists"]
                    if entry.get("description") != description
                ]
                self.assertTrue(validate_config(mutated, ROOT))

    def test_adversarial_scope_mutations_are_rejected(self):
        mutations = {
            "target rule": lambda entry: entry.update(targetRules=["*"]),
            "commit": lambda entry: entry.update(commits=["0" * 40]),
            "path": lambda entry: entry.update(paths=[".*"]),
            "condition": lambda entry: entry.update(condition="OR"),
            "regex target": lambda entry: entry.update(regexTarget="invalid"),
            "missing regex": lambda entry: entry.pop("regexes", None),
            "broad regex": lambda entry: entry.update(regexes=[".*"]),
        }
        for label, mutate in mutations.items():
            for description in EXPECTED_FIXTURES:
                with self.subTest(mutation=label, description=description):
                    changed = copy.deepcopy(self.config)
                    target = next(
                        entry for entry in changed["allowlists"]
                        if entry.get("description") == description
                    )
                    mutate(target)
                    self.assertTrue(validate_config(changed, ROOT), label)



    def test_exact_redundant_legacy_allowlist_is_retired_and_cannot_be_reintroduced(self):
        self.assertEqual(len(RETIRED_LEGACY_ALLOWLISTS), 1)
        current_descriptions = {
            entry.get("description") for entry in self.config.get("allowlists", [])
        }
        baseline_result = subprocess.run(
            ["git", "show", f"{TRUSTED_BASELINE_COMMIT}:.gitleaks.toml"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        baseline = tomllib.loads(baseline_result.stdout)
        baseline_entries = {
            entry.get("description"): entry for entry in baseline.get("allowlists", [])
        }
        for description, expected_entry in RETIRED_LEGACY_ALLOWLISTS.items():
            with self.subTest(description=description):
                self.assertNotIn(description, current_descriptions)
                self.assertEqual(baseline_entries.get(description), expected_entry)
                reintroduced = copy.deepcopy(self.config)
                reintroduced["allowlists"].append(copy.deepcopy(expected_entry))
                self.assertTrue(validate_config(reintroduced, ROOT))

    def test_retired_entry_predicates_do_not_match_exact_historical_source(self):
        retired = next(iter(RETIRED_LEGACY_ALLOWLISTS.values()))
        commit = retired["commits"][0]
        source_path = "cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js"
        result = subprocess.run(
            ["git", "show", f"{commit}:{source_path}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        source_lines = result.stdout.splitlines()
        source_line = source_lines[395]
        self.assertEqual(
            source_line,
            '      apiKey: "must-not-be-inspected-before-authentication",',
        )
        self.assertIsNotNone(re.search(retired["paths"][0], source_path))
        self.assertIsNone(re.search(retired["regexes"][0], source_line))

    def test_retirement_evidence_regex_notation_matches_validator(self):
        retired = next(iter(RETIRED_LEGACY_ALLOWLISTS.values()))
        evidence_path = ROOT / "docs/evidence/2026-12-09-gitleaks-allowlist-retirement.md"
        evidence = evidence_path.read_text(encoding="utf-8")
        self.assertIn("- File predicate: " + retired["paths"][0], evidence)
        self.assertIn("- Regex: " + retired["regexes"][0], evidence)

    def test_legacy_main_allowlists_cannot_be_widened(self):
        changed = copy.deepcopy(self.config)
        legacy_entry = next(
            entry for entry in changed["allowlists"]
            if entry.get("description") not in EXPECTED_FIXTURES
            and entry.get("description") not in EXPECTED_LINE_EXCEPTIONS
        )
        legacy_entry["regexes"] = [".*"]
        self.assertTrue(validate_config(changed, ROOT))

    def test_global_allowlist_policy_rejects_new_or_unscoped_exceptions(self):
        changed = copy.deepcopy(self.config)
        changed["allowlists"][0]["regexTarget"] = "invalid"
        self.assertTrue(validate_config(changed, ROOT))

        changed = copy.deepcopy(self.config)
        changed["allowlists"].append(copy.deepcopy(changed["allowlists"][0]))
        self.assertTrue(validate_config(changed, ROOT))

    def test_global_policy_rejects_invalid_path_regex(self):
        changed = copy.deepcopy(self.config)
        changed["allowlists"][0]["paths"] = ["^[$"]
        self.assertTrue(validate_config(changed, ROOT))



    def test_secret_target_allowlists_match_only_exact_extracted_fixture(self):
        entries = {
            entry.get("description"): entry
            for entry in self.config["allowlists"]
            if entry.get("description") in EXPECTED_FIXTURES
        }
        for description, (commit, path) in EXPECTED_FIXTURES.items():
            with self.subTest(description=description):
                line = _source_fixture_line(ROOT, commit, path)
                self.assertIsNotNone(line)
                fixture = re.fullmatch(r'const key = "([0-9a-f]{64})";', line)
                self.assertIsNotNone(fixture)
                self.assertEqual(entries[description]["regexTarget"], "secret")
                pattern = re.compile(entries[description]["regexes"][0])
                key = fixture.group(1)
                marker = bytes.fromhex(key).decode("ascii")
                self.assertIsNotNone(pattern.fullmatch(marker))
                mutated = ("0" if marker[0] != "0" else "1") + marker[1:]
                self.assertIsNone(pattern.fullmatch(mutated))


    def test_report_diagnostics_explain_allowlist_predicates_without_secrets(self):
        description, (commit, path) = next(iter(EXPECTED_FIXTURES.items()))
        line = _source_fixture_line(ROOT, commit, path)
        fixture = re.fullmatch(r'const key = "([0-9a-f]{64})";', line)
        self.assertIsNotNone(fixture)
        marker = bytes.fromhex(fixture.group(1)).decode("ascii")
        finding_match = f'key = "{marker}"'
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
        start_line = source.index(line) + 1
        report = [{
            "Commit": commit,
            "File": path,
            "StartLine": start_line,
            "RuleID": "generic-api-key",
            "Secret": marker,
            "Match": finding_match,
            "Line": line,
        }]
        with tempfile.TemporaryDirectory() as directory:
            report_path = pathlib.Path(directory) / "gitleaks-report.json"
            report_path.write_text(json.dumps(report), encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "security" / "validate_gitleaks_allowlists.py"),
                    "--config",
                    str(ROOT / ".gitleaks.toml"),
                    "--report",
                    str(report_path),
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        self.assertIn(
            "rule=True commit=True path=True regex=True allowed=True",
            result.stdout,
        )
        self.assertIn("secret_decoded=True match_decoded=True", result.stdout)
        self.assertIn(f"secret_length={len(marker)}", result.stdout)
        self.assertIn(f"match_length={len(finding_match)}", result.stdout)
        self.assertIn(f"line_length={len(line)}", result.stdout)
        self.assertNotIn(marker, result.stdout)



    def test_redacted_report_never_claims_regex_mismatch(self):
        description, (commit, path) = next(iter(EXPECTED_FIXTURES.items()))
        line = _source_fixture_line(ROOT, commit, path)
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
        start_line = source.index(line) + 1
        report = [{
            "Commit": commit,
            "File": path,
            "StartLine": start_line,
            "RuleID": "generic-api-key",
            "Secret": "REDACTED",
            "Match": "key = REDACTED",
            "Line": "",
        }]
        with tempfile.TemporaryDirectory() as directory:
            report_path = pathlib.Path(directory) / "redacted-report.json"
            report_path.write_text(json.dumps(report), encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "security" / "validate_gitleaks_allowlists.py"),
                    "--config",
                    str(ROOT / ".gitleaks.toml"),
                    "--report",
                    str(report_path),
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0, msg=result.stdout + result.stderr)
        self.assertIn("regex=redacted allowed=unverifiable", result.stdout)
        self.assertNotIn("REDACTED", result.stdout)

    def test_report_diagnostics_ignore_other_lines_in_same_file_commit(self):
        description, (commit, path) = next(iter(EXPECTED_FIXTURES.items()))
        line = _source_fixture_line(ROOT, commit, path)
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
        start_line = source.index(line) + 1
        report = [{
            "Commit": commit,
            "File": path,
            "StartLine": start_line + 1,
            "RuleID": "generic-api-key",
            "Secret": "unrelated",
            "Match": "unrelated",
            "Line": "",
        }]
        with tempfile.TemporaryDirectory() as directory:
            report_path = pathlib.Path(directory) / "other-line-report.json"
            report_path.write_text(json.dumps(report), encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "security" / "validate_gitleaks_allowlists.py"),
                    "--config",
                    str(ROOT / ".gitleaks.toml"),
                    "--report",
                    str(report_path),
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0)
        self.assertIn(f"DIAGNOSTIC: {description}: finding=absent", result.stdout)



    def test_historical_false_positive_exceptions_are_atomic_and_line_exact(self):
        specs = [
            (description, commit, path, line_number)
            for description, (commit, path, line_number) in EXPECTED_LINE_EXCEPTIONS.items()
        ]
        entries = {entry.get("description"): entry for entry in self.config.get("allowlists", [])}
        self.assertEqual(len(self.config.get("allowlists", [])), 43)
        self.assertEqual(len(specs), len({description for description, *_ in specs}))
        for description, commit, path, line_number in specs:
            with self.subTest(description=description):
                entry = entries.get(description)
                self.assertIsNotNone(entry)
                self.assertEqual(entry.get("targetRules"), ["generic-api-key"])
                self.assertEqual(entry.get("condition"), "AND")
                self.assertEqual(entry.get("commits"), [commit])
                escaped_path = path.replace(".", r"\.")
                self.assertEqual(entry.get("paths"), [f"^{escaped_path}$"])
                self.assertEqual(entry.get("regexTarget"), "line")
                regexes = entry.get("regexes", [])
                self.assertEqual(len(regexes), 1)
                pattern = re.compile(regexes[0])
                source = subprocess.run(
                    ["git", "show", f"{commit}:{path}"],
                    cwd=ROOT,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.splitlines()
                line = source[line_number - 1]
                self.assertTrue(pattern.fullmatch(line), description)
                self.assertTrue(pattern.fullmatch("\n" + line), description)
                self.assertIsNone(pattern.fullmatch(line + "x"), description)


    def test_validator_rejects_non_literal_line_pattern(self):
        changed = copy.deepcopy(self.config)
        target = next(
            entry for entry in changed["allowlists"]
            if entry.get("description") in EXPECTED_FIXTURES
        )
        target["regexes"] = [r'const key = ".*";']
        self.assertTrue(validate_config(changed, ROOT))

    
    def test_allowlist_integrity_workflow_covers_all_branches_for_security_paths(self):
        workflow_path = ROOT / ".github" / "workflows" / "gitleaks-allowlist-integrity.yml"
        lines = workflow_path.read_text(encoding="utf-8").splitlines()
        expected_paths = {
            ".gitleaks.toml",
            "security/**",
            ".github/workflows/gitleaks-allowlist-integrity.yml",
            ".github/workflows/secret-history-scan.yml",
        }

        for event in ("pull_request", "push"):
            with self.subTest(event=event):
                event_line = f"  {event}:"
                self.assertIn(event_line, lines)
                start_index = lines.index(event_line) + 1
                end_index = next(
                    (
                        index for index in range(start_index, len(lines))
                        if (
                            (
                                lines[index].startswith("  ")
                                and not lines[index].startswith("    ")
                            )
                            or not lines[index].startswith(" ")
                        )
                        and lines[index].endswith(":")
                    ),
                    len(lines),
                )
                event_lines = lines[start_index:end_index]
                self.assertFalse(
                    any(line.strip().startswith("branches:") for line in event_lines),
                    f"{event} must cover every target branch",
                )
                actual_paths = set()
                for line in event_lines:
                    item = line.strip()
                    if item.startswith('- "') and item.endswith('"'):
                        actual_paths.add(item[3:-1])
                self.assertEqual(actual_paths, expected_paths)



    def test_allowlist_integrity_workflow_pins_every_action_to_full_commit_sha(self):
        workflow = (ROOT / ".github" / "workflows" / "gitleaks-allowlist-integrity.yml").read_text(
            encoding="utf-8"
        )
        action_refs = re.findall(r"^\s*uses:\s*([^\s#]+)", workflow, re.MULTILINE)
        self.assertGreaterEqual(len(action_refs), 2)
        for action_ref in action_refs:
            with self.subTest(action_ref=action_ref):
                self.assertRegex(action_ref, r"^[^@]+@[0-9a-f]{40}$")


    def test_trusted_baseline_is_an_immutable_main_commit(self):
        from validate_gitleaks_allowlists import TRUSTED_BASELINE_COMMIT, EXPECTED_FIXTURES

        self.assertRegex(TRUSTED_BASELINE_COMMIT, r"^[0-9a-f]{40}$")
        result = subprocess.run(
            ["git", "show", f"{TRUSTED_BASELINE_COMMIT}:.gitleaks.toml"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        baseline = tomllib.loads(result.stdout)
        baseline_allowlists = baseline.get("allowlists", [])
        self.assertEqual(len(baseline_allowlists), 17)
        legacy_allowlists = [
            entry for entry in baseline_allowlists
            if entry.get("description") not in EXPECTED_FIXTURES
        ]
        self.assertEqual(len(legacy_allowlists), 15)

if __name__ == "__main__":
    unittest.main()
