import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "security" / "run_full_history_secret_scan.sh"
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import (
    EXPECTED_LINE_EXCEPTIONS,
    _escape_re2_literal,
    build_necessity_config,
    verify_baseline_report,
    verify_necessity_report,
    validate_config,
    write_toml_config,
)


class FullHistoryScanOrchestrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.temp_root = pathlib.Path(self.temp.name)
        self.log = self.temp_root / "calls.log"
        self.args_log = self.temp_root / "gitleaks-args.log"
        self.tmpdir = self.temp_root / "tmp"
        self.tmpdir.mkdir()
        self.gitleaks = self.temp_root / "fake-gitleaks"
        self.python = self.temp_root / "fake-python"
        self.gitleaks.write_text(
            """#!/usr/bin/env bash
set -euo pipefail
report_path=""
previous=""
printf '%s\n' "$@" >> "$ARGS_LOG"
for argument in "$@"; do
  if [[ "$previous" == "--report-path" ]]; then report_path="$argument"; fi
  previous="$argument"
done
if [[ "$*" == *"--config .gitleaks.toml"* ]]; then
  echo gitleaks-baseline >> "$CALL_LOG"
  status="${BASELINE_STATUS:-0}"
  content="${BASELINE_REPORT_CONTENT:-[]}"
  mode="${BASELINE_REPORT_MODE:-normal}"
else
  echo gitleaks-necessity >> "$CALL_LOG"
  status="${NECESSITY_STATUS:-2}"
  content="${NECESSITY_REPORT_CONTENT:-[]}"
  mode="${NECESSITY_REPORT_MODE:-normal}"
fi
if [[ "$mode" != "missing" ]]; then
  if [[ "$mode" == "empty" ]]; then : > "$report_path"
  else printf '%s' "$content" > "$report_path"
  fi
fi
exit "$status"
""",
            encoding="utf-8",
        )
        self.python.write_text(
            """#!/usr/bin/env bash
set -euo pipefail
validator="$1"
shift
case "${1:-}" in
  --baseline-report)
    echo validator-baseline >> "$CALL_LOG"
    exit "${BASELINE_VALIDATOR_STATUS:-0}"
    ;;
  --necessity-config)
    echo validator-config >> "$CALL_LOG"
    mkdir -p "$(dirname "$2")"
    printf 'test config\\n' > "$2"
    ;;
  --necessity-report)
    echo validator-necessity >> "$CALL_LOG"
    exit "${NECESSITY_VALIDATOR_STATUS:-0}"
    ;;
  *)
    echo "unexpected validator arguments" >&2
    exit 90
    ;;
esac
""",
            encoding="utf-8",
        )
        self.gitleaks.chmod(0o755)
        self.python.chmod(0o755)
        self.bash = shutil.which("bash")

    def tearDown(self):
        self.temp.cleanup()

    def run_orchestrator(self, **overrides):
        self.assertIsNotNone(self.bash, "Bash is required to execute the workflow orchestrator")
        env = os.environ.copy()
        env.update(
            {
                "CALL_LOG": str(self.log),
                "ARGS_LOG": str(self.args_log),
                "TMPDIR": str(self.tmpdir),
                "GITLEAKS_BIN": str(self.gitleaks),
                "PYTHON_BIN": str(self.python),
                "VALIDATOR_SCRIPT": "validator-under-test.py",
                "BASELINE_STATUS": "0",
                "NECESSITY_STATUS": "2",
            }
        )
        env.update({key: str(value) for key, value in overrides.items()})
        return subprocess.run(
            [self.bash, str(SCRIPT)],
            cwd=ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def calls(self):
        return self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []

    def assert_temp_workspace_cleaned(self):
        self.assertEqual(list(self.tmpdir.iterdir()), [])

    def assert_baseline_findings_fail_closed(self, script=SCRIPT):
        result = self.run_orchestrator(BASELINE_STATUS=2)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_baseline_findings_stop_before_any_downstream_action(self):
        self.assert_baseline_findings_fail_closed()

    def test_baseline_failure_emits_safe_coordinates_without_secret_material(self):
        finding = {
            "Commit": "a" * 40,
            "File": "cloud-engineering-connector/test/example.test.js",
            "RuleID": "generic-api-key",
            "StartLine": 12,
            "StartColumn": 3,
            "EndLine": 12,
            "EndColumn": 39,
            "Secret": "NEVER_PRINT_SECRET_SENTINEL",
            "Match": "NEVER_PRINT_MATCH_SENTINEL",
            "Line": "NEVER_PRINT_LINE_SENTINEL",
            "Author": "NEVER_PRINT_AUTHOR_SENTINEL",
            "Message": "NEVER_PRINT_COMMIT_MESSAGE_SENTINEL",
        }
        invalid_path_finding = {
            **finding,
            "File": "cloud-engineering-connector\\\\test\\\\secret.js",
            "StartLine": 1,
            "StartColumn": 1,
            "EndLine": 1,
            "EndColumn": 2,
        }
        result = self.run_orchestrator(
            BASELINE_STATUS=2,
            BASELINE_REPORT_CONTENT=json.dumps([finding, invalid_path_finding]),
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("GITLEAKS_BASELINE_FINDING", result.stderr)
        self.assertIn("path=cloud-engineering-connector/test/example.test.js", result.stderr)
        self.assertIn("rule=generic-api-key", result.stderr)
        self.assertIn("start=12:3 end=12:39", result.stderr)
        self.assertIn("findings=2 identities_emitted=1 malformed=1", result.stderr)
        self.assertNotIn("secret.js", result.stderr)
        for sentinel in (
            "NEVER_PRINT_SECRET_SENTINEL",
            "NEVER_PRINT_MATCH_SENTINEL",
            "NEVER_PRINT_LINE_SENTINEL",
            "NEVER_PRINT_AUTHOR_SENTINEL",
            "NEVER_PRINT_COMMIT_MESSAGE_SENTINEL",
        ):
            self.assertNotIn(sentinel, result.stdout + result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_baseline_operational_errors_fail_closed(self):
        for status in (1, 7, 124, 137, 143):
            with self.subTest(status=status):
                self.log.unlink(missing_ok=True)
                result = self.run_orchestrator(BASELINE_STATUS=status)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(self.calls(), ["gitleaks-baseline"])
                self.assert_temp_workspace_cleaned()

    def test_missing_or_empty_baseline_report_stops_before_downstream_action(self):
        for mode in ("missing", "empty"):
            with self.subTest(mode=mode):
                self.log.unlink(missing_ok=True)
                result = self.run_orchestrator(BASELINE_REPORT_MODE=mode)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(self.calls(), ["gitleaks-baseline"])
                self.assert_temp_workspace_cleaned()

    def test_baseline_report_validation_failure_stops_before_necessity(self):
        result = self.run_orchestrator(BASELINE_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "validator-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_legacy_necessity_proof_is_explicitly_not_run_without_reviewed_manifest(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NECESSITY_NOT_RUN", result.stdout)
        self.assertIn("UNKNOWN", result.stdout)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "validator-baseline"])
        arguments = self.args_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(arguments.count("--log-opts=--all"), 1, arguments)
        self.assertNotIn("--necessity-report", arguments)
        self.assertNotIn("--necessity-config", arguments)
        self.assert_temp_workspace_cleaned()

    def test_successful_baseline_scan_does_not_claim_necessity_proof(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("full-history baseline: PASS", result.stdout)
        self.assertIn("NECESSITY_NOT_RUN", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "validator-baseline"],
        )
        self.assert_temp_workspace_cleaned()


class GitleaksNecessityContractTests(unittest.TestCase):
    def test_baseline_report_accepts_only_an_empty_json_array(self):
        self.assertEqual(verify_baseline_report([]), [])
        self.assertTrue(verify_baseline_report([{"RuleID": "generic-api-key"}]))
        self.assertTrue(verify_baseline_report({}))
        self.assertTrue(verify_baseline_report(None))

    def test_necessity_config_removes_only_the_exact_thirty_one_line_exceptions(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        reduced = build_necessity_config(config)
        original = config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 48)
        self.assertEqual(len(remaining), 17)
        removed = {
            entry["description"] for entry in original
        } - {
            entry["description"] for entry in remaining
        }
        self.assertEqual(removed, set(EXPECTED_LINE_EXCEPTIONS))
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "necessity.toml"
            write_toml_config(reduced, output)
            reparsed = tomllib.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(reparsed, reduced)

    def test_necessity_report_requires_exactly_thirty_one_unique_full_coordinate_findings(self):
        manifest = [
            {
                "Commit": commit,
                "File": path,
                "RuleID": "generic-api-key",
                "StartLine": line_number,
                "StartColumn": index,
                "EndLine": line_number,
                "EndColumn": index + 12,
            }
            for index, (commit, path, line_number) in enumerate(
                EXPECTED_LINE_EXCEPTIONS.values(), start=1
            )
        ]
        self.assertEqual(verify_necessity_report(manifest, manifest), [])
        self.assertTrue(verify_necessity_report(manifest[:-1], manifest))
        duplicate_report = manifest + [manifest[0]]
        self.assertTrue(verify_necessity_report(duplicate_report, manifest))
        changed_column = [dict(item) for item in manifest]
        changed_column[0]["StartColumn"] += 1
        self.assertTrue(verify_necessity_report(changed_column, manifest))
        self.assertTrue(verify_necessity_report([{"Commit": "not-a-sha"}], manifest))
        self.assertTrue(verify_necessity_report(manifest, manifest[:-1]))


    def test_gitleaks_rule_fingerprint_is_pinned_as_one_exact_historical_line(self):
        description = (
            "Historical Gitleaks generic-api-key rule fingerprint line 458 "
            "(6cb32e78); public rule-integrity metadata, not a credential."
        )
        expected = (
            "6cb32e784ead2c2e7604093a8490e4d2cede46c0",
            "security/validate_gitleaks_allowlists.py",
            458,
        )
        self.assertEqual(EXPECTED_LINE_EXCEPTIONS.get(description), expected)

        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        entries = [
            entry for entry in config["allowlists"]
            if entry.get("description") == description
        ]
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry.get("targetRules"), ["generic-api-key"])
        self.assertEqual(entry.get("condition"), "AND")
        self.assertEqual(entry.get("commits"), [expected[0]])
        self.assertEqual(
            entry.get("paths"),
            [r"^security/validate_gitleaks_allowlists\.py$"],
        )
        self.assertEqual(entry.get("regexTarget"), "line")
        source = subprocess.run(
            ["git", "show", f"{expected[0]}:{expected[1]}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()[expected[2] - 1]
        self.assertTrue(source.startswith("GENERIC_API_KEY_RULE_REGEX_SHA256 = "))
        expected_regex = r"^\s*" + _escape_re2_literal(source.lstrip()) + "$"
        self.assertEqual(entry.get("regexes"), [expected_regex])
        self.assertEqual(validate_config(config, ROOT), [])


    def test_historical_fingerprint_test_literals_are_pinned_to_exact_source_lines(self):
        expected = (
            ("Historical fingerprint test literal line 315 (8d00c96d).",
             "8d00c96d0817be5aa6437be9cf10cc05c7314575",
             "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical fingerprint test literal line 315 (a0eacc02).",
             "a0eacc025682d4f5dc174a8f1344e3bb67974d23",
             "security/tests/test_full_history_scan_orchestration.py", 315),
            ("Historical fingerprint test literal line 315 (fb79e2eb).",
             "fb79e2eb4ca471356b41a4e605149bc906b7d47f",
             "security/tests/test_full_history_scan_orchestration.py", 315),
        )
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        for description, commit, path, line_number in expected:
            with self.subTest(commit=commit):
                self.assertEqual(
                    EXPECTED_LINE_EXCEPTIONS.get(description),
                    (commit, path, line_number),
                )
                entries = [
                    entry for entry in config["allowlists"]
                    if entry.get("description") == description
                ]
                self.assertEqual(len(entries), 1)
                entry = entries[0]
                self.assertEqual(entry.get("targetRules"), ["generic-api-key"])
                self.assertEqual(entry.get("condition"), "AND")
                self.assertEqual(entry.get("commits"), [commit])
                self.assertEqual(entry.get("paths"), [r"^security/tests/test_full_history_scan_orchestration\\.py$"])
                self.assertEqual(entry.get("regexTarget"), "line")
                source = subprocess.run(
                    ["git", "show", f"{commit}:{path}"],
                    cwd=ROOT, capture_output=True, text=True, check=True,
                ).stdout.splitlines()[line_number - 1]
                expected_regex = r"^\\s*" + _escape_re2_literal(source.lstrip()) + "$"
                self.assertEqual(entry.get("regexes"), [expected_regex])
        self.assertEqual(validate_config(config, ROOT), [])


if __name__ == "__main__":
    unittest.main()
