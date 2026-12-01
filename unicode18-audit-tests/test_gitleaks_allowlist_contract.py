"""Guard the narrow scope of historical Gitleaks false-positive allowlists."""

import re
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG_PATH = ROOT / ".gitleaks.toml"
EXPECTED_VERIFIED_ALLOWLISTS = 13
ALLOWED_PATHS = {
    "cloud-engineering-connector/worker.js",
    "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js",
    "tools/9router-review/review.test.mjs",
    "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md",
}
DESCRIPTION_PREFIX = "Verified historical false positive: "


def _literal_regex_body_is_safe(pattern_body: str) -> bool:
    """Accept only a literal string with regex metacharacters escaped."""
    index = 0
    escaped_literals = set(r".*+?{}[]()|^$\\")
    while index < len(pattern_body):
        char = pattern_body[index]
        if char == "\\":
            index += 1
            if index >= len(pattern_body) or pattern_body[index] not in escaped_literals:
                return False
        elif char in ".*+?{}[]()|^$":
            return False
        index += 1
    return True


def _path_from_anchored_regex(pattern: str) -> str | None:
    if not pattern.startswith("^") or not pattern.endswith("$"):
        return None
    body = pattern[1:-1]
    if not _literal_regex_body_is_safe(body):
        return None
    return re.sub(r"\\(.)", r"\1", body)


class HistoricalGitleaksAllowlistContractTests(unittest.TestCase):
    def setUp(self):
        self.document = tomllib.loads(CONFIG_PATH.read_text(encoding="utf-8"))

    def test_only_exact_historical_generic_api_key_findings_are_allowed(self):
        entries = [
            entry
            for entry in self.document.get("allowlists", [])
            if str(entry.get("description", "")).startswith(DESCRIPTION_PREFIX)
        ]
        self.assertEqual(len(entries), EXPECTED_VERIFIED_ALLOWLISTS)

        observed = set()
        for entry in entries:
            with self.subTest(description=entry.get("description")):
                self.assertEqual(entry.get("targetRules"), ["generic-api-key"])
                self.assertEqual(entry.get("condition"), "AND")
                self.assertEqual(entry.get("regexTarget"), "line")

                commits = entry.get("commits", [])
                self.assertEqual(len(commits), 1)
                self.assertRegex(commits[0], r"^[0-9a-f]{40}$")

                paths = entry.get("paths", [])
                self.assertEqual(len(paths), 1)
                path = _path_from_anchored_regex(paths[0])
                self.assertIn(path, ALLOWED_PATHS)

                regexes = entry.get("regexes", [])
                self.assertEqual(len(regexes), 1)
                line_pattern = regexes[0]
                self.assertTrue(line_pattern.startswith(r"^\s*"))
                self.assertTrue(line_pattern.endswith(r"\s*$"))
                literal_body = line_pattern[len(r"^\s*"):-len(r"\s*$")]
                self.assertTrue(literal_body)
                self.assertTrue(_literal_regex_body_is_safe(literal_body))

                identity = (commits[0], paths[0], line_pattern)
                self.assertNotIn(identity, observed)
                observed.add(identity)


if __name__ == "__main__":
    unittest.main(verbosity=2)
