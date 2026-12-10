import importlib.util
import json
import subprocess
import tempfile
from unittest.mock import patch
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
RUNNER_PATH = ROOT / "security" / "run_gitleaks_necessity_proof.py"


def load_runner():
    if not RUNNER_PATH.is_file():
        return None
    spec = importlib.util.spec_from_file_location("run_gitleaks_necessity_proof", RUNNER_PATH)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GitleaksNecessityRunnerTests(unittest.TestCase):
    def runner(self):
        module = load_runner()
        self.assertIsNotNone(module, "necessity proof runner is not implemented")
        return module

    def test_frozen_full_policy_control_uses_the_same_immutable_scan_roots(self):
        runner = self.runner()
        helper = getattr(runner, "run_frozen_policy_control", None)
        self.assertIsNotNone(helper, "frozen Cfull policy control is not implemented")
        from unittest.mock import patch
        repository = pathlib.Path("repo")
        roots = "1" * 40 + " " + "2" * 40
        with patch.object(runner, "_run_scan", return_value=([], 0)) as scan:
            report, exit_code = helper(
                pathlib.Path("gitleaks"),
                repository,
                roots,
                pathlib.Path("cfull-frozen.json"),
            )
        self.assertEqual((report, exit_code), ([], 0))
        args = scan.call_args.args
        self.assertEqual(args[1], repository)
        self.assertEqual(args[2], repository / ".gitleaks.toml")
        self.assertEqual(args[3], roots)
        self.assertEqual(args[4], pathlib.Path("cfull-frozen.json"))

    def test_scan_log_options_are_built_only_from_frozen_snapshot_roots(self):
        runner = self.runner()
        manifest = {
            "scan_refs": [
                {"ref": "refs/heads/main", "commit": "2" * 40},
                {"ref": "refs/remotes/origin/release", "commit": "1" * 40},
                {"ref": "refs/tags/v1", "commit": "2" * 40},
            ]
        }
        self.assertEqual(runner.build_frozen_ref_log_opts(manifest), "1" * 40 + " " + "2" * 40)
        self.assertNotIn("--all", runner.build_frozen_ref_log_opts(manifest))

    def test_scan_log_options_reject_missing_or_invalid_snapshot_roots(self):
        runner = self.runner()
        with self.assertRaises(ValueError):
            runner.build_frozen_ref_log_opts({"scan_refs": []})
        with self.assertRaises(ValueError):
            runner.build_frozen_ref_log_opts({"scan_refs": [{"ref": "refs/heads/main", "commit": "bad"}]})


    def test_scan_operational_error_is_fail_closed_and_never_echoes_process_output(self):
        runner = self.runner()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            report = root / "report.json"
            completed = subprocess.CompletedProcess(
                args=["gitleaks"], returncode=7, stdout="SENTINEL_SECRET_VALUE", stderr="SENTINEL_SECRET_VALUE"
            )
            with patch.object(runner.subprocess, "run", return_value=completed):
                with self.assertRaisesRegex(RuntimeError, "operational error") as raised:
                    runner._run_scan(root / "gitleaks", root, root / "config.toml", "a" * 40, report)
            self.assertNotIn("SENTINEL_SECRET_VALUE", str(raised.exception))

    def test_scan_missing_and_malformed_reports_are_fail_closed(self):
        runner = self.runner()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            missing = root / "missing.json"
            with patch.object(
                runner.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(args=["gitleaks"], returncode=0, stdout="", stderr=""),
            ):
                with self.assertRaisesRegex(RuntimeError, "report is missing"):
                    runner._run_scan(root / "gitleaks", root, root / "config.toml", "a" * 40, missing)
            malformed = root / "malformed.json"
            malformed.write_text("{}", encoding="utf-8")
            with patch.object(
                runner.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(args=["gitleaks"], returncode=0, stdout="", stderr=""),
            ):
                with self.assertRaisesRegex(RuntimeError, "JSON finding array"):
                    runner._run_scan(root / "gitleaks", root, root / "config.toml", "a" * 40, malformed)

    def test_scan_timeout_is_unknown_and_never_echoes_timeout_output(self):
        runner = self.runner()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            timeout = subprocess.TimeoutExpired("gitleaks", 1, output="SENTINEL_SECRET_VALUE")
            with patch.object(runner.subprocess, "run", side_effect=timeout):
                with self.assertRaisesRegex(RuntimeError, "did not complete") as raised:
                    runner._run_scan(root / "gitleaks", root, root / "config.toml", "a" * 40, root / "report.json")
            self.assertNotIn("SENTINEL_SECRET_VALUE", str(raised.exception))

    def test_scan_exit_status_must_match_report_findings(self):
        runner = self.runner()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            report = root / "report.json"
            for status, content in ((0, "[{}]"), (2, "[]")):
                with self.subTest(status=status, content=content):
                    report.write_text(content, encoding="utf-8")
                    with patch.object(
                        runner.subprocess,
                        "run",
                        return_value=subprocess.CompletedProcess(
                            args=["gitleaks"], returncode=status, stdout="", stderr=""
                        ),
                    ):
                        with self.assertRaisesRegex(RuntimeError, "exit status disagrees"):
                            runner._run_scan(
                                root / "gitleaks", root, root / "config.toml", "a" * 40, report
                            )

    def test_scan_accepts_only_gitleaks_success_or_findings_exit_codes_with_report(self):
        runner = self.runner()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            report = root / "report.json"
            for status, content in ((0, "[]"), (2, "[{}]")):
                report.write_text(content, encoding="utf-8")
                with self.subTest(status=status), patch.object(
                    runner.subprocess,
                    "run",
                    return_value=subprocess.CompletedProcess(args=["gitleaks"], returncode=status, stdout="", stderr=""),
                ):
                    findings, exit_code = runner._run_scan(
                        root / "gitleaks", root, root / "config.toml", "a" * 40, report
                    )
                    self.assertEqual(findings, json.loads(content))
                    self.assertEqual(exit_code, status)


if __name__ == "__main__":
    unittest.main()
