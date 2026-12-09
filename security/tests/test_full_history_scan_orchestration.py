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
if [[ "$validator" == *"gitleaks_necessity_matrix.py" ]]; then
  if [[ "$*" == *"--discover-line-exceptions"* ]]; then
    echo necessity-matrix-discovery >> "$CALL_LOG"
  else
    echo necessity-matrix-run >> "$CALL_LOG"
    echo "NECESSITY_MATRIX_PASS test-double"
  fi
  exit "${NECESSITY_MATRIX_STATUS:-0}"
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

    def run_orchestrator(self, script_path=SCRIPT, working_directory=ROOT, **overrides):
        self.assertIsNotNone(self.bash, "Bash is required to execute the workflow orchestrator")
        env = os.environ.copy()
        env.update(
            {
                "CALL_LOG": str(self.log),
                "ARGS_LOG": str(self.args_log),
                "TMPDIR": str(self.tmpdir),
                "GITLEAKS_BIN": str(self.gitleaks),
                "PYTHON_BIN": str(self.python),
                            "BASELINE_STATUS": "0",
                "NECESSITY_STATUS": "2",
            }
        )
        env.update({key: str(value) for key, value in overrides.items()})
        return subprocess.run(
            [self.bash, str(script_path)],
            cwd=working_directory,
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

    def test_missing_manifest_runs_discovery_only_after_clean_baseline(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("full-history baseline: PASS", result.stdout)
        self.assertIn("NECESSITY_NOT_RUN: UNKNOWN", result.stdout)
        self.assertNotIn("NECESSITY_MATRIX_PASS", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "validator-baseline", "necessity-matrix-discovery"],
        )
        arguments = self.args_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(arguments.count("--log-opts=--all"), 1, arguments)
        self.assertEqual(arguments.count("--config"), 1, arguments)
        self.assertEqual(arguments[arguments.index("--config") + 1], ".gitleaks.toml")
        self.assertNotIn("--necessity-report", arguments)
        self.assertNotIn("--necessity-config", arguments)
        self.assert_temp_workspace_cleaned()

    def test_manifest_environment_override_cannot_forge_the_canonical_manifest(self):
        result = self.run_orchestrator(NECESSITY_MANIFEST="security/not-present-manifest.json")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NECESSITY_NOT_RUN: UNKNOWN", result.stdout)
        self.assertNotIn("NECESSITY_MATRIX_PASS", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "validator-baseline", "necessity-matrix-discovery"],
        )
        self.assert_temp_workspace_cleaned()

    def test_missing_canonical_manifest_uses_discovery_even_if_override_exists(self):
        isolated_root = self.temp_root / "missing-manifest-repository"
        security_dir = isolated_root / "security"
        security_dir.mkdir(parents=True)
        isolated_script = security_dir / "run_full_history_secret_scan.sh"
        shutil.copy2(SCRIPT, isolated_script)

        result = self.run_orchestrator(
            script_path=isolated_script,
            working_directory=isolated_root,
            NECESSITY_MANIFEST=str(ROOT / "security" / "gitleaks-necessity-manifest.json"),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NECESSITY_NOT_RUN: UNKNOWN", result.stdout)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "validator-baseline", "necessity-matrix-discovery"],
        )
        self.assert_temp_workspace_cleaned()

    def test_necessity_matrix_failure_stops_the_orchestrator(self):
        result = self.run_orchestrator(NECESSITY_MATRIX_STATUS=7)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(
            self.calls(),
            ["gitleaks-baseline", "validator-baseline", "necessity-matrix-discovery"],
        )
        self.assert_temp_workspace_cleaned()


class GitleaksNecessityContractTests(unittest.TestCase):
    def test_baseline_report_accepts_only_an_empty_json_array(self):
        self.assertEqual(verify_baseline_report([]), [])
        self.assertTrue(verify_baseline_report([{"RuleID": "generic-api-key"}]))
        self.assertTrue(verify_baseline_report({}))
        self.assertTrue(verify_baseline_report(None))

    def test_necessity_config_removes_only_the_exact_twenty_seven_line_exceptions(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        reduced = build_necessity_config(config)
        original = config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 44)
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

    def test_necessity_report_requires_exactly_twenty_seven_unique_full_coordinate_findings(self):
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
