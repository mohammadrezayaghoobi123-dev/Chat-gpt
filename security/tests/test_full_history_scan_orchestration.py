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

    def test_necessity_scan_must_return_findings_exit_code(self):
        result = self.run_orchestrator(NECESSITY_STATUS=0)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(
            self.calls(),
            [
                "gitleaks-baseline",
                "validator-baseline",
                "validator-config",
                "gitleaks-necessity",
            ],
        )
        self.assert_temp_workspace_cleaned()

    def test_necessity_report_validator_failure_stops_success(self):
        result = self.run_orchestrator(NECESSITY_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(
            self.calls(),
            [
                "gitleaks-baseline",
                "validator-baseline",
                "validator-config",
                "gitleaks-necessity",
                "validator-necessity",
            ],
        )
        self.assert_temp_workspace_cleaned()

    def test_both_history_scans_keep_all_ref_scope(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        arguments = self.args_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(arguments.count("--log-opts=--all"), 2, arguments)

    def test_successful_sequence_is_ordered_and_cleans_temporary_files(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            [
                "gitleaks-baseline",
                "validator-baseline",
                "validator-config",
                "gitleaks-necessity",
                "validator-necessity",
            ],
        )
        self.assert_temp_workspace_cleaned()


class GitleaksNecessityContractTests(unittest.TestCase):
    def test_baseline_report_accepts_only_an_empty_json_array(self):
        self.assertEqual(verify_baseline_report([]), [])
        self.assertTrue(verify_baseline_report([{"RuleID": "generic-api-key"}]))
        self.assertTrue(verify_baseline_report({}))
        self.assertTrue(verify_baseline_report(None))

    def test_necessity_config_removes_only_the_exact_thirteen_line_exceptions(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        reduced = build_necessity_config(config)
        original = config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 30)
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

    def test_necessity_report_requires_exactly_thirteen_unique_expected_tuples(self):
        expected = [
            {
                "Commit": commit,
                "File": path,
                "StartLine": line_number,
                "RuleID": "generic-api-key",
            }
            for commit, path, line_number in EXPECTED_LINE_EXCEPTIONS.values()
        ]
        self.assertEqual(verify_necessity_report(expected), [])
        self.assertTrue(verify_necessity_report(expected[:-1]))
        self.assertTrue(verify_necessity_report(expected + [expected[0]]))
        self.assertTrue(verify_necessity_report(expected + [{
            "Commit": "f" * 40,
            "File": "unexpected.txt",
            "StartLine": 1,
            "RuleID": "generic-api-key",
        }]))
        self.assertTrue(verify_necessity_report([{"Commit": "not-a-sha"}]))


if __name__ == "__main__":
    unittest.main()
