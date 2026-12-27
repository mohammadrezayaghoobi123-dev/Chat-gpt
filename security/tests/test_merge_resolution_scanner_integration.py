import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
SCANNER = ROOT / "security" / "scan_merge_resolution_secrets.py"
GITLEAKS_BIN = os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks")
sys.path.insert(0, str(ROOT / "security"))
from scan_merge_resolution_secrets import ScanError, scan_one_merge


def run(command, *, cwd=None, expected=0, env=None):
    result = subprocess.run(command, cwd=cwd, env=env, text=True, capture_output=True, check=False)
    if result.returncode != expected:
        raise AssertionError(
            f"command returned {result.returncode}, expected {expected}: {command!r}\n"
            f"stdout={result.stdout}\nstderr={result.stderr}"
        )
    return result


@unittest.skipUnless(pathlib.Path(GITLEAKS_BIN).is_file(), "pinned Gitleaks binary is unavailable")
class MergeResolutionScannerIntegrationTests(unittest.TestCase):
    def create_merge_repo(self, root):
        repo = root / "repo"
        repo.mkdir()
        run(["git", "init", "-b", "main"], cwd=repo)
        run(["git", "config", "user.name", "Synthetic Scanner Test"], cwd=repo)
        run(["git", "config", "user.email", "synthetic@example.invalid"], cwd=repo)

        target = repo / "conflict.txt"
        target.write_text("setting=base\n", encoding="utf-8")
        run(["git", "add", "conflict.txt"], cwd=repo)
        run(["git", "commit", "-m", "base"], cwd=repo)

        run(["git", "checkout", "-b", "side"], cwd=repo)
        target.write_text("setting=side\n", encoding="utf-8")
        run(["git", "commit", "-am", "side change"], cwd=repo)

        run(["git", "checkout", "main"], cwd=repo)
        target.write_text("setting=main\n", encoding="utf-8")
        run(["git", "commit", "-am", "main change"], cwd=repo)

        merge = subprocess.run(
            ["git", "merge", "--no-commit", "side"],
            cwd=repo,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(merge.returncode, 0, "fixture must produce a real merge conflict")
        marker = "SYNTHETIC_MERGE_RESOLUTION_ONLY_SENTINEL"
        target.write_text(f"setting=resolved\n{marker}\n", encoding="utf-8")
        run(["git", "add", "conflict.txt"], cwd=repo)
        run(["git", "commit", "-m", "resolve merge with synthetic marker"], cwd=repo)
        merge_sha = run(["git", "rev-parse", "HEAD"], cwd=repo).stdout.strip()
        return repo, merge_sha, marker

    def write_config(self, repo, merge_sha, marker):
        config = repo / ".gitleaks.toml"
        config.write_text(
            'title = "Synthetic merge-resolution scanner fixture"\n'
            'minVersion = "8.30.1"\n'
            '[extend]\nuseDefault = false\n'
            '[[rules]]\n'
            'id = "synthetic-merge-resolution"\n'
            'description = "Synthetic merge resolution marker"\n'
            f"regex = '''{marker}'''\n"
            '[[allowlists]]\n'
            'description = "Exact merge SHA, path, rule and line only"\n'
            'targetRules = ["synthetic-merge-resolution"]\n'
            'condition = "AND"\n'
            f'commits = ["{merge_sha}"]\n'
            "paths = ['''^conflict\\.txt$''']\n"
            'regexTarget = "line"\n'
            f"regexes = ['''{marker}''']\n",
            encoding="utf-8",
        )
        return config

    def create_octopus_repo(self, root, include_marker):
        repo = root / "octopus-repo"
        repo.mkdir()
        run(["git", "init", "-b", "main"], cwd=repo)
        run(["git", "config", "user.name", "Synthetic Scanner Test"], cwd=repo)
        run(["git", "config", "user.email", "synthetic@example.invalid"], cwd=repo)
        (repo / "base.txt").write_text("base\n", encoding="utf-8")
        run(["git", "add", "base.txt"], cwd=repo)
        run(["git", "commit", "-m", "base"], cwd=repo)

        run(["git", "checkout", "-b", "one"], cwd=repo)
        (repo / "one.txt").write_text("branch one\n", encoding="utf-8")
        run(["git", "add", "one.txt"], cwd=repo)
        run(["git", "commit", "-m", "branch one"], cwd=repo)

        run(["git", "checkout", "main"], cwd=repo)
        run(["git", "checkout", "-b", "two"], cwd=repo)
        marker = "SYNTHETIC_OCTOPUS_FIRST_PARENT_SENTINEL"
        text = f"branch two\n{marker}\n" if include_marker else "branch two\n"
        (repo / "two.txt").write_text(text, encoding="utf-8")
        run(["git", "add", "two.txt"], cwd=repo)
        run(["git", "commit", "-m", "branch two"], cwd=repo)

        run(["git", "checkout", "main"], cwd=repo)
        run(["git", "merge", "--no-ff", "-m", "octopus merge", "one", "two"], cwd=repo)
        merge_sha = run(["git", "rev-parse", "HEAD"], cwd=repo).stdout.strip()
        parent_count = len(run(["git", "rev-list", "--parents", "-n", "1", "HEAD"], cwd=repo).stdout.split()) - 1
        self.assertEqual(parent_count, 3)
        return repo, merge_sha, marker

    def write_octopus_config(self, repo, marker, merge_sha=None):
        lines = [
            'title = "Synthetic octopus scanner fixture"',
            'minVersion = "8.30.1"',
            "[extend]",
            "useDefault = false",
            "",
            "[[rules]]",
            'id = "synthetic-octopus"',
            'description = "Synthetic octopus marker"',
            f"regex = '''{marker}'''",
        ]
        if merge_sha is not None:
            lines.extend([
                "",
                "[[allowlists]]",
                'description = "Must not suppress findings in conservative octopus mode"',
                'targetRules = ["synthetic-octopus"]',
                'condition = "AND"',
                f'commits = ["{merge_sha}"]',
                r"paths = ['''^two\.txt$''']",
                'regexTarget = "line"',
                f"regexes = ['''{marker}''']",
            ])
        config = repo / ".gitleaks.toml"
        config.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return config

    def run_scanner(self, repo, config, summary, expected, env=None):
        return run(
            [
                sys.executable,
                str(SCANNER),
                "--repo",
                str(repo),
                "--config",
                str(config),
                "--gitleaks-bin",
                GITLEAKS_BIN,
                "--summary",
                str(summary),
            ],
            expected=expected,
            env=env,
        )

    def test_gitleaks_findings_exit_with_empty_report_is_not_marked_covered(self):
        with tempfile.TemporaryDirectory(prefix="gitleaks-inconsistent-result-") as temporary:
            root = pathlib.Path(temporary)
            repo = root / "repo"
            repo.mkdir()
            fake_gitleaks = root / "fake-gitleaks"
            fake_gitleaks.write_text(
                "#!/usr/bin/env python3\n"
                "import pathlib, sys\n"
                "report = pathlib.Path(sys.argv[sys.argv.index('--report-path') + 1])\n"
                "report.write_text('[]', encoding='utf-8')\n"
                "sys.exit(2)\n",
                encoding="utf-8",
            )
            fake_gitleaks.chmod(0o755)
            config = {
                "title": "Synthetic status/report consistency",
                "extend": {"useDefault": False},
                "rules": [],
                "allowlists": [],
            }

            with self.assertRaisesRegex(ScanError, "exit code 2 with an empty report"):
                scan_one_merge(
                    repo=repo,
                    gitleaks_bin=str(fake_gitleaks),
                    base_config=config,
                    merge_sha="a" * 40,
                    workspace=root,
                    diff_mode="remerge",
                )

    def test_exact_merge_scoped_allowlist_covers_only_the_bound_remerge_diff(self):
        with tempfile.TemporaryDirectory(prefix="merge-resolution-scanner-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_merge_repo(root)
            config = self.write_config(repo, merge_sha, marker)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=0)
            summary = json.loads(summary_path.read_text(encoding="utf-8"))

            self.assertIn("status=complete", result.stdout)
            self.assertEqual(summary["merge_count"], 1)
            self.assertEqual(summary["covered_count"], 1)
            self.assertEqual(summary["unsupported_merge_count"], 0)
            self.assertEqual(summary["scans"][0]["merge_sha"], merge_sha)
            self.assertEqual(summary["scans"][0]["adjusted_allowlist_count"], 1)
            self.assertEqual(summary["scans"][0]["finding_count"], 0)

    def test_ambient_git_environment_cannot_redirect_repository_observation(self):
        with tempfile.TemporaryDirectory(prefix="merge-resolution-env-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_merge_repo(root)
            config = self.write_config(repo, merge_sha, marker)
            summary_path = root / "summary.json"
            unrelated_git_dir = root / "unrelated.git"
            run(["git", "init", "--bare", str(unrelated_git_dir)])
            env = os.environ.copy()
            env["GIT_DIR"] = str(unrelated_git_dir)
            env["GIT_WORK_TREE"] = str(root)

            result = self.run_scanner(repo, config, summary_path, expected=0, env=env)
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
            self.assertIn("status=complete", result.stdout)
            self.assertEqual(summary["covered_count"], 1)
            self.assertEqual(summary["scans"][0]["merge_sha"], merge_sha)

    def test_wrong_merge_sha_does_not_suppress_resolution_finding(self):
        with tempfile.TemporaryDirectory(prefix="merge-resolution-wrong-sha-") as temporary:
            root = pathlib.Path(temporary)
            repo, _merge_sha, marker = self.create_merge_repo(root)
            config = self.write_config(repo, "f" * 40, marker)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=1)
            self.assertIn("unallowlisted finding", result.stderr)
            self.assertNotIn(marker, result.stdout + result.stderr)

    def test_octopus_merge_uses_conservative_first_parent_scan(self):
        with tempfile.TemporaryDirectory(prefix="octopus-clean-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_octopus_repo(root, include_marker=False)
            config = self.write_octopus_config(repo, marker)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=0)
            summary = json.loads(summary_path.read_text(encoding="utf-8"))

            self.assertIn("status=complete", result.stdout)
            self.assertEqual(summary["merge_count"], 1)
            self.assertEqual(summary["covered_count"], 1)
            self.assertEqual(summary["octopus_conservative_count"], 1)
            self.assertEqual(summary["scans"][0]["merge_sha"], merge_sha)
            self.assertEqual(summary["scans"][0]["diff_mode"], "first-parent")
            self.assertEqual(summary["scans"][0]["adjusted_allowlist_count"], 0)

    def test_octopus_first_parent_scan_fails_closed_even_when_merge_scoped_allowlist_matches(self):
        with tempfile.TemporaryDirectory(prefix="octopus-finding-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_octopus_repo(root, include_marker=True)
            config = self.write_octopus_config(repo, marker, merge_sha)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=1)
            self.assertIn("unallowlisted finding", result.stderr)
            self.assertNotIn(marker, result.stdout + result.stderr)


    def test_replace_refs_fail_closed_before_claiming_merge_coverage(self):
        with tempfile.TemporaryDirectory(prefix="merge-resolution-replace-ref-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_merge_repo(root)
            replacement = run(
                ["git", "rev-parse", f"{merge_sha}^1"],
                cwd=repo,
            ).stdout.strip()
            run(["git", "replace", merge_sha, replacement], cwd=repo)

            config = self.write_config(repo, merge_sha, marker)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=1)

            self.assertIn("replace_refs_present", result.stderr.lower())
            self.assertFalse(summary_path.exists(), "an incomplete replace-ref snapshot must not emit a coverage summary")


if __name__ == "__main__":
    unittest.main()
