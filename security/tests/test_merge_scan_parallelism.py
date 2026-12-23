import pathlib
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

from scan_merge_resolution_secrets import ScanError, scan_repository


class MergeScanParallelismTests(unittest.TestCase):
    def make_observation(self, merges):
        return {
            "inventory": {
                "snapshot_status": "complete",
                "merges": merges,
                "reachable_commit_count": 20,
                "merge_count": len(merges),
            },
            "raw_refs_before": "refs-snapshot",
            "raw_refs_after": "refs-snapshot",
            "reachable_commits": ["a" * 40],
        }

    def test_merge_scans_run_with_configured_bounded_parallelism(self):
        merges = [
            {"sha": f"{index:040x}", "status": "eligible_unscanned"}
            for index in range(1, 7)
        ]
        observations = [self.make_observation(merges), self.make_observation(merges)]
        lock = threading.Lock()
        active = 0
        maximum_active = 0

        def fake_scan(**kwargs):
            nonlocal active, maximum_active
            with lock:
                active += 1
                maximum_active = max(maximum_active, active)
            time.sleep(0.04)
            with lock:
                active -= 1
            return {
                "merge_sha": kwargs["merge_sha"],
                "status": "covered",
                "adjusted_allowlist_count": 0,
                "finding_count": 0,
                "diff_mode": kwargs["diff_mode"],
                "commit_binding": "single-merge-revision-range",
            }

        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            config = root / ".gitleaks.toml"
            config.write_text('title = "parallelism test"\n[extend]\nuseDefault = false\n', encoding="utf-8")
            with (
                patch("scan_merge_resolution_secrets.observe_repository", side_effect=observations),
                patch("scan_merge_resolution_secrets.scan_one_merge", side_effect=fake_scan),
            ):
                result = scan_repository(root, "unused-gitleaks", config, max_workers=3, timeout_seconds=5)

        self.assertEqual(maximum_active, 3)
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["covered_count"], 6)
        self.assertEqual([item["merge_sha"] for item in result["scans"]], [item["sha"] for item in merges])

    def test_worker_limit_rejects_unbounded_values(self):
        merges = [{"sha": "a" * 40, "status": "eligible_unscanned"}]
        observation = self.make_observation(merges)
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            config = root / ".gitleaks.toml"
            config.write_text('title = "limit test"\n[extend]\nuseDefault = false\n', encoding="utf-8")
            with patch("scan_merge_resolution_secrets.observe_repository", return_value=observation):
                with self.assertRaisesRegex(ScanError, "worker count"):
                    scan_repository(root, "unused-gitleaks", config, max_workers=9)

    def test_ref_snapshot_change_still_fails_after_parallel_scans(self):
        merges = [{"sha": "a" * 40, "status": "eligible_unscanned"}]
        initial = self.make_observation(merges)
        changed = self.make_observation(merges)
        changed["raw_refs_after"] = "changed-refs"

        def fake_scan(**kwargs):
            return {
                "merge_sha": kwargs["merge_sha"],
                "status": "covered",
                "adjusted_allowlist_count": 0,
                "finding_count": 0,
                "diff_mode": kwargs["diff_mode"],
                "commit_binding": "single-merge-revision-range",
            }

        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            config = root / ".gitleaks.toml"
            config.write_text('title = "snapshot test"\n[extend]\nuseDefault = false\n', encoding="utf-8")
            with (
                patch("scan_merge_resolution_secrets.observe_repository", side_effect=[initial, changed]),
                patch("scan_merge_resolution_secrets.scan_one_merge", side_effect=fake_scan),
            ):
                with self.assertRaisesRegex(ScanError, "ref snapshot changed"):
                    scan_repository(root, "unused-gitleaks", config, max_workers=2)


if __name__ == "__main__":
    unittest.main()
