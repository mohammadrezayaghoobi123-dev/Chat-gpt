import copy
import tomllib
import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from validate_gitleaks_allowlists import EXPECTED_ALLOWLIST_COUNT, validate_document

ROOT = Path(__file__).resolve().parents[2]


class GitleaksAllowlistIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.document = tomllib.loads((ROOT / ".gitleaks.toml").read_text(encoding="utf-8"))

    def test_repository_configuration_is_valid_and_unique(self):
        self.assertEqual(len(self.document["allowlists"]), EXPECTED_ALLOWLIST_COUNT)
        self.assertEqual(validate_document(self.document), [])

    def test_rejects_missing_commit_scope(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["commits"] = []
        self.assertTrue(any(".commits" in x for x in validate_document(data)))

    def test_rejects_missing_path_scope(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["paths"] = []
        self.assertTrue(any(".paths" in x for x in validate_document(data)))

    def test_rejects_non_and_condition(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["condition"] = "OR"
        self.assertTrue(any(".condition" in x for x in validate_document(data)))

    def test_rejects_unanchored_path(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["paths"] = ["cloud-engineering-connector/.*"]
        self.assertTrue(any(".paths" in x for x in validate_document(data)))

    def test_rejects_anchored_but_unbounded_path(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["paths"] = ["^cloud-engineering-connector/.*$"]
        self.assertTrue(any("unbounded wildcard" in x for x in validate_document(data)))

    def test_rejects_duplicate_even_if_description_differs(self):
        data = copy.deepcopy(self.document)
        duplicate = copy.deepcopy(data["allowlists"][-1])
        duplicate["description"] = "Different prose cannot hide a duplicate"
        data["allowlists"].append(duplicate)
        errors = validate_document(data)
        self.assertTrue(any("duplicates an existing effective allowlist" in x for x in errors))

    def test_rejects_invalid_commit_identifier(self):
        data = copy.deepcopy(self.document)
        data["allowlists"][0]["commits"] = ["deadbeef"]
        self.assertTrue(any(".commits" in x for x in validate_document(data)))

    def _commit_only_exception(self):
        data = copy.deepcopy(self.document)
        return next(entry for entry in data["allowlists"] if entry.get("regexTarget") is None), data

    def test_commit_only_exception_requires_one_commit(self):
        entry, data = self._commit_only_exception()
        entry["commits"].append("0000000000000000000000000000000000000000")
        self.assertTrue(any("exactly one commit" in x for x in validate_document(data)))

    def test_commit_only_exception_requires_one_path(self):
        entry, data = self._commit_only_exception()
        entry["paths"].append("^another/test/path$")
        self.assertTrue(any("exactly one path" in x for x in validate_document(data)))

    def test_commit_only_exception_requires_one_rule(self):
        entry, data = self._commit_only_exception()
        entry["targetRules"].append("another-rule")
        self.assertTrue(any("exactly one rule" in x for x in validate_document(data)))

    def test_commit_only_exception_rejects_regex_scope_metadata(self):
        entry, data = self._commit_only_exception()
        entry["regexes"] = ["fixture-only"]
        self.assertTrue(any("must not include regexes" in x for x in validate_document(data)))


if __name__ == "__main__":
    unittest.main()
