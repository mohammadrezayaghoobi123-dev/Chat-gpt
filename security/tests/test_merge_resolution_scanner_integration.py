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


def run(command, *, cwd=None, expected=0):
    result = subprocess.run(command, cwd=cwd, text=True, capture_output=True, check=False)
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
            'paths = [\'\'^conflict\\.txt$\'\']\n'
            'regexTarget = "line"\n'
            f"regexes = ['''{marker}''']\n",
            encoding="utf-8",
        )
        return config

    def run_scanner(self, repo, config, summary, expected):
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

    def test_wrong_merge_sha_does_not_suppress_resolution_finding(self):
        with tempfile.TemporaryDirectory(prefix="merge-resolution-wrong-sha-") as temporary:
            root = pathlib.Path(temporary)
            repo, merge_sha, marker = self.create_merge_repo(root)
            config = self.write_config(repo, "f" * 40, marker)
            summary_path = root / "summary.json"

            result = self.run_scanner(repo, config, summary_path, expected=1)
            self.assertIn("unallowlisted finding", result.stderr)
            self.assertNotIn(marker, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
