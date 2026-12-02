import copy
import pathlib
import sys
import tempfile
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import build_remerge_config, write_toml_config


MERGE = "a" * 40
OTHER = "b" * 40


class RemergeAllowlistBindingTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "title": "Synthetic config",
            "extend": {"useDefault": False},
            "rules": [{
                "id": "synthetic-rule",
                "description": "Synthetic rule",
                "regex": "SYNTHETIC_SENTINEL",
            }],
            "allowlists": [
                {
                    "description": "exact merge",
                    "targetRules": ["generic-api-key"],
                    "condition": "AND",
                    "commits": [MERGE],
                    "paths": [r"^conflict\\.txt$"],
                    "regexTarget": "line",
                    "regexes": ["SYNTHETIC_SENTINEL"],
                },
                {
                    "description": "other commit",
                    "targetRules": ["generic-api-key"],
                    "condition": "AND",
                    "commits": [OTHER],
                    "paths": [r"^other\\.txt$"],
                    "regexTarget": "line",
                    "regexes": ["OTHER_SENTINEL"],
                },
                {
                    "description": "global baseline",
                    "paths": [r"^baseline\\.txt$"],
                    "regexes": ["BASELINE_SENTINEL"],
                },
            ],
        }

    def test_removes_only_the_exact_merge_commit_predicate(self):
        original = copy.deepcopy(self.config)
        transformed, adjusted = build_remerge_config(self.config, MERGE)
        self.assertEqual(adjusted, 1)
        self.assertEqual(transformed["allowlists"][0], {
            "description": "exact merge",
            "targetRules": ["generic-api-key"],
            "condition": "AND",
            "paths": [r"^conflict\\.txt$"],
            "regexTarget": "line",
            "regexes": ["SYNTHETIC_SENTINEL"],
        })
        self.assertEqual(transformed["allowlists"][1], self.config["allowlists"][1])
        self.assertEqual(transformed["allowlists"][2], self.config["allowlists"][2])
        self.assertEqual(self.config, original, "input config must not be mutated")

    def test_nonmatching_merge_sha_leaves_all_allowlists_unchanged(self):
        transformed, adjusted = build_remerge_config(self.config, "c" * 40)
        self.assertEqual(adjusted, 0)
        self.assertEqual(transformed, self.config)

    def test_multiple_matching_entries_are_adjusted_without_weakening_other_predicates(self):
        config = copy.deepcopy(self.config)
        config["allowlists"].append({
            "description": "same SHA, different path",
            "commits": [MERGE, OTHER],
            "paths": [r"^second\\.txt$"],
            "regexes": ["SECOND_SENTINEL"],
        })
        transformed, adjusted = build_remerge_config(config, MERGE)
        self.assertEqual(adjusted, 2)
        self.assertNotIn("commits", transformed["allowlists"][3])
        self.assertEqual(transformed["allowlists"][3]["paths"], [r"^second\\.txt$"])
        self.assertEqual(transformed["allowlists"][3]["regexes"], ["SECOND_SENTINEL"])

    def test_rejects_malformed_or_mixed_case_object_ids(self):
        for value in ("", "A" * 40, "a" * 39, "g" * 40, "a" * 64 + "a"):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    build_remerge_config(self.config, value)

    def test_serialized_remerge_config_round_trips_without_losing_predicates(self):
        transformed, adjusted = build_remerge_config(self.config, MERGE)
        self.assertEqual(adjusted, 1)
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "remerge.toml"
            write_toml_config(transformed, output)
            reparsed = tomllib.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(reparsed, transformed)
        self.assertEqual(reparsed["rules"], transformed["rules"])


if __name__ == "__main__":
    unittest.main()
