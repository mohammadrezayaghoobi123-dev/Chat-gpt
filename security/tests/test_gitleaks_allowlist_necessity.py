import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import audit_gitleaks_allowlist_necessity as audit


class GitleaksAllowlistNecessityTests(unittest.TestCase):
    def setUp(self):
        self.entry = {
            "targetRules": ["generic-api-key"],
            "condition": "AND",
            "commits": ["a" * 40],
            "paths": [r"^security/tests/fixture[.]py$"],
            "regexTarget": "line",
            "regexes": [r"api_key.*synthetic-value"],
        }
        self.finding = {
            "RuleID": "generic-api-key",
            "Commit": "a" * 40,
            "File": "security/tests/fixture.py",
            "Match": "synthetic-value",
            "Secret": "synthetic-value",
            "StartLine": 2,
            "EndLine": 2,
        }

    def test_exact_finding_matches_scope_and_source_line_regex(self):
        self.assertTrue(audit.finding_matches_scope(self.finding, self.entry))
        self.assertEqual(
            audit.matching_regex_indices(
                self.finding, self.entry, source_text="api_key = 'synthetic-value'"
            ),
            [0],
        )

    def test_line_target_uses_full_source_line_not_finding_match(self):
        self.assertEqual(
            audit.matching_regex_indices(
                self.finding, self.entry, source_text="api_key = 'synthetic-value'"
            ),
            [0],
        )
        self.assertEqual(
            audit.matching_regex_indices(
                self.finding, self.entry, source_text="other_field = 'synthetic-value'"
            ),
            [],
        )

    def test_wrong_commit_does_not_match(self):
        finding = dict(self.finding, Commit="b" * 40)
        self.assertFalse(audit.finding_matches_scope(finding, self.entry))

    def test_wrong_path_does_not_match(self):
        finding = dict(self.finding, File="security/other.py")
        self.assertFalse(audit.finding_matches_scope(finding, self.entry))

    def test_wrong_rule_does_not_match(self):
        finding = dict(self.finding, RuleID="another-rule")
        self.assertFalse(audit.finding_matches_scope(finding, self.entry))

    def test_wrong_literal_does_not_match_source_line(self):
        self.assertEqual(
            audit.matching_regex_indices(
                self.finding, self.entry, source_text="api_key = 'different-value'"
            ),
            [],
        )

    def test_secret_target_uses_secret_field(self):
        entry = dict(self.entry, regexTarget="secret", regexes=[r"^synthetic-value$"])
        self.assertEqual(audit.matching_regex_indices(self.finding, entry), [0])

    def test_commit_only_entry_uses_commit_path_and_rule(self):
        entry = {
            key: value
            for key, value in self.entry.items()
            if key not in {"regexTarget", "regexes"}
        }
        self.assertTrue(audit.finding_matches_scope(self.finding, entry))

    def test_source_text_reads_exact_commit_file_and_line_range(self):
        result = SimpleNamespace(returncode=0, stdout=b"first\napi_key = 'synthetic-value'\nthird\n")
        with patch.object(audit.subprocess, "run", return_value=result) as run:
            source = audit.finding_source_text(self.finding, {})
        self.assertEqual(source, "api_key = 'synthetic-value'")
        self.assertEqual(run.call_args.args[0], ["git", "show", "a" * 40 + ":security/tests/fixture.py"])

    def test_source_text_rejects_unsafe_path(self):
        finding = dict(self.finding, File="../outside.txt")
        with self.assertRaises(RuntimeError):
            audit.finding_source_text(finding, {})

    def test_split_allowlist_blocks_preserves_prefix_and_order(self):
        source = 'title = "fixture"\n[extend]\nuseDefault = true\n\n[[allowlists]]\ndescription = "one"\n\n[[allowlists]]\ndescription = "two"\n'
        prefix, blocks = audit.split_allowlist_blocks(source)
        self.assertIn('title = "fixture"', prefix)
        self.assertEqual(len(blocks), 2)
        self.assertIn('description = "one"', blocks[0])
        self.assertIn('description = "two"', blocks[1])


if __name__ == "__main__":
    unittest.main()
