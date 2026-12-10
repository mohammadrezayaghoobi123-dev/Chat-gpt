import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
PLANNER_PATH = ROOT / "security" / "gitleaks_necessity_planner.py"


def load_planner():
    if not PLANNER_PATH.is_file():
        return None
    spec = importlib.util.spec_from_file_location("gitleaks_necessity_planner", PLANNER_PATH)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def finding(index):
    return {
        "Commit": f"{index:040x}",
        "File": f"src/file-{index}.js",
        "RuleID": "generic-api-key",
        "StartLine": 10 + index,
        "StartColumn": 2,
        "EndLine": 10 + index,
        "EndColumn": 14,
        "Secret": "SENTINEL_SECRET_VALUE",
        "Match": "SENTINEL_SECRET_VALUE",
        "Line": "SENTINEL_SECRET_VALUE",
    }


def legacy_config(legacy_count=15):
    historical = [f"historical-{index:02d}" for index in range(27)]
    fixtures = ["fixture-a", "fixture-b"]
    legacy = [f"legacy-{index:02d}" for index in range(legacy_count)]
    entries = [
        {"description": value, "targetRules": ["generic-api-key"]}
        for value in historical + fixtures + legacy
    ]
    return {"allowlists": entries}, set(historical), set(fixtures), legacy


class GitleaksNecessityPlannerTests(unittest.TestCase):
    def planner(self):
        module = load_planner()
        self.assertIsNotNone(module, "necessity planner is not implemented")
        return module

    def test_builds_c0_and_fifteen_single_legacy_counterfactuals_without_mutation(self):
        planner = self.planner()
        config, historical, fixtures, legacy = legacy_config()
        original = [dict(item) for item in config["allowlists"]]
        plan = planner.build_legacy_scan_matrix(config, historical, fixtures)
        self.assertEqual(len(plan["c0"]["allowlists"]), 29)
        self.assertEqual(len(plan["single_entry_configs"]), 15)
        self.assertEqual(set(plan["legacy_descriptions"]), set(legacy))
        for description, variant in plan["single_entry_configs"].items():
            self.assertEqual(len(variant["allowlists"]), 30)
            present_legacy = {
                item["description"]
                for item in variant["allowlists"]
                if item["description"] in legacy
            }
            self.assertEqual(present_legacy, {description})
        self.assertEqual(config["allowlists"], original)

    def test_matrix_scan_count_is_derived_from_reviewed_legacy_population(self):
        planner = self.planner()
        config, historical, fixtures, legacy = legacy_config(legacy_count=4)
        plan = planner.build_legacy_scan_matrix(config, historical, fixtures)
        self.assertEqual(len(plan["legacy_descriptions"]), 4)
        self.assertEqual(len(plan["single_entry_configs"]), 4)
        self.assertEqual(len(plan["c0"]["allowlists"]), 29)
        self.assertEqual(
            {len(item["allowlists"]) for item in plan["single_entry_configs"].values()},
            {30},
        )
        self.assertEqual(set(plan["legacy_descriptions"]), set(legacy))

    def test_rejects_legacy_population_above_reviewed_subset_budget(self):
        planner = self.planner()
        config, historical, fixtures, _ = legacy_config(legacy_count=16)
        with self.assertRaises(ValueError):
            planner.build_legacy_scan_matrix(config, historical, fixtures)

    def test_rejects_duplicate_or_missing_allowlist_descriptions(self):
        planner = self.planner()
        config, historical, fixtures, _ = legacy_config()
        duplicated = {"allowlists": list(config["allowlists"]) + [dict(config["allowlists"][0])]}
        with self.assertRaises(ValueError):
            planner.build_legacy_scan_matrix(duplicated, historical, fixtures)
        with self.assertRaises(ValueError):
            planner.build_legacy_scan_matrix(config, historical - {"historical-00"}, fixtures)

    def test_classifies_unique_suppressors_as_necessary(self):
        planner = self.planner()
        a, b = finding(1), finding(2)
        result = planner.evaluate_legacy_matrix(
            [a, b],
            {
                "legacy-a": [b],
                "legacy-b": [a],
            },
            [],
        )
        self.assertEqual(result["decision"], "PROVEN")
        self.assertEqual(result["decision_reason"], "ALL_LEGACY_ENTRIES_NECESSARY")
        self.assertEqual(result["minimal_cover_count"], 1)
        classes = {item["description"]: item["classification"] for item in result["entries"]}
        self.assertEqual(classes, {
            "legacy-a": "NECESSARY",
            "legacy-b": "NECESSARY",
        })

    def test_ineffective_entry_disproves_all_entries_necessity_gate(self):
        planner = self.planner()
        a = finding(20)
        result = planner.evaluate_legacy_matrix(
            [a],
            {
                "legacy-required": [],
                "legacy-ineffective": [a],
            },
            [],
        )
        self.assertEqual(result["decision"], "DISPROVEN")
        self.assertEqual(result["decision_reason"], "NON_NECESSARY_LEGACY_ENTRIES_PRESENT")
        classes = {item["description"]: item["classification"] for item in result["entries"]}
        self.assertEqual(classes, {
            "legacy-required": "NECESSARY",
            "legacy-ineffective": "INEFFECTIVE",
        })

    def test_classifies_equivalent_suppressors_as_interchangeable(self):
        planner = self.planner()
        a = finding(3)
        result = planner.evaluate_legacy_matrix(
            [a],
            {"legacy-a": [], "legacy-b": [], "legacy-c": [a]},
            [],
        )
        self.assertEqual(result["decision"], "DISPROVEN")
        self.assertEqual(result["decision_reason"], "NON_NECESSARY_LEGACY_ENTRIES_PRESENT")
        self.assertEqual(result["minimal_cover_count"], 2)
        classes = {item["description"]: item["classification"] for item in result["entries"]}
        self.assertEqual(classes["legacy-a"], "INTERCHANGEABLE")
        self.assertEqual(classes["legacy-b"], "INTERCHANGEABLE")
        self.assertEqual(classes["legacy-c"], "INEFFECTIVE")

    def test_classifies_entries_outside_every_minimal_cover_as_redundant(self):
        planner = self.planner()
        a, b = finding(4), finding(5)
        result = planner.evaluate_legacy_matrix(
            [a, b],
            {"legacy-a": [b], "legacy-b": [], "legacy-c": [a, b]},
            [],
        )
        self.assertEqual(result["decision"], "DISPROVEN")
        self.assertEqual(result["decision_reason"], "NON_NECESSARY_LEGACY_ENTRIES_PRESENT")
        classes = {item["description"]: item["classification"] for item in result["entries"]}
        self.assertEqual(classes["legacy-a"], "REDUNDANT")
        self.assertEqual(classes["legacy-b"], "NECESSARY")
        self.assertEqual(classes["legacy-c"], "INEFFECTIVE")

    def test_reports_contradiction_when_single_entry_effects_do_not_cover_control_findings(self):
        planner = self.planner()
        a = finding(6)
        result = planner.evaluate_legacy_matrix([a], {"legacy-a": [a]}, [])
        self.assertEqual(result["decision"], "CONTRADICTED")
        self.assertTrue(any("uncovered" in error for error in result["errors"]))

    def test_reports_contradiction_when_single_entry_scan_introduces_an_unexpected_finding(self):
        planner = self.planner()
        result = planner.evaluate_legacy_matrix(
            [finding(7)],
            {"legacy-a": [finding(7), finding(8)]},
            [],
        )
        self.assertEqual(result["decision"], "CONTRADICTED")

    def test_evaluator_fails_unknown_before_exponential_work_above_budget(self):
        planner = self.planner()
        a = finding(11)
        reports = {f"legacy-{index:02d}": [] for index in range(16)}
        result = planner.evaluate_legacy_matrix([a], reports, [])
        self.assertEqual(result["decision"], "UNKNOWN")
        self.assertTrue(any("15-entry subset budget" in error for error in result["errors"]))

    def test_incomplete_or_malformed_scan_evidence_is_unknown(self):
        planner = self.planner()
        a = finding(9)
        missing = planner.evaluate_legacy_matrix([a], {}, [])
        self.assertEqual(missing["decision"], "UNKNOWN")
        malformed = planner.evaluate_legacy_matrix([a], {"legacy-a": [{"Commit": "bad"}]}, [])
        self.assertEqual(malformed["decision"], "UNKNOWN")

    def test_full_policy_control_must_be_clean_and_secret_values_are_never_echoed(self):
        planner = self.planner()
        a = finding(10)
        nonempty_control = planner.evaluate_legacy_matrix([a], {"legacy-a": []}, [a])
        self.assertEqual(nonempty_control["decision"], "CONTRADICTED")
        malformed = planner.evaluate_legacy_matrix([a], {"legacy-a": [{"Secret": "SENTINEL_SECRET_VALUE"}]}, [])
        self.assertNotIn("SENTINEL_SECRET_VALUE", str(malformed))


if __name__ == "__main__":
    unittest.main()
