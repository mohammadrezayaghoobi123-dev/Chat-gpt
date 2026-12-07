import copy
import pathlib
import sys
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

from gitleaks_necessity_matrix import (
    EXPECTED_LEGACY_ALLOWLISTS,
    build_legacy_allowlist_matrix,
    build_line_exception_discovery,
    finding_matches_allowlist,
    verify_legacy_allowlist_report,
)
from validate_gitleaks_allowlists import EXPECTED_LINE_EXCEPTIONS


class GitleaksNecessityMatrixTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)

    def test_matrix_has_fifteen_variants_removing_exactly_one_immutable_legacy_entry(self):
        cases = build_legacy_allowlist_matrix(self.config, ROOT)
        self.assertEqual(len(cases), EXPECTED_LEGACY_ALLOWLISTS)
        self.assertEqual(len({description for description, _ in cases}), EXPECTED_LEGACY_ALLOWLISTS)
        original = {entry["description"] for entry in self.config["allowlists"]}
        for description, variant in cases:
            with self.subTest(description=description):
                reduced = {entry["description"] for entry in variant["allowlists"]}
                self.assertEqual(len(variant["allowlists"]), 39)
                self.assertEqual(original - reduced, {description})
                self.assertEqual(reduced - original, set())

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

    def test_single_allowlist_finding_must_match_every_active_predicate(self):
        entry = {
            "condition": "AND",
            "targetRules": ["generic-api-key"],
            "commits": ["a" * 40],
            "paths": [r"^tests/example\.js$"],
            "regexTarget": "line",
            "regexes": [r'^const token = "synthetic-token-123";$'],
        }
        finding = {
            "Commit": "a" * 40,
            "File": "tests/example.js",
            "RuleID": "generic-api-key",
            "StartLine": 4,
            "StartColumn": 14,
            "EndLine": 4,
            "EndColumn": 34,
            "Line": 'const token = "synthetic-token-123";',
        }
        self.assertTrue(finding_matches_allowlist(finding, entry))
        with_stopwords = dict(entry, stopwords=["synthetic-token-123"])
        self.assertFalse(finding_matches_allowlist(finding, with_stopwords))
        for field, value in (
            ("Commit", "b" * 40),
            ("File", "tests/other.js"),
            ("RuleID", "aws-access-token"),
            ("Line", "const token = " + '"changed-token";'),
        ):
            changed = dict(finding)
            changed[field] = value
            self.assertFalse(finding_matches_allowlist(changed, entry), field)

    def test_legacy_report_must_be_nonempty_unique_and_in_scope(self):
        entry = {
            "condition": "AND",
            "targetRules": ["generic-api-key"],
            "commits": ["a" * 40],
            "paths": [r"^tests/example\.js$"],
            "regexTarget": "line",
            "regexes": [r'^const token = "synthetic-token-123";$'],
        }
        finding = {
            "Commit": "a" * 40,
            "File": "tests/example.js",
            "RuleID": "generic-api-key",
            "StartLine": 4,
            "StartColumn": 14,
            "EndLine": 4,
            "EndColumn": 34,
            "Line": 'const token = "synthetic-token-123";',
        }
        self.assertEqual(verify_legacy_allowlist_report([finding], entry), [])
        self.assertTrue(verify_legacy_allowlist_report([], entry))
        self.assertTrue(verify_legacy_allowlist_report([finding, finding], entry))
        outside = dict(finding)
        outside["Commit"] = "b" * 40
        self.assertTrue(verify_legacy_allowlist_report([outside], entry))


if __name__ == "__main__":
    unittest.main()
