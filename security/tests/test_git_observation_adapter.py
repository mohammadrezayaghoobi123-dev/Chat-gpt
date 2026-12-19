import io
import os
import pathlib
import subprocess
import shutil
import tempfile
import unittest
import zlib
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
import sys
sys.path.insert(0, str(ROOT / "security"))

from git_observation_adapter import observe_repository


class GitObservationAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = pathlib.Path(self.temp.name) / "repo"
        self.repo.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Adapter Test")
        self.git("config", "user.email", "adapter@example.invalid")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args, env=None, input_text=None):
        merged_env = os.environ.copy()
        merged_env.update({"GIT_AUTHOR_DATE": "2020-01-01T00:00:00Z",
                           "GIT_COMMITTER_DATE": "2020-01-01T00:00:00Z"})
        if env:
            merged_env.update(env)
        return subprocess.run(
            ["git", "-C", str(self.repo), *args],
            check=True, text=True, capture_output=True, env=merged_env,
            input=input_text,
        ).stdout.strip()

    def commit(self, filename, content):
        (self.repo / filename).write_text(content, encoding="utf-8")
        self.git("add", filename)
        return self.git("commit", "-m", filename) and self.git("rev-parse", "HEAD")

    def test_real_repository_inventory_includes_annotated_tag_and_merge_parents(self):
        root = self.commit("root.txt", "root")
        self.git("branch", "side")
        self.commit("main.txt", "main")
        self.git("checkout", "side")
        self.commit("side.txt", "side")
        self.git("checkout", "main")
        self.git("merge", "--no-ff", "side", "-m", "merge side")
        self.git("tag", "-a", "release", root, "-m", "release")
        
        observed = observe_repository(self.repo)

        self.assertEqual(observed["object_format"], "sha1")
        self.assertEqual(observed["inventory"]["snapshot_status"], "complete")
        self.assertIn("refs/heads/main", observed["refs_before"])
        self.assertIn("refs/tags/release", observed["refs_before"])
        self.assertEqual(observed["inventory"]["merge_count"], 1)
        self.assertEqual(observed["inventory"]["covered_count"], 0)
        self.assertEqual(observed["inventory"]["merges"][0]["status"], "eligible_unscanned")


    def test_ambient_git_environment_cannot_redirect_observation(self):
        own_head = self.commit("owned.txt", "owned repository")
        foreign = pathlib.Path(self.temp.name) / "foreign"
        foreign.mkdir()
        subprocess.run(["git", "-C", str(foreign), "init", "-b", "main"], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(foreign), "config", "user.name", "Foreign"], check=True)
        subprocess.run(["git", "-C", str(foreign), "config", "user.email", "foreign@example.invalid"], check=True)
        (foreign / "foreign.txt").write_text("foreign repository", encoding="utf-8")
        subprocess.run(["git", "-C", str(foreign), "add", "foreign.txt"], check=True)
        subprocess.run(["git", "-C", str(foreign), "commit", "-m", "foreign"], check=True)
        foreign_head = subprocess.run(
            ["git", "-C", str(foreign), "rev-parse", "HEAD"],
            check=True, capture_output=True, text=True,
        ).stdout.strip()

        with mock.patch.dict(os.environ, {
            "GIT_DIR": str(foreign / ".git"),
            "GIT_WORK_TREE": str(foreign),
            "GIT_OBJECT_DIRECTORY": str(foreign / ".git" / "objects"),
        }):
            observed = observe_repository(self.repo)

        reachable = set(observed["reachable_commits"])
        self.assertIn(own_head, reachable)
        self.assertNotIn(foreign_head, reachable)
        self.assertEqual(observed["inventory"]["snapshot_status"], "complete")

    def test_ref_drift_during_enumeration_is_detected_from_captured_object_ids(self):
        before_oid = self.commit("before.txt", "before")
        after_oid = self.commit("after.txt", "after")
        before_refs = {"refs/heads/main": before_oid}
        after_refs = {"refs/heads/main": after_oid}

        with mock.patch(
            "git_observation_adapter._snapshot_refs",
            side_effect=[before_refs, after_refs],
        ):
            observed = observe_repository(self.repo)

        self.assertIn("ref_snapshot_changed", observed["diagnostics"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertIn("ref_tip_missing", observed["inventory"]["reasons"])
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_missing_reachable_blob_fails_closed_via_git_fsck(self):
        self.commit("payload.txt", "reachable payload")
        blob_oid = self.git("rev-parse", "HEAD:payload.txt")
        object_path = self.repo / ".git" / "objects" / blob_oid[:2] / blob_oid[2:]
        self.assertTrue(object_path.is_file(), "fixture must use a loose blob object")
        object_path.unlink()

        observed = observe_repository(self.repo)

        self.assertIn("object_database_integrity_failed", observed["diagnostics"])
        self.assertFalse(observed["object_inventory_complete"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_shallow_repository_is_incomplete_not_a_false_root_commit(self):
        head = self.commit("root.txt", "root")
        shallow_file = self.repo / ".git" / "shallow"
        shallow_file.write_text(head + "\n", encoding="ascii")

        observed = observe_repository(self.repo)

        self.assertTrue(observed["shallow"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertIn("shallow_repository", observed["diagnostics"])
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_replace_refs_are_detected_and_never_applied_to_parent_observation(self):
        original = self.commit("original.txt", "original")
        replacement_tree = self.git("mktree", input_text="")
        replacement = self.git("commit-tree", replacement_tree, "-m", "replacement")
        self.git("replace", original, replacement)

        observed = observe_repository(self.repo)

        self.assertTrue(observed["replace_refs_present"])
        self.assertIn("replace_refs_present", observed["diagnostics"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_sha256_repository_uses_native_object_format(self):
        shutil.rmtree(self.repo / ".git")
        self.git("init", "--object-format=sha256", "-b", "main")
        self.git("config", "user.name", "Adapter Test")
        self.git("config", "user.email", "adapter@example.invalid")
        self.commit("sha256.txt", "sha256")

        observed = observe_repository(self.repo)

        self.assertEqual(observed["object_format"], "sha256")
        self.assertEqual(observed["inventory"]["object_id_length"], 64)
        self.assertEqual(observed["inventory"]["snapshot_status"], "complete")

    def test_octopus_merge_is_preserved_as_unsupported_not_two_parent_coverage(self):
        root = self.commit("root.txt", "root")
        tree = self.git("rev-parse", "HEAD^{tree}")
        left = self.git("commit-tree", tree, "-p", root, "-m", "left")
        right = self.git("commit-tree", tree, "-p", root, "-m", "right")
        third = self.git("commit-tree", tree, "-p", root, "-m", "third")
        octopus = self.git(
            "commit-tree", tree, "-p", left, "-p", right, "-p", third,
            "-m", "octopus",
        )
        self.git("update-ref", "refs/heads/main", octopus)

        observed = observe_repository(self.repo)

        self.assertEqual(observed["inventory"]["snapshot_status"], "complete")
        self.assertEqual(observed["inventory"]["merge_count"], 1)
        self.assertEqual(observed["inventory"]["unsupported_merge_count"], 1)
        self.assertEqual(observed["inventory"]["merges"][0]["parent_count"], 3)
        self.assertEqual(observed["inventory"]["merges"][0]["status"], "unsupported_parent_count")
        self.assertEqual(observed["inventory"]["covered_count"], 0)


    def test_hash_mismatched_reachable_blob_fails_closed_via_git_fsck(self):
        self.commit("payload.txt", "reachable payload")
        blob_oid = self.git("rev-parse", "HEAD:payload.txt")
        object_path = self.repo / ".git" / "objects" / blob_oid[:2] / blob_oid[2:]
        self.assertTrue(object_path.is_file(), "fixture must use a loose blob object")
        wrong_payload = b"tampered payload"
        wrong_object = b"blob " + str(len(wrong_payload)).encode("ascii") + b"\0" + wrong_payload
        object_path.chmod(0o644)
        object_path.write_bytes(zlib.compress(wrong_object))

        observed = observe_repository(self.repo)

        self.assertIn("object_database_integrity_failed", observed["diagnostics"])
        self.assertFalse(observed["object_inventory_complete"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_fsck_timeout_fails_closed(self):
        self.commit("payload.txt", "reachable payload")
        real_popen = subprocess.Popen

        class TimeoutProcess:
            stdout = io.BytesIO()
            stdin = None
            killed = False

            def wait(self, timeout=None):
                if not self.killed:
                    raise subprocess.TimeoutExpired(["git", "fsck"], timeout)
                return -9

            def kill(self):
                self.killed = True

        fake = TimeoutProcess()

        def timeout_fsck(command, *positional, **kwargs):
            if "fsck" in command:
                return fake
            return real_popen(command, *positional, **kwargs)

        with mock.patch("git_observation_adapter.subprocess.Popen", side_effect=timeout_fsck):
            observed = observe_repository(self.repo)

        self.assertTrue(fake.killed)
        self.assertIn("object_database_integrity_timed_out", observed["diagnostics"])
        self.assertFalse(observed["object_inventory_complete"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertEqual(observed["inventory"]["covered_count"], 0)

    def test_fsck_output_limit_terminates_the_process_and_fails_closed(self):
        self.commit("payload.txt", "reachable payload")
        real_popen = subprocess.Popen

        class FloodProcess:
            stdout = io.BytesIO(b"x" * 4096)
            stdin = None
            killed = False

            def wait(self, timeout=None):
                return -9 if self.killed else 0

            def kill(self):
                self.killed = True

        fake = FloodProcess()

        def flooding_fsck(command, *positional, **kwargs):
            if "fsck" in command:
                return fake
            return real_popen(command, *positional, **kwargs)

        with mock.patch("git_observation_adapter.subprocess.Popen", side_effect=flooding_fsck):
            observed = observe_repository(self.repo, max_output_bytes=128)

        self.assertTrue(fake.killed)
        self.assertIn("object_database_integrity_output_limit_exceeded", observed["diagnostics"])
        self.assertFalse(observed["object_inventory_complete"])
        self.assertEqual(observed["inventory"]["snapshot_status"], "incomplete")
        self.assertEqual(observed["inventory"]["covered_count"], 0)


if __name__ == "__main__":
    unittest.main()
