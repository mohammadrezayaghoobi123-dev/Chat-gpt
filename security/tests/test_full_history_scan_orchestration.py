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
    build_necessity_config,
    verify_baseline_report,
    verify_necessity_report,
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
if [[ -n "${BASELINE_LOG_CONTENT:-}" ]]; then
  printf '%s\n' "$BASELINE_LOG_CONTENT" >&2
fi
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
if [[ "$validator" == "-" ]]; then
  echo scan-count-validator >> "$CALL_LOG"
  exec python3 - "$@"
fi
if [[ "$validator" == *"count_git_addition_commits.py" ]]; then
  echo commit-inventory >> "$CALL_LOG"
  output="$2"
  printf '{"schema_version":1,"reachable_non_merge_commit_count":42,"eligible_addition_commit_count":%s,"commit_set_sha256":"%064d","eligible_commit_set_sha256":"%064d"}\n' "${EXPECTED_ELIGIBLE_COMMITS:-42}" 0 0 > "$output"
  exit "${INVENTORY_STATUS:-0}"
fi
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
                "COMMIT_INVENTORY_SCRIPT": "security/count_git_addition_commits.py",
                "BASELINE_STATUS": "0",
                "BASELINE_LOG_CONTENT": "INF 42 commits scanned.",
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

    def test_baseline_failure_writes_only_redacted_machine_readable_diagnostics(self):
        diagnostics_path = self.tmpdir / "safe-diagnostics.json"
        finding = {
            "Commit": "a" * 40,
            "File": "security/tests/example.py",
            "RuleID": "generic-api-key",
            "StartLine": 315,
            "StartColumn": 5,
            "EndLine": 315,
            "EndColumn": 80,
            "Secret": "NEVER_WRITE_SECRET_SENTINEL",
            "Match": "NEVER_WRITE_MATCH_SENTINEL",
            "Line": "NEVER_WRITE_LINE_SENTINEL",
            "Author": "NEVER_WRITE_AUTHOR_SENTINEL",
            "Message": "NEVER_WRITE_MESSAGE_SENTINEL",
        }
        result = self.run_orchestrator(
            BASELINE_STATUS=2,
            BASELINE_REPORT_CONTENT=json.dumps([finding]),
            GITLEAKS_DIAGNOSTICS_PATH=diagnostics_path,
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        diagnostic = json.loads(diagnostics_path.read_text(encoding="utf-8"))
        self.assertEqual(set(diagnostic), {
            "schemaVersion", "status", "findingCount", "identities",
            "malformedCount", "truncatedCount",
        })
        self.assertEqual(diagnostic["schemaVersion"], 1)
        self.assertEqual(diagnostic["status"], "parsed")
        self.assertEqual(diagnostic["findingCount"], 1)
        self.assertEqual(diagnostic["malformedCount"], 0)
        self.assertEqual(diagnostic["truncatedCount"], 0)
        self.assertEqual(diagnostic["identities"], [{
            "commit": "a" * 40,
            "path": "security/tests/example.py",
            "rule": "generic-api-key",
            "startLine": 315,
            "startColumn": 5,
            "endLine": 315,
            "endColumn": 80,
        }])
        serialized = diagnostics_path.read_text(encoding="utf-8")
        for forbidden in (
            '"Secret":', '"Match":', '"Line":', '"Author":', '"Message":',
            "NEVER_WRITE_SECRET_SENTINEL", "NEVER_WRITE_MATCH_SENTINEL",
            "NEVER_WRITE_LINE_SENTINEL", "NEVER_WRITE_AUTHOR_SENTINEL",
            "NEVER_WRITE_MESSAGE_SENTINEL",
        ):
            self.assertNotIn(forbidden, serialized)
        diagnostics_path.unlink()
        self.assertEqual(self.calls(), ["gitleaks-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_zero_commits_scanned_is_not_a_clean_baseline(self):
        result = self.run_orchestrator(BASELINE_LOG_CONTENT="INF 0 commits scanned.")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("GITLEAKS_SCAN_COVERAGE_INVALID", result.stderr)
        self.assertNotIn("INF 0 commits scanned", result.stdout + result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator"])
        self.assert_temp_workspace_cleaned()

    def test_missing_or_malformed_commit_count_fails_closed(self):
        for log_content in ("INF no leaks found.", "INF many commits scanned.", ""):
            with self.subTest(log_content=log_content):
                self.log.unlink(missing_ok=True)
                result = self.run_orchestrator(BASELINE_LOG_CONTENT=log_content)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("GITLEAKS_SCAN_COVERAGE_INVALID", result.stderr)
                if log_content:
                    self.assertNotIn(log_content, result.stdout + result.stderr)
                self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator"])
                self.assert_temp_workspace_cleaned()

    def test_multiple_commit_count_records_fail_closed(self):
        result = self.run_orchestrator(BASELINE_LOG_CONTENT="\n".join(("INF 42 commits scanned.", "INF 43 commits scanned.")))
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("GITLEAKS_SCAN_COVERAGE_INVALID", result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator"])
        self.assert_temp_workspace_cleaned()

    def test_positive_commit_count_allows_baseline_validation(self):
        result = self.run_orchestrator(BASELINE_LOG_CONTENT="INF 42 commits scanned.")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("full-history baseline: PASS", result.stdout)
        self.assertNotIn("INF 42 commits scanned", result.stdout + result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator", "validator-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_timestamped_positive_commit_count_allows_baseline_validation(self):
        result = self.run_orchestrator(
            BASELINE_LOG_CONTENT="11:54AM \\x1b[32mINF\\x1b[0m 42 commits scanned.",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("GITLEAKS_SCAN_COVERAGE_PARITY commits=42", result.stdout)
        self.assertIn("full-history baseline: PASS", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "commit-inventory", "scan-count-validator", "validator-baseline"],
        )
        self.assert_temp_workspace_cleaned()

    def test_positive_but_incomplete_commit_count_fails_closed(self):
        result = self.run_orchestrator(
            BASELINE_LOG_CONTENT="INF 42 commits scanned.",
            EXPECTED_ELIGIBLE_COMMITS=43,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("GITLEAKS_SCAN_COVERAGE_MISMATCH expected=43 observed=42", result.stderr)
        self.assertNotIn("full-history baseline: PASS", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "commit-inventory", "scan-count-validator"],
        )
        self.assert_temp_workspace_cleaned()

    def test_git_inventory_failure_fails_closed_before_baseline_validation(self):
        result = self.run_orchestrator(INVENTORY_STATUS=7)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory"])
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
                self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator"])
                self.assert_temp_workspace_cleaned()

    def test_baseline_report_validation_failure_stops_before_necessity(self):
        result = self.run_orchestrator(BASELINE_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator", "validator-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_legacy_necessity_proof_is_explicitly_not_run_without_reviewed_manifest(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NECESSITY_NOT_RUN", result.stdout)
        self.assertIn("UNKNOWN", result.stdout)
        self.assertEqual(self.calls(), ["gitleaks-baseline", "commit-inventory", "scan-count-validator", "validator-baseline"])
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
            ["gitleaks-baseline", "commit-inventory", "scan-count-validator", "validator-baseline"],
        )
        self.assert_temp_workspace_cleaned()


class GitleaksNecessityContractTests(unittest.TestCase):
    def test_baseline_report_accepts_only_an_empty_json_array(self):
        self.assertEqual(verify_baseline_report([]), [])
        self.assertTrue(verify_baseline_report([{"RuleID": "generic-api-key"}]))
        self.assertTrue(verify_baseline_report({}))
        self.assertTrue(verify_baseline_report(None))

    def test_necessity_config_removes_only_the_exact_twenty_eight_line_exceptions(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        reduced = build_necessity_config(config)
        original = config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 45)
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

    def test_necessity_report_requires_exactly_twenty_eight_unique_full_coordinate_findings(self):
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


if __name__ == "__main__":
    unittest.main()
