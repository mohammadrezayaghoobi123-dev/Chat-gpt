import copy
import pathlib
import sys
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))

import validate_gitleaks_allowlists as validator
from validate_gitleaks_allowlists import (
    EXPECTED_LINE_EXCEPTIONS,
    canonical_finding_identity,
    verify_necessity_report,
)


class GitleaksNecessityIdentityTests(unittest.TestCase):
    @staticmethod
    def manifest():
        records = []
        for index, (commit, path, line) in enumerate(EXPECTED_LINE_EXCEPTIONS.values(), start=1):
            start_column = index * 3
            records.append({
                "Commit": commit,
                "File": path,
                "RuleID": "generic-api-key",
                "StartLine": line,
                "StartColumn": start_column,
                "EndLine": line,
                "EndColumn": start_column + 12,
            })
        return records

    def test_counterfactual_config_removes_exactly_one_historical_exception(self):
        builder = getattr(validator, "build_historical_exception_counterfactual_config", None)
        self.assertIsNotNone(builder, "single-exception counterfactual config builder is not implemented")
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            original = tomllib.load(handle)
        removed_description = next(iter(EXPECTED_LINE_EXCEPTIONS))
        transformed = builder(original, removed_description)
        original_descriptions = [item.get("description") for item in original["allowlists"]]
        transformed_descriptions = [item.get("description") for item in transformed["allowlists"]]
        self.assertEqual(len(original_descriptions), 30)
        self.assertEqual(len(transformed_descriptions), 29)
        self.assertEqual(
            [value for value in original_descriptions if value not in transformed_descriptions],
            [removed_description],
        )
        self.assertEqual(
            sum(value in EXPECTED_LINE_EXCEPTIONS for value in transformed_descriptions),
            26,
        )
        self.assertEqual(len(original["allowlists"]), 30)

    def test_counterfactual_config_rejects_an_unpinned_exception_description(self):
        builder = getattr(validator, "build_historical_exception_counterfactual_config", None)
        self.assertIsNotNone(builder, "single-exception counterfactual config builder is not implemented")
        with (ROOT / ".gitleaks.toml").open("rb") as handle:
            original = tomllib.load(handle)
        with self.assertRaises(ValueError):
            builder(original, "not a pinned historical exception")

    def test_identity_contains_all_seven_canonical_fields(self):
        record = self.manifest()[0]
        self.assertEqual(
            canonical_finding_identity(record),
            (
                record["Commit"], record["File"], record["RuleID"],
                record["StartLine"], record["StartColumn"],
                record["EndLine"], record["EndColumn"],
            ),
        )

    def test_two_findings_on_same_line_are_not_conflated_by_columns(self):
        first = self.manifest()[0]
        second = copy.deepcopy(first)
        second["StartColumn"] += 20
        second["EndColumn"] += 20
        self.assertNotEqual(
            canonical_finding_identity(first),
            canonical_finding_identity(second),
        )

    def test_two_findings_with_same_start_but_different_end_coordinates_are_distinct(self):
        first = self.manifest()[0]
        second = copy.deepcopy(first)
        second["EndColumn"] += 1
        self.assertNotEqual(
            canonical_finding_identity(first),
            canonical_finding_identity(second),
        )

    def test_identity_rejects_missing_or_malformed_coordinates(self):
        valid = self.manifest()[0]
        for field in ("StartLine", "StartColumn", "EndLine", "EndColumn"):
            with self.subTest(field=field):
                changed = copy.deepcopy(valid)
                del changed[field]
                self.assertIsNone(canonical_finding_identity(changed))

        invalid_values = (True, 1.0, 0, -1, "1", None)
        for field in ("StartLine", "StartColumn", "EndLine", "EndColumn"):
            for value in invalid_values:
                with self.subTest(field=field, value=value):
                    changed = copy.deepcopy(valid)
                    changed[field] = value
                    self.assertIsNone(canonical_finding_identity(changed))

    def test_identity_rejects_reverse_or_empty_ranges(self):
        valid = self.manifest()[0]
        changed = copy.deepcopy(valid)
        changed["EndLine"] = changed["StartLine"] - 1
        self.assertIsNone(canonical_finding_identity(changed))
        changed = copy.deepcopy(valid)
        changed["EndColumn"] = changed["StartColumn"]
        self.assertIsNone(canonical_finding_identity(changed))

    def test_manifest_must_bind_all_twenty_seven_pinned_source_records(self):
        manifest = self.manifest()
        self.assertEqual(len(manifest), 27)
        self.assertEqual(verify_necessity_report(manifest, manifest), [])
        self.assertTrue(verify_necessity_report(manifest[:-1], manifest))
        changed = copy.deepcopy(manifest)
        changed[0]["StartLine"] += 1
        self.assertTrue(verify_necessity_report(changed, manifest))

    def test_report_must_match_full_coordinate_manifest(self):
        manifest = self.manifest()
        self.assertEqual(verify_necessity_report(manifest, manifest), [])
        changed = copy.deepcopy(manifest)
        changed[0]["StartColumn"] += 1
        self.assertTrue(verify_necessity_report(changed, manifest))

    def test_report_duplicate_is_not_hidden_by_count_or_line_identity(self):
        manifest = self.manifest()
        report = copy.deepcopy(manifest)
        report.append(copy.deepcopy(report[0]))
        errors = verify_necessity_report(report, manifest)
        self.assertTrue(any("duplicate full-coordinate" in error for error in errors))
        self.assertTrue(any("unexpected full-coordinate" in error for error in errors))

    def test_expected_manifest_duplicate_identity_fails_closed(self):
        manifest = self.manifest()
        manifest[1] = copy.deepcopy(manifest[0])
        errors = verify_necessity_report(manifest, manifest)
        self.assertTrue(errors)

    def test_report_requires_complete_full_coordinate_fields(self):
        manifest = self.manifest()
        report = copy.deepcopy(manifest)
        del report[0]["EndColumn"]
        errors = verify_necessity_report(report, manifest)
        self.assertTrue(any("malformed full-coordinate" in error for error in errors))

    def test_no_secret_bearing_fields_are_required_in_identity_manifest(self):
        manifest = self.manifest()
        self.assertEqual(verify_necessity_report(manifest, manifest), [])
        self.assertTrue({"Secret", "Match", "Line"}.isdisjoint(manifest[0]))

    def test_secret_bearing_fields_in_identity_manifest_are_rejected(self):
        manifest = self.manifest()
        manifest[0]["Secret"] = "REDACTED"
        errors = verify_necessity_report(manifest, manifest)
        self.assertTrue(any("malformed full-coordinate records" in error for error in errors))


    def test_identity_rejects_noncanonical_repository_paths(self):
        valid = self.manifest()[0]
        invalid_paths = (
            "../outside",
            "security/../outside",
            "security//file.py",
            "security/./file.py",
            "C:/outside.py",
            r"security\outside.py",
            "security/file.py" + chr(10) + "forged",
            "security/file.py" + chr(0) + "bad",
        )
        for path in invalid_paths:
            with self.subTest(path=path):
                changed = copy.deepcopy(valid)
                changed["File"] = path
                self.assertIsNone(canonical_finding_identity(changed))


if __name__ == "__main__":
    unittest.main()
