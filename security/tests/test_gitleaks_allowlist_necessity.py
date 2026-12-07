import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from audit_gitleaks_allowlist_necessity import finding_matches_entry, split_allowlist_blocks


class GitleaksAllowlistNecessityTests(unittest.TestCase):
    def setUp(self):
        self.entry = {
            "targetRules": ["generic-api-key"],
            "condition": "AND",
            "commits": ["a" * 40],
            "paths": [r"^security/tests/fixture[.]py$"],
            "regexTarget": "line",
            "regexes": [r"api_key\s*=\s*[\"']synthetic-value[\"']"],
        }
        self.finding = {
            "RuleID": "generic-api-key",
            "Commit": "a" * 40,
            "File": "security/tests/fixture.py",
            "Match": "api_key = 'synthetic-value'",
            "Secret": "synthetic-value",
        }

    def test_exact_finding_matches_entry(self):
        self.assertTrue(finding_matches_entry(self.finding, self.entry))

    def test_wrong_commit_does_not_match(self):
        finding = dict(self.finding, Commit="b" * 40)
        self.assertFalse(finding_matches_entry(finding, self.entry))

    def test_wrong_path_does_not_match(self):
        finding = dict(self.finding, File="security/other.py")
        self.assertFalse(finding_matches_entry(finding, self.entry))

    def test_wrong_rule_does_not_match(self):
        finding = dict(self.finding, RuleID="another-rule")
        self.assertFalse(finding_matches_entry(finding, self.entry))

    def test_wrong_literal_does_not_match(self):
        finding = dict(self.finding, Match="api_key = 'different-value'")
        self.assertFalse(finding_matches_entry(finding, self.entry))

    def test_secret_target_uses_secret_field(self):
        entry = dict(self.entry, regexTarget="secret", regexes=[r"^synthetic-value$"])
        self.assertTrue(finding_matches_entry(self.finding, entry))

    def test_commit_only_entry_uses_commit_path_and_rule(self):
        entry = {key: value for key, value in self.entry.items() if key not in {"regexTarget", "regexes"}}
        self.assertTrue(finding_matches_entry(self.finding, entry))

    def test_split_allowlist_blocks_preserves_prefix_and_order(self):
        source = 'title = "fixture"\n[extend]\nuseDefault = true\n\n[[allowlists]]\ndescription = "one"\n\n[[allowlists]]\ndescription = "two"\n'
        prefix, blocks = split_allowlist_blocks(source)
        self.assertIn('title = "fixture"', prefix)
        self.assertEqual(len(blocks), 2)
        self.assertIn('description = "one"', blocks[0])
        self.assertIn('description = "two"', blocks[1])


if __name__ == "__main__":
    unittest.main()
