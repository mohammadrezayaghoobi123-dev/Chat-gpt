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
from validate_gitleaks_allowlists import EXPECTED_BASELINE_METADATA_EXCEPTIONS, EXPECTED_FIXTURES, EXPECTED_LINE_EXCEPTIONS, _escape_re2_literal, _source_fixture_line, validate_config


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
            ("Historical Owner command idempotency fixture line 397 (167b6764).", "167b676479f855a92d63b2aca575b8798128c143", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
            ("Historical Owner command idempotency fixture line 516 (a5f3a65d).", "a5f3a65dbe8e41d09c5d23131beca4eb73342fb2", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 516 (93214555).", "93214555f5aa752a670c1c7c9a6d5f7b58f41cdf", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 397 (5a750037).", "5a750037bc1bec098184b7890f66b407582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
            ("Historical Owner command idempotency fixture line 516 (5a750037).", "5a750037bc1bec098184b7890f66b407582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 516 (b12a3e06).", "b12a3e068c8cba44039cf478f174814fc1d8f6b5", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Synthetic Router previous-marker key in historical rotation test line 1805 (ab525a63).", "ab525a63948822e195cc74f63c3a6b4340f705db", "tools/9router-review/review.test.mjs", 1805),
            ("Public ICU signing metadata line 32 (3082b80f).", "3082b80fbaf71685827ba63de882c3d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 32),
            ("Public ICU signing metadata line 70 (3082b80f).", "3082b80fbaf71685827ba63de882c3d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 70),
            ("Historical Owner command idempotency fixture line 1904 (0222e99d).", "0222e99d941ded0910ae4252f66b9dfb1dd39025", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1904),
            ("Historical Owner command idempotency fixture line 1260 (75ca4409).", "75ca4409487e887279b45b66563c346015ce2342", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1260),
            ("Synthetic API_KEY placeholder comment line 1402 (04d76f8f).", "04d76f8fd734eaf4053c86461e1204caf18d9c9c", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1402),
            ("Computed scheduler idempotency identifier line 277 (2729a325).", "2729a325991c989cbab182967135aa76f864ac29", "cloud-engineering-connector/worker.js", 277),
            ("Public Staging OAuth KV namespace ID in historical contract test line 147 (1523614e).", "1523614ee89cf99fc31a6731b57eeed6fbf25bc2", "cloud-engineering-connector/test/staging-release-contract.test.js", 147),
            ("Public Staging OAuth KV namespace ID in historical release contract line 192 (e06a5cc6).", "e06a5cc6de17c3538916b687939899aa3e0b7915", "cloud-engineering-connector/staging-release-contract.js", 192),
            ("Synthetic Scheduler crash-loop idempotency fixture line 546 (49fac6b5).", "49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 546),
            ("Synthetic Scheduler crash-loop idempotency fixture line 567 (49fac6b5).", "49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 567),
            ("Synthetic Gitleaks test marker line 11 (61b8d4cb).", "61b8d4cbab25414695f51fc1569b9e7f2155f003", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Synthetic Gitleaks test marker line 11 (3c54bb9e).", "3c54bb9e2c7e211c70dfaa1597ad7372e73186c1", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Public Git commit identifier in revalidation evidence line 112 (3694e1ad).", "3694e1ada1f02acead5eba2e3343153489c00f60", "docs/project-state/LIVE_REVALIDATION_2026-12-07.md", 112),
            ("Synthetic Scheduler idempotency test inventory line 259 (b5715086).", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 259),
            ("Synthetic Scheduler idempotency test inventory line 260 (b5715086).", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 260),
            ("Synthetic Scheduler forged-intake test inventory line 261 (b5715086).", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 261),
            ("Synthetic Scheduler idempotency test value line 118 (da274eb8).", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 118),
            ("Synthetic Scheduler fetch idempotency test value line 160 (da274eb8).", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 160),
            ("Synthetic Scheduler forged-intake idempotency test value line 181 (da274eb8).", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 181),
            ("Non-secret claim-key selector code line 222 (95910c4e).", "95910c4e8fce4906359eda2593573464c79f88ea", "cloud-engineering-connector/identity/tenant-directory-signer-assertion.js", 222),
        ]
        entries = {entry.get("description"): entry for entry in self.config.get("allowlists", [])}
        self.assertEqual(len(self.config.get("allowlists", [])), 62)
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



    def test_historical_baseline_metadata_exceptions_are_atomic_and_line_exact(self):
        self.assertEqual(len(self.config.get("allowlists", [])), 62)
        self.assertEqual(len(EXPECTED_BASELINE_METADATA_EXCEPTIONS), 18)
        entries = {entry.get("description"): entry for entry in self.config.get("allowlists", [])}
        for description, (commit, path, line_number, source_line) in EXPECTED_BASELINE_METADATA_EXCEPTIONS.items():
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
                expected_pattern = r"^\s*" + _escape_re2_literal(source_line.lstrip()) + "$"
                self.assertEqual(regexes[0], expected_pattern)
                pattern = re.compile(regexes[0])
                self.assertTrue(pattern.fullmatch(source_line))
                self.assertTrue(pattern.fullmatch("\n" + source_line))
                self.assertIsNone(pattern.fullmatch(source_line + "x"))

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



    def test_secret_history_workflow_runs_independent_proof_engine_tests(self):
        workflow = (ROOT / ".github" / "workflows" / "secret-history-scan.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("Test independent Gitleaks proof engine", workflow)
        for module in (
            "security.tests.test_gitleaks_evidence_oracle",
            "security.tests.test_gitleaks_necessity_planner",
            "security.tests.test_gitleaks_necessity_runner",
            "security.tests.test_gitleaks_necessity_identity",
        ):
            self.assertIn(module, workflow)

    def test_secret_history_workflow_moves_scanner_into_private_temp_before_pr_tests(self):
        workflow = (ROOT / ".github" / "workflows" / "secret-history-scan.yml").read_text(
            encoding="utf-8"
        )
        action_index = workflow.index("Scan pull request change range")
        private_copy_index = workflow.index("Copy pinned Gitleaks binary into a private runner directory")
        proof_index = workflow.index("Scan every fetched Git ref and reachable commit")
        merge_scan_index = workflow.index("Scan every two-parent merge resolution diff")
        first_scanner_test_index = workflow.index("Characterize Gitleaks merge-resolution diff behavior")
        enforce_gate_index = workflow.index("Enforce security scan outcomes")
        self.assertLess(action_index, private_copy_index)
        self.assertLess(private_copy_index, proof_index)
        self.assertLess(proof_index, merge_scan_index)
        self.assertLess(merge_scan_index, first_scanner_test_index)
        self.assertGreater(enforce_gate_index, first_scanner_test_index)
        self.assertIn("id: full-history-proof", workflow)
        self.assertIn("id: merge-resolution-scan", workflow)
        self.assertIn("continue-on-error: true", workflow)
        self.assertIn("steps.full-history-proof.outcome", workflow)
        self.assertIn('mktemp -d "${RUNNER_TEMP%/}/gitleaks-private.XXXXXXXX"', workflow)
        self.assertIn('chmod 700 "$private_dir"', workflow)
        self.assertIn("GITHUB_ENV", workflow)
        self.assertNotIn("GITLEAKS_BIN: /tmp/gitleaks-8.30.1/gitleaks", workflow)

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
