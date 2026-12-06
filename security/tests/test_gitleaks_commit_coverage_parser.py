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


if __name__ == "__main__":
    unittest.main()
