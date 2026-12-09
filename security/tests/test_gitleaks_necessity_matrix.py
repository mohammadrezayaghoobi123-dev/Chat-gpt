import copy
import pathlib
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import gitleaks_necessity_matrix as subject

from gitleaks_necessity_matrix import (
    EXPECTED_LEGACY_ALLOWLISTS,
    reachable_commit_ids,
    build_legacy_allowlist_matrix,
    build_line_exception_discovery,
    finding_matches_allowlist,
    verify_legacy_allowlist_report,
    verify_allowlist_scope_reachable,
    run_full_matrix,
)
from validate_gitleaks_allowlists import EXPECTED_LINE_EXCEPTIONS, RETIRED_LEGACY_ALLOWLISTS


class GitleaksNecessityMatrixTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo_root = pathlib.Path(self.temp.name)
        subprocess.run(["git", "init", "-q"], cwd=self.repo_root, check=True)
        subprocess.run(["git", "config", "user.name", "Necessity Test"], cwd=self.repo_root, check=True)
        subprocess.run(["git", "config", "user.email", "necessity-test@example.invalid"], cwd=self.repo_root, check=True)
        source = self.repo_root / "tests" / "example.js"
        source.parent.mkdir(parents=True)
        source.write_text(
            """// immutable source fixture
const token = "synthetic-token-123";
""",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "tests/example.js"], cwd=self.repo_root, check=True)
        subprocess.run(["git", "commit", "-qm", "add synthetic source fixture"], cwd=self.repo_root, check=True)
        self.initial_branch = subprocess.run(
            ["git", "branch", "--show-current"], cwd=self.repo_root,
            text=True, capture_output=True, check=True,
        ).stdout.strip()
        self.commit = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=self.repo_root,
            text=True, capture_output=True, check=True,
        ).stdout.strip()

    def tearDown(self):
        self.temp.cleanup()

    def test_shallow_repository_fails_closed_before_reachability_census(self):
        second = self.repo_root / "second.txt"
        second.write_text("second commit\\n", encoding="utf-8")
        subprocess.run(["git", "add", "second.txt"], cwd=self.repo_root, check=True)
        subprocess.run(["git", "commit", "-qm", "add second commit"], cwd=self.repo_root, check=True)

        shallow_root = self.repo_root.parent / "shallow-clone"
        subprocess.run(
            ["git", "clone", "--quiet", "--depth=1", f"file://{self.repo_root}", str(shallow_root)],
            check=True,
            capture_output=True,
        )
        shallow = subprocess.run(
            ["git", "rev-parse", "--is-shallow-repository"],
            cwd=shallow_root,
            text=True,
            capture_output=True,
            check=True,
        )
        self.assertEqual(shallow.stdout.strip(), "true")

        with self.assertRaisesRegex(RuntimeError, "complete, non-shallow"):
            reachable_commit_ids(shallow_root)

    def test_reachability_census_observes_refs_and_excludes_deleted_orphan_refs(self):
        reachable = reachable_commit_ids(self.repo_root)
        self.assertIn(self.commit, reachable)

        subprocess.run(["git", "checkout", "--orphan", "temporary-orphan"], cwd=self.repo_root, check=True, capture_output=True)
        orphan_file = self.repo_root / "orphan.txt"
        orphan_file.write_text("unreachable after branch deletion\\n", encoding="utf-8")
        subprocess.run(["git", "add", "orphan.txt"], cwd=self.repo_root, check=True)
        subprocess.run(["git", "commit", "-qm", "temporary orphan commit"], cwd=self.repo_root, check=True)
        orphan_commit = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=self.repo_root,
            text=True, capture_output=True, check=True,
        ).stdout.strip()
        self.assertIn(orphan_commit, reachable_commit_ids(self.repo_root))

        subprocess.run(["git", "checkout", "-q", self.initial_branch], cwd=self.repo_root, check=True, capture_output=True)
        subprocess.run(["git", "branch", "-D", "temporary-orphan"], cwd=self.repo_root, check=True, capture_output=True)
        after_delete = reachable_commit_ids(self.repo_root)
        self.assertIn(self.commit, after_delete)
        self.assertNotIn(orphan_commit, after_delete)

    def test_matrix_has_fourteen_variants_removing_exactly_one_retained_legacy_entry(self):
        cases = build_legacy_allowlist_matrix(self.config, ROOT)
        self.assertEqual(len(cases), EXPECTED_LEGACY_ALLOWLISTS)
        self.assertEqual(len({description for description, _ in cases}), EXPECTED_LEGACY_ALLOWLISTS)
        original = {entry["description"] for entry in self.config["allowlists"]}
        for description, variant in cases:
            with self.subTest(description=description):
                reduced = {entry["description"] for entry in variant["allowlists"]}
                self.assertEqual(len(variant["allowlists"]), 42)
                self.assertEqual(original - reduced, {description})
                self.assertEqual(reduced - original, set())
    def test_legacy_scope_requires_every_pinned_commit_to_be_reachable(self):
        entry = {"commits": ["a" * 40, "b" * 40]}
        with self.assertRaisesRegex(RuntimeError, "unreachable scoped commits"):
            verify_allowlist_scope_reachable(entry, {"a" * 40})
        verify_allowlist_scope_reachable(entry, {"a" * 40, "b" * 40})

    def test_full_matrix_records_no_finding_removals_as_review_required_candidates(self):
        manifest = [
            {
                "Commit": commit,
                "File": path,
                "RuleID": "generic-api-key",
                "StartLine": line,
                "StartColumn": index,
                "EndLine": line,
                "EndColumn": index + 12,
            }
            for index, (commit, path, line) in enumerate(
                EXPECTED_LINE_EXCEPTIONS.values(), start=1
            )
        ]
        reachable = {
            commit
            for entry in self.config["allowlists"]
            for commit in entry.get("commits", [])
        }
        with tempfile.TemporaryDirectory() as directory:
            with mock.patch.object(
                subject,
                "run_gitleaks_scan",
                side_effect=[manifest] + [[] for _ in range(EXPECTED_LEGACY_ALLOWLISTS)],
            ), mock.patch.object(subject, "reachable_commit_ids", return_value=reachable):
                summary = run_full_matrix(
                    config=self.config,
                    manifest=manifest,
                    repo_root=ROOT,
                    work_dir=pathlib.Path(directory),
                )
        self.assertEqual(summary["line_exception_findings"], len(EXPECTED_LINE_EXCEPTIONS))
        self.assertEqual(summary["legacy_entries_examined"], 14)
        self.assertEqual(summary["legacy_allowlists_proven"], 0)
        self.assertEqual(summary["total_necessity_scans"], 15)
        self.assertEqual(len(summary["redundant_candidates"]), 14)
        self.assertTrue(all(
            candidate["reason"] == "NO_FINDINGS_AFTER_REMOVAL"
            and candidate["reachable_scoped_commit_count"] > 0
            for candidate in summary["redundant_candidates"]
        ))

    def test_retired_legacy_allowlist_cannot_be_reintroduced(self):
        changed = copy.deepcopy(self.config)
        retired_entry = next(iter(RETIRED_LEGACY_ALLOWLISTS.values()))
        changed["allowlists"].append(copy.deepcopy(retired_entry))
        with self.assertRaises(ValueError):
            build_legacy_allowlist_matrix(changed, ROOT)

    def test_matrix_rejects_modified_legacy_allowlist(self):
        changed = copy.deepcopy(self.config)
        target = next(
            entry for entry in changed["allowlists"]
            if entry["description"] not in {
                "Synthetic ephemeral HMAC test-key fixture from one historical identity test commit; restricted to that exact commit, file, and generic-api-key rule.",
                "Synthetic ephemeral HMAC test-key fixture from one historical outbox publisher test commit; restricted to that exact commit, file, and generic-api-key rule.",
            } and "Historical Owner command idempotency fixture line" not in entry["description"]
              and "Historical" not in entry["description"]
              and "Synthetic Router" not in entry["description"]
              and "Public ICU" not in entry["description"]
              and "Computed scheduler" not in entry["description"]
              and "Public Staging" not in entry["description"]
              and "Synthetic Scheduler" not in entry["description"]
              and "Historical allowlist-manifest" not in entry["description"]
              and "Public Backend" not in entry["description"]
              and "Historical signer assertion" not in entry["description"]
        )
        target["regexes"] = [".*"]
        with self.assertRaises(ValueError):
            build_legacy_allowlist_matrix(changed, ROOT)

    def test_line_exception_discovery_preserves_full_coordinates_and_exact_source_set(self):
        report = []
        for index, (commit, path, line) in enumerate(EXPECTED_LINE_EXCEPTIONS.values(), start=1):
            report.append({
                "Commit": commit,
                "File": path,
                "RuleID": "generic-api-key",
                "StartLine": line,
                "StartColumn": index,
                "EndLine": line,
                "EndColumn": index + 12,
                "Secret": "not-emitted",
            })
        manifest = build_line_exception_discovery(report)
        self.assertEqual(len(manifest), len(EXPECTED_LINE_EXCEPTIONS))
        self.assertTrue(all(set(item) == {
            "Commit", "File", "RuleID", "StartLine",
            "StartColumn", "EndLine", "EndColumn",
        } for item in manifest))
        self.assertNotIn("Secret", manifest[0])

    def test_line_exception_discovery_rejects_incomplete_duplicate_or_unrelated_sources(self):
        report = [{
            "Commit": commit,
            "File": path,
            "RuleID": "generic-api-key",
            "StartLine": line,
            "StartColumn": 1,
            "EndLine": line,
            "EndColumn": 10,
        } for commit, path, line in EXPECTED_LINE_EXCEPTIONS.values()]
        self.assertEqual(len(build_line_exception_discovery(report)), len(report))
        self.assertRaises(ValueError, build_line_exception_discovery, report[:-1])
        duplicate = report + [dict(report[0])]
        self.assertRaises(ValueError, build_line_exception_discovery, duplicate)
        unrelated = [dict(item) for item in report]
        unrelated[0]["StartLine"] += 1
        self.assertRaises(ValueError, build_line_exception_discovery, unrelated)

    def _entry_and_finding(self):
        entry = {
            "condition": "AND",
            "targetRules": ["generic-api-key"],
            "commits": [self.commit],
            "paths": [r"^tests/example\.js$"],
            "regexTarget": "line",
            "regexes": [r'^const token = "synthetic-token-123";$'],
        }
        # Real Gitleaks JSON omits Finding.Line; the source is recovered by commit/path/line.
        finding = {
            "Commit": self.commit,
            "File": "tests/example.js",
            "RuleID": "generic-api-key",
            "StartLine": 2,
            "StartColumn": 14,
            "EndLine": 2,
            "EndColumn": 34,
        }
        return entry, finding

    def test_line_target_reconstructs_non_serialized_source_line_from_exact_commit(self):
        entry, finding = self._entry_and_finding()
        self.assertNotIn("Line", finding)
        self.assertTrue(finding_matches_allowlist(finding, entry, self.repo_root))

        # A caller-supplied Line property cannot override the immutable Git blob.
        changed_report = dict(finding, Line='const token = "attacker-controlled";')
        self.assertTrue(finding_matches_allowlist(changed_report, entry, self.repo_root))

        wrong_line = dict(finding, StartLine=1, EndLine=1)
        self.assertFalse(finding_matches_allowlist(wrong_line, entry, self.repo_root))

    def test_line_target_fails_closed_for_invalid_path_and_multiline_coordinates(self):
        entry, finding = self._entry_and_finding()
        traversal = dict(finding, File="../outside.js")
        self.assertFalse(finding_matches_allowlist(traversal, entry, self.repo_root))
        multiline = dict(finding, EndLine=3)
        self.assertFalse(finding_matches_allowlist(multiline, entry, self.repo_root))

    def test_single_allowlist_finding_must_match_every_active_predicate(self):
        entry, finding = self._entry_and_finding()
        self.assertTrue(finding_matches_allowlist(finding, entry, self.repo_root))
        with_stopwords = dict(entry, stopwords=["synthetic-token-123"])
        self.assertFalse(finding_matches_allowlist(finding, with_stopwords, self.repo_root))
        for field, value in (
            ("Commit", "b" * 40),
            ("File", "tests/other.js"),
            ("RuleID", "aws-access-token"),
        ):
            changed = dict(finding)
            changed[field] = value
            self.assertFalse(finding_matches_allowlist(changed, entry, self.repo_root), field)

    def test_legacy_report_must_be_nonempty_unique_and_in_scope(self):
        entry, finding = self._entry_and_finding()
        self.assertEqual(verify_legacy_allowlist_report([finding], entry, self.repo_root), [])
        self.assertTrue(verify_legacy_allowlist_report([], entry, self.repo_root))
        self.assertTrue(verify_legacy_allowlist_report([finding, finding], entry, self.repo_root))
        outside = dict(finding, Commit="b" * 40)
        self.assertTrue(verify_legacy_allowlist_report([outside], entry, self.repo_root))


    def test_cli_rejects_untrusted_gitleaks_binary_override(self):
        argv = [
            "gitleaks_necessity_matrix.py",
            "--discover-line-exceptions",
            "--gitleaks-bin", "/tmp/attacker-controlled-gitleaks",
        ]
        with mock.patch.object(sys, "argv", argv):
            with mock.patch.object(subject, "run_discovery", return_value=[]):
                with self.assertRaises(SystemExit):
                    subject.main()

    def test_cli_rejects_manifest_path_override(self):
        argv = [
            "gitleaks_necessity_matrix.py",
            "--manifest", "/tmp/attacker-controlled-manifest.json",
        ]
        with mock.patch.object(sys, "argv", argv):
            with self.assertRaises(SystemExit):
                subject.main()




    def test_gitleaks_binary_is_pinned_to_private_repository_tools_directory(self):
        self.assertEqual(
            subject.GITLEAKS_BINARY,
            subject.REPOSITORY_ROOT / ".tools" / "gitleaks",
        )

    def test_private_gitleaks_executable_rejects_publicly_writable_directory(self):
        with tempfile.TemporaryDirectory() as root:
            tool_dir = pathlib.Path(root) / ".tools"
            tool_dir.mkdir()
            executable = tool_dir / "gitleaks"
            executable.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")
            executable.chmod(0o700)
            tool_dir.chmod(0o777)

            validator = getattr(subject, "validate_private_executable", None)
            self.assertTrue(callable(validator), "private executable validation is required")
            with self.assertRaisesRegex(RuntimeError, "writable"):
                validator(executable)

    def test_private_gitleaks_executable_accepts_owned_non_writable_path(self):
        with tempfile.TemporaryDirectory() as root:
            tool_dir = pathlib.Path(root) / ".tools"
            tool_dir.mkdir(mode=0o700)
            executable = tool_dir / "gitleaks"
            executable.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")
            executable.chmod(0o700)
            tool_dir.chmod(0o700)

            validator = getattr(subject, "validate_private_executable", None)
            self.assertTrue(callable(validator), "private executable validation is required")
            self.assertEqual(validator(executable), executable.resolve())



    def test_cli_rejects_repository_and_config_path_overrides(self):
        for option, value in (("--repo-root", "/tmp"), ("--config", "/tmp/attacker-config.toml")):
            with self.subTest(option=option):
                with mock.patch.object(sys, "argv", ["gitleaks_necessity_matrix.py", option, value]):
                    with self.assertRaises(SystemExit):
                        subject.main()


    def test_committed_manifest_matches_exact_pinned_full_coordinate_records(self):
        import json
        from validate_gitleaks_allowlists import verify_necessity_report

        manifest_path = ROOT / "security" / "gitleaks-necessity-manifest.json"
        if not manifest_path.exists():
            self.skipTest("independent manifest is populated only after exact-head discovery")
        with manifest_path.open("r", encoding="utf-8") as handle:
            manifest = json.load(handle)

        self.assertEqual(len(manifest), len(EXPECTED_LINE_EXCEPTIONS))
        self.assertEqual(verify_necessity_report(manifest, manifest), [])
        required_fields = {
            "Commit", "File", "RuleID", "StartLine",
            "StartColumn", "EndLine", "EndColumn",
        }
        self.assertTrue(all(set(record) == required_fields for record in manifest))
        identities = [tuple(record[field] for field in sorted(required_fields)) for record in manifest]
        self.assertEqual(len(identities), len(set(identities)))


if __name__ == "__main__":
    unittest.main()
