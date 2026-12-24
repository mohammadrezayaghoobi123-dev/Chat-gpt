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
from validate_gitleaks_allowlists import EXPECTED_FIXTURES, EXPECTED_LINE_EXCEPTIONS, RETIRED_REDUNDANT_LEGACY_REGEXES, _source_fixture_line, build_isolated_legacy_regex_necessity_config, build_single_legacy_regex_necessity_config, validate_config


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
            ("Historical Owner command idempotency fixture line 397 (167b6764).", "167b676479" "f855a92d63" "b2aca575b8" "798128c143", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
            ("Historical Owner command idempotency fixture line 516 (a5f3a65d).", "a5f3a65dbe" "8e41d09c5d" "23131beca4" "eb73342fb2", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 516 (93214555).", "93214555f5" "aa752a670c" "1c7c9a6d5f" "7b58f41cdf", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 397 (5a750037).", "5a750037bc" "1bec098184" "b7890f66b4" "07582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
            ("Historical Owner command idempotency fixture line 516 (5a750037).", "5a750037bc" "1bec098184" "b7890f66b4" "07582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Historical Owner command idempotency fixture line 516 (b12a3e06).", "b12a3e068c" "8cba44039c" "f478f17481" "4fc1d8f6b5", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
            ("Synthetic Router previous-marker key in historical rotation test line 1805 (ab525a63).", "ab525a6394" "8822e195cc" "74f63c3a6b" "4340f705db", "tools/9router-review/review.test.mjs", 1805),
            ("Public ICU signing metadata line 32 (3082b80f).", "3082b80fba" "f71685827b" "a63de882c3" "d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 32),
            ("Public ICU signing metadata line 70 (3082b80f).", "3082b80fba" "f71685827b" "a63de882c3" "d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 70),
            ("Historical Owner command idempotency fixture line 1904 (0222e99d).", "0222e99d94" "1ded0910ae" "4252f66b9d" "fb1dd39025", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1904),
            ("Historical Owner command idempotency fixture line 1260 (75ca4409).", "75ca440948" "7e887279b4" "5b66563c34" "6015ce2342", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1260),
            ("Synthetic API_KEY placeholder comment line 1402 (04d76f8f).", "04d76f8fd7" "34eaf4053c" "86461e1204" "caf18d9c9c", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1402),
            ("Computed scheduler idempotency identifier line 277 (2729a325).", "2729a32599" "1c989cbab1" "82967135aa" "76f864ac29", "cloud-engineering-connector/worker.js", 277),
            ("Public Staging OAuth KV namespace ID in historical contract test line 147 (1523614e).", "1523614ee8" "9cf99fc31a" "6731b57eee" "d6fbf25bc2", "cloud-engineering-connector/test/staging-release-contract.test.js", 147),
            ("Public Staging OAuth KV namespace ID in historical release contract line 192 (e06a5cc6).", "e06a5cc6de" "17c3538916" "b687939899" "aa3e0b7915", "cloud-engineering-connector/staging-release-contract.js", 192),
            ("Synthetic Scheduler crash-loop idempotency fixture line 546 (49fac6b5).", "49fac6b519" "fcc69f4825" "d6a4c7cc2b" "8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 546),
            ("Synthetic Scheduler crash-loop idempotency fixture line 567 (49fac6b5).", "49fac6b519" "fcc69f4825" "d6a4c7cc2b" "8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 567),
            ("Synthetic Gitleaks test marker line 11 (61b8d4cb).", "61b8d4cbab" "25414695f5" "1fc1569b9e" "7f2155f003", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Synthetic Gitleaks test marker line 11 (3c54bb9e).", "3c54bb9e2c" "7e211c70df" "aa1597ad73" "72e73186c1", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
            ("Public Git commit identifier in revalidation evidence line 112 (3694e1ad).", "3694e1ada1" "f02acead5e" "ba2e334315" "3489c00f60", "docs/project-state/LIVE_REVALIDATION_2026-12-07.md", 112),
            ("Synthetic Scheduler idempotency test inventory line 259 (b5715086).", "b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 259),
            ("Synthetic Scheduler idempotency test inventory line 260 (b5715086).", "b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 260),
            ("Synthetic Scheduler forged-intake test inventory line 261 (b5715086).", "b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 261),
            ("Synthetic Scheduler idempotency test value line 118 (da274eb8).", "da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 118),
            ("Synthetic Scheduler fetch idempotency test value line 160 (da274eb8).", "da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 160),
            ("Synthetic Scheduler forged-intake idempotency test value line 181 (da274eb8).", "da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 181),
            ("Non-secret claim-key selector code line 222 (95910c4e).", "95910c4e8f" "ce4906359e" "da25935734" "64c79f88ea", "cloud-engineering-connector/identity/tenant-directory-signer-assertion.js", 222),
            ("Public Git commit identifier in OIDC execution ledger line 155 (1614dc26).", "1614dc2685" "1bcf393853" "09d4883f99" "0a44d75fcd", "docs/security/2026-12-18-worker-access-oidc-integration-execution-ledger.md", 155),
            ("Pinned generic-api-key rule digest assertion line 315 (a0eacc02).", "a0eacc0256" "82d4f5dc17" "4a8f1344e3" "bb67974d23", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Pinned generic-api-key rule digest assertion line 315 (fb79e2eb).", "fb79e2eb4c" "a471356b41" "a4e605149b" "c906b7d47f", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical generic-api-key rule pattern assertion line 315 (8d00c96d).", "8d00c96d08" "17be5aa643" "7be9cf10cc" "05c7314575", "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Pinned generic-api-key rule digest constant line 458 (6cb32e78).", "6cb32e784e" "ad2c2e7604" "093a8490e4" "d2cede46c0", "security/validate_gitleaks_allowlists.py", 458),
            ("Historical synthetic admission idempotency key line 94 (5cffd43).", "5cffd43fab795a1e4462d5a57afb3237374fedeb", "cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js", 94),
        ]
        entries = {entry.get("description"): entry for entry in self.config.get("allowlists", [])}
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
        self.assertEqual(len(self.config.get("allowlists", [])), 50)

    def test_proven_redundant_api_key_allowlist_is_retired_exactly(self):
        retired = "Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only."
        descriptions = [item.get("description") for item in self.config.get("allowlists", [])]
        self.assertNotIn(retired, descriptions)
        self.assertEqual(len(descriptions), 50)
        self.assertFalse(validate_config(self.config, ROOT))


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


    def test_each_legacy_regex_predicate_can_be_removed_without_scope_drift(self):
        excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
        legacy = [entry for entry in self.config["allowlists"] if entry.get("description") not in excluded]
        multi = [entry for entry in legacy if len(entry.get("regexes", [])) > 1]
        self.assertEqual(len(multi), 1)
        self.assertEqual(sum(len(entry["regexes"]) for entry in multi), 2)
        original = copy.deepcopy(self.config)
        for entry in multi:
            for index, pattern in enumerate(entry["regexes"]):
                with self.subTest(description=entry["description"], regex_index=index):
                    isolated = build_single_legacy_regex_necessity_config(self.config, entry["description"], index)
                    selected = next(item for item in isolated["allowlists"] if item.get("description") == entry["description"])
                    self.assertEqual(selected["regexes"], [value for i, value in enumerate(entry["regexes"]) if i != index])
                    self.assertNotIn(pattern, selected["regexes"])
                    for field in ("commits", "paths", "targetRules", "condition", "regexTarget"):
                        self.assertEqual(selected.get(field), entry.get(field))
                    self.assertEqual(len(isolated["allowlists"]), 50)
        self.assertEqual(self.config, original)

    def test_retired_legacy_regexes_are_exact_and_source_bound(self):
        self.assertEqual(validate_config(self.config, ROOT), [])
        for description, retirement in RETIRED_REDUNDANT_LEGACY_REGEXES.items():
            for pattern in retirement["regexes"]:
                with self.subTest(description=description, pattern=pattern):
                    mutated = copy.deepcopy(self.config)
                    active = next(
                        item for item in mutated["allowlists"]
                        if item.get("description") == description
                    )
                    active["regexes"].append(pattern)
                    self.assertTrue(validate_config(mutated, ROOT))

    def test_isolated_legacy_regex_scan_excludes_other_allowlists(self):
        entry = next(item for item in self.config["allowlists"] if len(item.get("regexes", [])) > 1)
        original = copy.deepcopy(self.config)
        isolated = build_isolated_legacy_regex_necessity_config(
            self.config, entry["description"], 0
        )
        self.assertEqual(len(isolated["allowlists"]), 1)
        selected = isolated["allowlists"][0]
        self.assertEqual(selected["description"], entry["description"])
        self.assertEqual(selected["regexes"], entry["regexes"][1:])
        for field in ("commits", "paths", "targetRules", "condition", "regexTarget"):
            self.assertEqual(selected.get(field), entry.get(field))

        final_removed = build_isolated_legacy_regex_necessity_config(
            self.config, entry["description"], None
        )
        self.assertEqual(final_removed["allowlists"], [])
        self.assertEqual(self.config, original)

    def test_legacy_regex_necessity_rejects_out_of_range_and_non_legacy_entries(self):
        entry = next(item for item in self.config["allowlists"] if len(item.get("regexes", [])) > 1)
        with self.assertRaises(ValueError):
            build_single_legacy_regex_necessity_config(self.config, entry["description"], len(entry["regexes"]))
        fixture = next(item for item in self.config["allowlists"] if item.get("description") in EXPECTED_FIXTURES)
        with self.assertRaises(ValueError):
            build_single_legacy_regex_necessity_config(self.config, fixture["description"], 0)

        single = copy.deepcopy(self.config)
        single_entry = next(
            item for item in single["allowlists"]
            if item.get("description") == entry["description"]
        )
        single_entry["regexes"] = [single_entry["regexes"][0]]
        with self.assertRaisesRegex(ValueError, "final regex"):
            build_single_legacy_regex_necessity_config(single, entry["description"], 0)


if __name__ == "__main__":
    unittest.main()
