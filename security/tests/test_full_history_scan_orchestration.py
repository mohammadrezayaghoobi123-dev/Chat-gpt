import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
import zipfile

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
printf '1 commits scanned.\n'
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
if [[ "$validator" == "security/tests/verify_gitleaks_commit_count_semantics.py" ]]; then
  echo validator-semantics >> "$CALL_LOG"
  exit "${SEMANTICS_VALIDATOR_STATUS:-0}"
fi
if [[ "$validator" == "security/verify_gitleaks_commit_coverage.py" ]]; then
  echo validator-coverage >> "$CALL_LOG"
  exit "${COVERAGE_VALIDATOR_STATUS:-0}"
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
        self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_gitleaks_semantics_preflight_failure_stops_before_history_scan(self):
        result = self.run_orchestrator(SEMANTICS_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ["validator-semantics"])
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
        self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_baseline_operational_errors_fail_closed(self):
        for status in (1, 7, 124, 137, 143):
            with self.subTest(status=status):
                self.log.unlink(missing_ok=True)
                result = self.run_orchestrator(BASELINE_STATUS=status)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline"])
                self.assert_temp_workspace_cleaned()

    def test_missing_or_empty_baseline_report_stops_before_downstream_action(self):
        for mode in ("missing", "empty"):
            with self.subTest(mode=mode):
                self.log.unlink(missing_ok=True)
                result = self.run_orchestrator(BASELINE_REPORT_MODE=mode)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline"])
                self.assert_temp_workspace_cleaned()

    def test_baseline_report_validation_failure_stops_before_necessity(self):
        result = self.run_orchestrator(BASELINE_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline", "validator-coverage", "validator-baseline"])
        self.assert_temp_workspace_cleaned()

    def test_legacy_necessity_proof_is_explicitly_not_run_without_reviewed_manifest(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("NECESSITY_NOT_RUN", result.stdout)
        self.assertIn("UNKNOWN", result.stdout)
        self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline", "validator-coverage", "validator-baseline"])
        arguments = self.args_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(arguments.count("--log-opts=--all --no-merges --no-renames"), 1, arguments)
        self.assertNotIn("--necessity-report", arguments)
        self.assertNotIn("--necessity-config", arguments)
        self.assert_temp_workspace_cleaned()

    def test_coverage_parity_failure_stops_before_allowlist_validation(self):
        result = self.run_orchestrator(COVERAGE_VALIDATOR_STATUS=1)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.calls(), ["validator-semantics", "gitleaks-baseline", "validator-coverage"])
        self.assert_temp_workspace_cleaned()

    def test_successful_baseline_scan_does_not_claim_necessity_proof(self):
        result = self.run_orchestrator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("full-history baseline: PASS", result.stdout)
        self.assertIn("NECESSITY_NOT_RUN", result.stdout)
        self.assertEqual(
            self.calls(),
            ["validator-semantics", "gitleaks-baseline", "validator-coverage", "validator-baseline"],
        )
        self.assert_temp_workspace_cleaned()


class GitleaksNecessityContractTests(unittest.TestCase):
    def test_baseline_report_accepts_only_an_empty_json_array(self):
        self.assertEqual(verify_baseline_report([]), [])
        self.assertTrue(verify_baseline_report([{"RuleID": "generic-api-key"}]))
        self.assertTrue(verify_baseline_report({}))
        self.assertTrue(verify_baseline_report(None))

    def test_necessity_config_removes_only_the_exact_eighteen_line_exceptions(self):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            config = tomllib.load(handle)
        reduced = build_necessity_config(config)
        original = config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 35)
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

    def test_necessity_report_requires_exactly_eighteen_unique_full_coordinate_findings(self):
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



class GitleaksCommitCoverageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.repository = self.root / "repository"
        self.repository.mkdir()
        self.scan_log = self.root / "gitleaks.log"
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Coverage Test")
        self.git("config", "user.email", "coverage@example.invalid")
        (self.repository / "tracked.txt").write_text("root\n", encoding="utf-8")
        (self.repository / "remove-me.txt").write_text("remove me\n", encoding="utf-8")
        (self.repository / "a-delete.txt").write_text("delete me\n", encoding="utf-8")
        (self.repository / "delete-lines.txt").write_text("line one\nline two\n", encoding="utf-8")
        (self.repository / "rename-source.txt").write_text("before rename\n", encoding="utf-8")
        self.git("add", "tracked.txt", "remove-me.txt", "a-delete.txt", "delete-lines.txt", "rename-source.txt")
        self.git("commit", "-qm", "root")
        self.git("commit", "--allow-empty", "-qm", "empty commit")
        (self.repository / "delete-lines.txt").write_text("line one\n", encoding="utf-8")
        self.git("commit", "-qam", "deletion-only modification")
        (self.repository / "remove-me.txt").unlink()
        self.git("add", "-u", "remove-me.txt")
        self.git("commit", "-qm", "deletion only")
        (self.repository / "a-delete.txt").unlink()
        (self.repository / "z-add.txt").write_text("added alongside deletion\n", encoding="utf-8")
        self.git("add", "-u", "a-delete.txt")
        self.git("add", "z-add.txt")
        self.git("commit", "-qm", "mixed deletion and addition")
        (self.repository / "tracked.txt").write_text("root\nmain change\n", encoding="utf-8")
        self.git("commit", "-qam", "main change")
        os.chmod(self.repository / "tracked.txt", 0o755)
        self.git("add", "tracked.txt")
        self.git("commit", "-qm", "mode-only change")
        with zipfile.ZipFile(self.repository / "binary.zip", "w") as archive:
            archive.writestr("payload.txt", "binary archive fixture")
        self.git("add", "binary.zip")
        self.git("commit", "-qm", "binary archive change")
        (self.repository / "image.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00non-archive binary fixture")
        self.git("add", "image.png")
        self.git("commit", "-qm", "non-archive binary change")
        self.git("mv", "rename-source.txt", "rename-target.txt")
        with (self.repository / "rename-target.txt").open("a", encoding="utf-8") as handle:
            handle.write("after rename\n")
        self.git("add", "rename-target.txt")
        self.git("commit", "-qm", "renamed file with addition")
        self.git("branch", "feature")
        self.git("checkout", "-q", "feature")
        (self.repository / "feature.txt").write_text("feature\n", encoding="utf-8")
        self.git("add", "feature.txt")
        self.git("commit", "-qm", "feature change")
        self.git("checkout", "-q", "main")
        self.git("merge", "--no-ff", "-qm", "merge feature", "feature")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args):
        return subprocess.run(
            ["git", *args],
            cwd=self.repository,
            capture_output=True,
            text=True,
            check=True,
        )

    def run_verifier(self, log_text):
        self.scan_log.write_text(log_text, encoding="utf-8")
        return subprocess.run(
            [
                sys.executable,
                str(ROOT / "security" / "verify_gitleaks_commit_coverage.py"),
                "--repository",
                str(self.repository),
                "--scan-log",
                str(self.scan_log),
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_accepts_exact_gitleaks_eligible_non_merge_commit_count(self):
        result = self.run_verifier("\x1b[1m6 commits scanned.\x1b[0m\nINFO no leaks found\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("expected_scannable_non_merge=6 observed=6", result.stdout)

    def test_rejects_gitleaks_count_that_omits_scannable_commits(self):
        result = self.run_verifier("INFO 2 commits scanned.\nINFO no leaks found\n")
        self.assertEqual(result.returncode, 1)
        self.assertIn("expected 6 scannable non-merge commits, observed 2", result.stderr)

    def test_rejects_missing_or_ambiguous_scan_count(self):
        for log_text in ("INFO no leaks found\n", "1 commits scanned.\n2 commits scanned.\n"):
            with self.subTest(log_text=log_text):
                result = self.run_verifier(log_text)
                self.assertEqual(result.returncode, 1)
                self.assertIn("exactly one commit-scan count", result.stderr)

    def test_rejects_zero_commits_scanned(self):
        result = self.run_verifier("INFO 0 commits scanned.\n")
        self.assertEqual(result.returncode, 1)
        self.assertIn("reported zero commits scanned", result.stderr)


    def test_history_enumeration_uses_a_bounded_number_of_git_processes(self):
        wrapper_dir = self.root / "bin"
        wrapper_dir.mkdir()
        git_log = self.root / "git-calls.log"
        real_git = shutil.which("git")
        self.assertIsNotNone(real_git)
        wrapper = wrapper_dir / "git"
        wrapper.write_text(
            "#!/bin/sh\\n"
            'printf \'%s\\n\' "$*" >> "$GIT_CALL_LOG"\\n'
            f'exec "{real_git}" "$@"\\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        env = os.environ.copy()
        env["PATH"] = str(wrapper_dir) + os.pathsep + env.get("PATH", "")
        env["GIT_CALL_LOG"] = str(git_log)
        self.scan_log.write_text("6 commits scanned.\\n", encoding="utf-8")
        result = subprocess.run(
            [
                sys.executable,
                str(ROOT / "security" / "verify_gitleaks_commit_coverage.py"),
                "--repository",
                str(self.repository),
                "--scan-log",
                str(self.scan_log),
            ],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        git_calls = git_log.read_text(encoding="utf-8").splitlines()
        self.assertLessEqual(len(git_calls), 2, git_calls)


if __name__ == "__main__":
    unittest.main()
