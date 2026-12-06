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


if __name__ == "__main__":
    unittest.main()
