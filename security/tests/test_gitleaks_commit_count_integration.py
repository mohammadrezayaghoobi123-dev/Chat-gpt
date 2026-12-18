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
            expected = inventory["eligible_addition_commit_count"]
            self.assertEqual(expected, 3)

            (repo / "binary.bin").write_bytes(b"\x00\x01\x02\xff")
            run(["git", "add", "binary.bin"], cwd=repo)
            run(["git", "commit", "-m", "binary-only addition"], cwd=repo)
            inventory_with_binary = build_inventory(repo)
            self.assertEqual(inventory_with_binary["eligible_addition_commit_count"], expected)

            config = root / "gitleaks.toml"
            config.write_text(
                'title = "Synthetic commit count parity"\n'
                '[extend]\nuseDefault = true\n',
                encoding="utf-8",
            )
            report = root / "report.json"
            result = subprocess.run(
                [
                    GITLEAKS_BIN, "git", "--config", str(config), "--redact",
                    "--exit-code", "2", "--report-format", "json",
                    "--report-path", str(report), "--log-opts=--all", str(repo),
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            ansi_escape = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
            count_lines = [
                normalized for line in (result.stdout + "\n" + result.stderr).splitlines()
                if (normalized := ansi_escape.sub("", line)) and
                re.search(r"\bINF\s+[0-9]+\s+commits scanned\.\s*$", normalized, re.IGNORECASE)
            ]
            observed = (
                int(re.search(r"\bINF\s+([0-9]+)\s+commits scanned\.", count_lines[0], re.IGNORECASE).group(1))
                if len(count_lines) == 1 else -1
            )
            diagnostic = {
                "schema_version": 1,
                "expected_eligible_addition_commits": expected,
                "observed_gitleaks_commits": observed,
                "count_record_count": len(count_lines),
                "gitleaks_exit_code": result.returncode,
                "binary_only_commit_excluded_by_inventory": (
                    inventory_with_binary["eligible_addition_commit_count"] == expected
                ),
            }
            diagnostic_path = pathlib.Path(
                os.environ.get("RUNNER_TEMP", tempfile.gettempdir())
            ) / "gitleaks-count-parity.json"
            diagnostic_path.write_text(
                json.dumps(diagnostic, sort_keys=True, separators=(",", ":")) + "\n",
                encoding="utf-8",
            )
            output_path = os.environ.get("GITHUB_OUTPUT")
            if output_path:
                artifact_name = (
                    f"gitleaks-count-parity-e{expected}-o{observed}"
                    f"-records{len(count_lines)}-exit{result.returncode}"
                )
                with open(output_path, "a", encoding="utf-8") as output:
                    output.write(f"artifact_name={artifact_name}\n")

            self.assertEqual(result.returncode, 0, f"Gitleaks exit code={result.returncode}")
            self.assertEqual(len(count_lines), 1, f"count records={len(count_lines)}")
            self.assertEqual(observed, expected, f"expected={expected} observed={observed}")
            self.assertEqual(json.loads(report.read_text(encoding="utf-8")), [])



if __name__ == "__main__":
    unittest.main()
