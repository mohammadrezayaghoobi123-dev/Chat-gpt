import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))
from count_git_addition_commits import build_inventory

GITLEAKS_BIN = os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks")


def run(command, *, cwd=None, expected=0):
    result = subprocess.run(
        command, cwd=cwd, text=True, capture_output=True, check=False,
    )
    if result.returncode != expected:
        raise AssertionError(
            f"command returned {result.returncode}, expected {expected}: {command!r}"
        )
    return result


@unittest.skipUnless(pathlib.Path(GITLEAKS_BIN).is_file(), "pinned Gitleaks binary is unavailable")
class GitleaksCommitCountIntegrationTests(unittest.TestCase):
    def test_full_history_commit_count_matches_independent_addition_inventory(self):
        with tempfile.TemporaryDirectory(prefix="gitleaks-count-parity-") as temporary:
            root = pathlib.Path(temporary)
            repo = root / "repo"
            repo.mkdir()
            run(["git", "init", "-b", "main"], cwd=repo)
            run(["git", "config", "user.name", "Synthetic Count Test"], cwd=repo)
            run(["git", "config", "user.email", "count@example.invalid"], cwd=repo)

            (repo / "root.txt").write_text("ordinary root text\n", encoding="utf-8")
            run(["git", "add", "root.txt"], cwd=repo)
            run(["git", "commit", "-m", "root addition"], cwd=repo)

            (repo / "second.txt").write_text("ordinary second text\n", encoding="utf-8")
            run(["git", "add", "second.txt"], cwd=repo)
            run(["git", "commit", "-m", "second addition"], cwd=repo)

            (repo / "second.txt").unlink()
            run(["git", "add", "-A"], cwd=repo)
            run(["git", "commit", "-m", "deletion only"], cwd=repo)

            run(["git", "commit", "--allow-empty", "-m", "empty commit"], cwd=repo)

            with (repo / "root.txt").open("a", encoding="utf-8") as handle:
                handle.write("one more ordinary line\n")
            run(["git", "commit", "-am", "modification addition"], cwd=repo)

            inventory = build_inventory(repo)
            self.assertEqual(inventory["eligible_addition_commit_count"], 3)

            (repo / "binary.bin").write_bytes(b"\\x00\\x01\\x02\\xff")
            run(["git", "add", "binary.bin"], cwd=repo)
            run(["git", "commit", "-m", "binary-only addition"], cwd=repo)
            inventory_with_binary = build_inventory(repo)
            self.assertEqual(inventory_with_binary["eligible_addition_commit_count"], 3)

            config = root / "gitleaks.toml"
            config.write_text(
                'title = "Synthetic commit count parity"\n'
                '[extend]\nuseDefault = true\n',
                encoding="utf-8",
            )
            report = root / "report.json"
            result = run(
                [
                    GITLEAKS_BIN, "git", "--config", str(config), "--redact",
                    "--exit-code", "2", "--report-format", "json",
                    "--report-path", str(report), "--log-opts=--all", str(repo),
                ],
                expected=0,
            )
            count_lines = [
                line for line in (result.stdout + "\n" + result.stderr).splitlines()
                if re.fullmatch(r"\s*INF\s+[0-9]+\s+commits scanned\.\s*", line)
            ]
            self.assertEqual(len(count_lines), 1, result.stdout + result.stderr)
            scanned = int(re.search(r"([0-9]+)", count_lines[0]).group(1))
            self.assertEqual(scanned, inventory["eligible_addition_commit_count"])
            self.assertEqual(json.loads(report.read_text(encoding="utf-8")), [])




if __name__ == "__main__":
    unittest.main()
