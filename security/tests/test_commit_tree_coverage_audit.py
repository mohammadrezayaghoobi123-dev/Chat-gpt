from __future__ import annotations

import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

from commit_tree_coverage_audit import AuditError, audit

GITLEAKS_BIN = os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks")


class CommitTreeCoverageAuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = Path(self.temp.name) / "repo"
        self.repo.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Coverage Audit Test")
        self.git("config", "user.email", "coverage@example.invalid")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args, input_text=None):
        env = os.environ.copy()
        env.update({
            "GIT_AUTHOR_DATE": "2020-01-01T00:00:00Z",
            "GIT_COMMITTER_DATE": "2020-01-01T00:00:00Z",
        })
        return subprocess.run(
            ["git", "-C", str(self.repo), *args],
            check=True,
            text=True,
            capture_output=True,
            input=input_text,
            env=env,
        ).stdout.strip()

    def commit_file(self, name, content):
        (self.repo / name).write_text(content, encoding="utf-8")
        self.git("add", name)
        self.git("commit", "-m", name)
        return self.git("rev-parse", "HEAD")

    def test_reconciles_nonempty_nonmerge_diffs_and_separate_merge_scan(self):
        self.commit_file("root.txt", "root")
        self.git("branch", "side")
        self.commit_file("main.txt", "main")
        self.git("checkout", "side")
        self.commit_file("side.txt", "side")
        self.git("checkout", "main")
        self.git("merge", "--no-ff", "side", "-m", "merge side")
        self.git("commit", "--allow-empty", "-m", "empty commit")

        result = audit(self.repo, 3)

        self.assertEqual(result, {
            "reachable_commits": 5,
            "merge_commits": 1,
            "nonmerge_commits": 4,
            "empty_nonmerge_commits": 1,
            "gitleaks_eligible_non_deleted_text_fragment_commits": 3,
            "gitleaks_binary_only_unclassified_commits": 0,
            "gitleaks_commits_scanned": 3,
        })

    def test_deletion_only_commit_is_not_counted_as_a_gitleaks_added_content_scan(self):
        self.commit_file("root.txt", "root")
        (self.repo / "root.txt").unlink()
        self.git("add", "-A")
        self.git("commit", "-m", "delete only")

        result = audit(self.repo, 1)
        self.assertEqual(result["nonmerge_commits"], 2)
        self.assertEqual(result["gitleaks_eligible_non_deleted_text_fragment_commits"], 1)


    @unittest.skipUnless(Path(GITLEAKS_BIN).is_file(), "pinned Gitleaks binary is unavailable")
    def test_pinned_gitleaks_counts_a_binary_only_added_commit(self):
        self.commit_file("root.txt", "root text\n")
        (self.repo / "payload.bin").write_bytes(b"\x00\x01\x02\xffbinary-payload")
        self.git("add", "payload.bin")
        self.git("commit", "-m", "add binary payload")

        config = self.repo / ".gitleaks.toml"
        config.write_text(
            'title = "Binary commit coverage fixture"\n'
            'minVersion = "8.30.1"\n'
            '[extend]\nuseDefault = false\n',
            encoding="utf-8",
        )
        report = self.repo / "gitleaks-report.json"
        result = subprocess.run(
            [
                GITLEAKS_BIN, "git", "--config", str(config), "--redact",
                "--exit-code", "2", "--report-format", "json",
                "--report-path", str(report), "--log-opts=--all", ".",
            ],
            cwd=self.repo,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        match = re.search(r"(\d+) commits scanned\.", result.stdout + result.stderr)
        self.assertIsNotNone(match, result.stdout + result.stderr)
        scanned = int(match.group(1))
        self.assertEqual(scanned, 1, result.stdout + result.stderr)

        audited = audit(self.repo, scanned)
        with self.assertRaisesRegex(AuditError, "binary-only commits require independent archive classification"):
            audit(self.repo, scanned)


    @unittest.skipUnless(Path(GITLEAKS_BIN).is_file(), "pinned Gitleaks binary is unavailable")
    def test_pinned_gitleaks_counts_deletion_hunk_in_a_file_that_remains(self):
        self.commit_file("retained.txt", "keep this line\nremove this line\n")
        (self.repo / "retained.txt").write_text("keep this line\n", encoding="utf-8")
        self.git("add", "retained.txt")
        self.git("commit", "-m", "remove one line but retain file")

        config = self.repo / ".gitleaks.toml"
        config.write_text(
            'title = "Deletion hunk coverage fixture"\n'
            'minVersion = "8.30.1"\n'
            '[extend]\nuseDefault = false\n',
            encoding="utf-8",
        )
        report = self.repo / "gitleaks-report.json"
        result = subprocess.run(
            [
                GITLEAKS_BIN, "git", "--config", str(config), "--redact",
                "--exit-code", "2", "--report-format", "json",
                "--report-path", str(report), "--log-opts=--all", ".",
            ],
            cwd=self.repo,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        match = re.search(r"(\d+) commits scanned\.", result.stdout + result.stderr)
        self.assertIsNotNone(match, result.stdout + result.stderr)
        scanned = int(match.group(1))
        self.assertEqual(scanned, 2, result.stdout + result.stderr)
        audited = audit(self.repo, scanned)
        self.assertEqual(audited["gitleaks_eligible_non_deleted_text_fragment_commits"], 2)

    def test_fails_when_gitleaks_count_does_not_match_added_content_commits(self):
        self.commit_file("root.txt", "root")
        with self.assertRaisesRegex(AuditError, "does not match"):
            audit(self.repo, 2)

    def test_fails_closed_for_shallow_repository(self):
        head = self.commit_file("root.txt", "root")
        (self.repo / ".git" / "shallow").write_text(head + "\n", encoding="ascii")
        with self.assertRaisesRegex(AuditError, "shallow"):
            audit(self.repo, 1)


if __name__ == "__main__":
    unittest.main()
