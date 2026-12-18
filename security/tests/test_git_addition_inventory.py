import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))
from count_git_addition_commits import build_inventory


class GitAdditionInventoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = pathlib.Path(self.temp.name) / "repo"
        self.repo.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Inventory Test")
        self.git("config", "user.email", "inventory@example.invalid")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args):
        return subprocess.run(
            ["git", "-C", str(self.repo), *args],
            check=True, text=True, capture_output=True,
        ).stdout.strip()

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-m", message)

    def test_inventory_matches_reachable_non_merge_set_and_added_text_commits(self):
        (self.repo / "root.txt").write_text("root line\n", encoding="utf-8")
        self.commit("root addition")
        (self.repo / "second.txt").write_text("second line\n", encoding="utf-8")
        self.commit("second addition")
        (self.repo / "second.txt").unlink()
        self.commit("deletion only")
        self.git("commit", "--allow-empty", "-m", "empty commit")
        with (self.repo / "root.txt").open("a", encoding="utf-8") as handle:
            handle.write("another line\n")
        self.commit("modification with addition")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 5)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 3)
        self.assertEqual(len(inventory["commit_set_sha256"]), 64)
        self.assertEqual(len(inventory["eligible_commit_set_sha256"]), 64)

    def test_deletion_only_change_to_existing_text_file_is_counted(self):
        (self.repo / "source.txt").write_text("first line\nsecond line\n", encoding="utf-8")
        self.commit("initial two-line file")
        (self.repo / "source.txt").write_text("first line\n", encoding="utf-8")
        self.commit("delete one line but retain file")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 2)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 2)

    def test_non_archive_binary_change_is_excluded_like_gitleaks(self):
        (self.repo / "source.txt").write_text("ordinary text\n", encoding="utf-8")
        self.commit("initial text")
        (self.repo / "binary.bin").write_bytes(b"\x00\x01\x02\xff")
        self.commit("non-archive binary change")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 2)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 1)

    def test_binary_archive_path_is_excluded_when_archive_depth_is_zero(self):
        (self.repo / "source.txt").write_text("ordinary text\n", encoding="utf-8")
        self.commit("initial text")
        (self.repo / "payload.zip").write_bytes(b"\x00\x01\x02\xff")
        self.commit("archive path addition")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 2)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 1)

    def test_compressed_tar_archive_path_is_excluded_when_archive_depth_is_zero(self):
        (self.repo / "source.txt").write_text("ordinary text\n", encoding="utf-8")
        self.commit("initial text")
        (self.repo / "payload.TAR.GZ").write_bytes(b"\x00\x01\x02\xff")
        self.commit("compressed archive path addition")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 2)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 1)

    def test_lzip_archive_path_is_excluded_when_archive_depth_is_zero(self):
        (self.repo / "source.txt").write_text("ordinary text\n", encoding="utf-8")
        self.commit("initial text")
        (self.repo / "payload.lz").write_bytes(b"\x00\x01\x02\xff")
        self.commit("lzip path addition")
        (self.repo / "not-really.lz.extra").write_bytes(b"\x00\x01\x02\xff")
        self.commit("non-archive suffix addition")

        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 3)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 1)

    def test_inventory_includes_commits_reachable_only_from_another_ref(self):
        (self.repo / "root.txt").write_text("root\n", encoding="utf-8")
        self.commit("root")
        self.git("checkout", "-b", "side")
        (self.repo / "side.txt").write_text("side\n", encoding="utf-8")
        self.commit("side-only addition")
        self.git("checkout", "main")
        inventory = build_inventory(self.repo)
        self.assertEqual(inventory["reachable_non_merge_commit_count"], 2)
        self.assertEqual(inventory["eligible_text_diff_commit_count"], 2)


if __name__ == "__main__":
    unittest.main()
