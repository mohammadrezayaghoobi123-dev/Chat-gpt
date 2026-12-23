import copy
import pathlib
import sys
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import (
    EXPECTED_LINE_EXCEPTIONS,
    build_single_exception_necessity_config,
    verify_single_exception_necessity_report,
)


class SingleExceptionNecessityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            cls.config = tomllib.load(handle)

    def test_removing_one_exception_preserves_every_other_policy_entry(self):
        description = next(iter(EXPECTED_LINE_EXCEPTIONS))
        reduced = build_single_exception_necessity_config(self.config, description)
        original = self.config["allowlists"]
        remaining = reduced["allowlists"]
        self.assertEqual(len(original), 49)
        self.assertEqual(len(remaining), 48)
        self.assertEqual(
            {entry["description"] for entry in original}
            - {entry["description"] for entry in remaining},
            {description},
        )
        self.assertEqual(
            [entry for entry in original if entry["description"] != description],
            remaining,
        )

    def test_unknown_or_ambiguous_exception_cannot_generate_a_scan(self):
        for description in ("unknown exception", next(iter(EXPECTED_LINE_EXCEPTIONS))):
            malformed = copy.deepcopy(self.config)
            if description != "unknown exception":
                target = next(item for item in malformed["allowlists"] if item["description"] == description)
                malformed["allowlists"].append(copy.deepcopy(target))
            with self.subTest(description=description):
                with self.assertRaises(ValueError):
                    build_single_exception_necessity_config(malformed, description)

    def test_causal_scan_requires_one_exact_finding_for_the_pinned_source(self):
        description, (commit, path, line_number) = next(iter(EXPECTED_LINE_EXCEPTIONS.items()))
        finding = {
            "Commit": commit,
            "File": path,
            "RuleID": "generic-api-key",
            "StartLine": line_number,
            "StartColumn": 5,
            "EndLine": line_number,
            "EndColumn": 37,
        }
        self.assertEqual(
            verify_single_exception_necessity_report(
                [finding], commit=commit, path=path, line_number=line_number
            ),
            [],
        )
        self.assertTrue(
            verify_single_exception_necessity_report(
                [], commit=commit, path=path, line_number=line_number
            )
        )
        self.assertTrue(
            verify_single_exception_necessity_report(
                [finding, finding], commit=commit, path=path, line_number=line_number
            )
        )
        moved = dict(finding, StartLine=line_number + 1)
        self.assertTrue(
            verify_single_exception_necessity_report(
                [moved], commit=commit, path=path, line_number=line_number
            )
        )
        unrelated = dict(finding, Secret="MUST_NOT_BE_EMITTED")
        errors = verify_single_exception_necessity_report(
            [unrelated], commit=commit, path=path, line_number=line_number
        )
        self.assertEqual(errors, [])
        self.assertNotIn("MUST_NOT_BE_EMITTED", "\n".join(errors))


if __name__ == "__main__":
    unittest.main()
