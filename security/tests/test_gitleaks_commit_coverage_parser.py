import pathlib
import sys
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import verify_gitleaks_commit_coverage as coverage


class GitleaksCommitCoverageParserTests(unittest.TestCase):
    def test_deletion_inventory_preserves_sha1_and_sha256_commit_ids(self):
        repository = pathlib.Path("/synthetic/repository")
        for hash_length in (40, 64):
            with self.subTest(hash_length=hash_length):
                commit_sha = b"a" * hash_length
                raw = b"COMMIT:" + commit_sha + b"\nD\tdeleted-file.txt\0"
                with patch.object(coverage, "_git_output", return_value=raw):
                    deleted = coverage._deleted_paths_by_commit(repository)
                self.assertEqual(deleted, {(commit_sha, b"deleted-file.txt")})


    def test_commit_like_text_inside_a_deleted_path_is_not_a_header(self):
        repository = pathlib.Path("/synthetic/repository")
        commit_sha = b"c" * 64
        path = b"prefix-COMMIT:" + (b"b" * 64) + b".txt"
        raw = b"COMMIT:" + commit_sha + b"\nD\t" + path + b"\0"
        with patch.object(coverage, "_git_output", return_value=raw):
            deleted = coverage._deleted_paths_by_commit(repository)
        self.assertEqual(deleted, {(commit_sha, path)})


    def test_marker_shaped_paths_are_not_rejected_as_commit_headers(self):
        repository = pathlib.Path("/synthetic/repository")
        commit_sha = b"c" * 64
        path = b"COMMIT:" + (b"b" * 64)
        deletion_raw = b"COMMIT:" + commit_sha + b"\nD\t" + path + b"\0"
        with patch.object(coverage, "_git_output", return_value=deletion_raw):
            deleted = coverage._deleted_paths_by_commit(repository)
        self.assertEqual(deleted, {(commit_sha, path)})

        numstat_raw = b"COMMIT:" + commit_sha + b"\0" + b"1\t0\tadded.txt\0" + b"-\t-\t\0" + path + b"\0"
        with patch.object(coverage, "_git_output", side_effect=[numstat_raw, b""]):
            count = coverage.expected_gitleaks_non_merge_commits(repository)
        self.assertEqual(count, 1)


class GitleaksCoverageInputTests(unittest.TestCase):
    def test_verify_coverage_accepts_log_text_without_a_filesystem_path(self):
        repository = pathlib.Path("/synthetic/repository")
        with patch.object(coverage, "expected_gitleaks_non_merge_commits", return_value=3):
            self.assertEqual(
                coverage.verify_coverage(repository, "INFO: 3 commits scanned.\n"),
                (3, 3),
            )

    def test_verify_coverage_rejects_zero_or_ambiguous_scan_counts(self):
        repository = pathlib.Path("/synthetic/repository")
        with patch.object(coverage, "expected_gitleaks_non_merge_commits", return_value=1):
            for log_text in (
                "INFO: 0 commits scanned.\n",
                "INFO: 1 commits scanned.\nINFO: 2 commits scanned.\n",
                "Gitleaks completed without a count.\n",
            ):
                with self.subTest(log_text=log_text):
                    with self.assertRaises(coverage.CoverageError):
                        coverage.verify_coverage(repository, log_text)

    def test_verify_coverage_rejects_path_objects_instead_of_reading_arbitrary_files(self):
        repository = pathlib.Path("/synthetic/repository")
        with self.assertRaises(coverage.CoverageError):
            coverage.verify_coverage(repository, pathlib.Path("/outside/scan.log"))


    def test_verify_coverage_rejects_oversized_scan_logs_before_parsing(self):
        repository = pathlib.Path("/synthetic/repository")
        with self.assertRaises(coverage.CoverageError):
            coverage.verify_coverage(
                repository,
                "9" * (coverage._MAX_SCAN_LOG_CHARACTERS + 1),
            )

    def test_verify_coverage_rejects_pathological_decimal_count(self):
        repository = pathlib.Path("/synthetic/repository")
        with self.assertRaises(coverage.CoverageError):
            coverage.verify_coverage(repository, "9" * 11 + " commits scanned.\n")


if __name__ == "__main__":
    unittest.main()
