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
from validate_gitleaks_allowlists import EXPECTED_FIXTURES, EXPECTED_LINE_EXCEPTIONS, _source_fixture_line, validate_config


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

    def test_each_pinned_line_exception_is_required(self):
        for description in EXPECTED_LINE_EXCEPTIONS:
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
            ("Historical documented Git commit references line 155 (1614dc26); exact commit, path, rule, and source line only.", "1614dc26851bcf39385309d4883f990a44d75fcd", "docs/security/2026-12-18-worker-access-oidc-integration-execution-ledger.md", 155),
            ("Historical regex literal for synthetic credential fixture line 315 (a0eacc02); exact commit, path, rule, and source line only.", "a0eacc025682d4f5dc174a8f1344e3bb67974d23", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical regex literal for synthetic credential fixture line 315 (8d00c96d); exact commit, path, rule, and source line only.", "8d00c96d0817be5aa6437be9cf10cc05c7314575", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical regex literal for synthetic credential fixture line 315 (fb79e2eb); exact commit, path, rule, and source line only.", "fb79e2eb4ca471356b41a4e605149bc906b7d47f", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical detector regex definition line 458 (6cb32e78); exact commit, path, rule, and source line only.", "6cb32e784ead2c2e7604093a8490e4d2cede46c0", "security/validate_gitleaks_allowlists.py", 458),
            ("Historical synthetic idempotency identifier line 546 (49fac6b5); exact commit, path, rule, and source line only.", "49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 546),
            ("Historical synthetic idempotency identifier line 567 (49fac6b5); exact commit, path, rule, and source line only.", "49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 567),
            ("Historical controlled secret-scanner test fixture line 11 (3c54bb9e); exact commit, path, rule, and source line only.", "3c54bb9e2c7e211c70dfaa1597ad7372e73186c1", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Historical controlled secret-scanner test fixture line 11 (61b8d4cb); exact commit, path, rule, and source line only.", "61b8d4cbab25414695f51fc1569b9e7f2155f003", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Historical claim schema selector line 222 (95910c4e); exact commit, path, rule, and source line only.", "95910c4e8fce4906359eda2593573464c79f88ea", "cloud-engineering-connector/identity/tenant-directory-signer-assertion.js", 222),
            ("Historical documented Git blob reference line 112 (3694e1ad); exact commit, path, rule, and source line only.", "3694e1ada1f02acead5eba2e3343153489c00f60", "docs/project-state/LIVE_REVALIDATION_2026-12-07.md", 112),
            ("Historical non-credential test description line 259 (b5715086); exact commit, path, rule, and source line only.", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 259),
            ("Historical non-credential test description line 260 (b5715086); exact commit, path, rule, and source line only.", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 260),
            ("Historical non-credential test description line 261 (b5715086); exact commit, path, rule, and source line only.", "b571508615f5527871083100ec08c68d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 261),
            ("Historical synthetic scheduler idempotency identifier line 118 (da274eb8); exact commit, path, rule, and source line only.", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 118),
            ("Historical synthetic scheduler idempotency identifier line 160 (da274eb8); exact commit, path, rule, and source line only.", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 160),
            ("Historical synthetic scheduler idempotency identifier line 181 (da274eb8); exact commit, path, rule, and source line only.", "da274eb8ed472c543465205384df0572f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 181),
            ("Historical scanner fingerprint constant line 28 (a72a50f7); public rule digest.", "a72a50f79699b2cfc2a0597e1e987cb544a7d1f4", "security/run_gitleaks_line_necessity.py", 28),
            ("Synthetic admission request identifier line 94 (5cffd43f); test-only value.", "5cffd43fab795a1e4462d5a57afb3237374fedeb", "cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js", 94),
        ]
        entries = {entry.get("description"): entry for entry in self.config.get("allowlists", [])}
        self.assertEqual(len(self.config.get("allowlists", [])), 51)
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
