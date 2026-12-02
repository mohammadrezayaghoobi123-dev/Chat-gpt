import pathlib
import stat
import tempfile
import sys
import unittest
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "security"))
from validate_gitleaks_allowlists import write_toml_config


class GitleaksTomlSerializationTests(unittest.TestCase):
    def config(self):
        return {
            "title": "Synthetic serializer test",
            "description": "All supported v8.30.1 fields round-trip",
            "minVersion": "8.30.1",
            "extend": {
                "path": "../gitleaks.toml",
                "url": "https://example.invalid/config.toml",
                "useDefault": False,
                "disabledRules": ["rule-a"],
            },
            "rules": [{
                "id": "test-rule",
                "description": "synthetic rule",
                "path": r"^tests/.*$",
                "regex": r"token_[A-Za-z0-9]{20}",
                "secretGroup": 1,
                "entropy": 3.25,
                "keywords": ["token_", "secret"],
                "tags": ["test"],
                "allowlists": [{
                    "description": "nested array-table allowlist",
                    "condition": "OR",
                    "paths": [r"^tests/nested\.txt$"],
                }],
                "required": [{"id": "other-rule", "withinLines": 2, "withinColumns": 10}],
                "skipReport": True,
            }],
            "allowlists": [{
                "description": "global allowlist",
                "targetRules": ["generic-api-key"],
                "condition": "AND",
                "commits": ["b" * 40],
                "paths": [r"^docs/.*$"],
                "regexTarget": "line",
                "regexes": ["synthetic fixture"],
                "stopWords": ["not-a-secret"],
            }],
        }

    def test_all_supported_v8_30_1_fields_round_trip(self):
        config = self.config()
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                self.assertEqual(tomllib.load(handle), config)

    def test_description_and_current_global_allowlist_are_not_silently_dropped(self):
        config = self.config()
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            text = destination.read_text(encoding="utf-8")
            self.assertIn("description =", text)
            self.assertIn("[[allowlists]]", text)

    def test_unknown_top_level_field_is_rejected_without_overwriting_destination(self):
        config = self.config()
        config["futureField"] = {"must": "not be lost"}
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            destination.write_text("sentinel", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "unsupported field"):
                write_toml_config(config, destination)
            self.assertEqual(destination.read_text(encoding="utf-8"), "sentinel")

    def test_wrong_extend_type_is_rejected(self):
        config = self.config()
        config["extend"] = "not-a-table"
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "extend must be a TOML table"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_unknown_extend_field_is_rejected(self):
        config = self.config()
        config["extend"]["newOption"] = True
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "extend contains unsupported"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_unknown_rule_field_is_rejected(self):
        config = self.config()
        config["rules"][0]["futureRuleOption"] = "silently dropped before"
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "unsupported field"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_unknown_nested_allowlist_field_is_rejected(self):
        config = self.config()
        config["allowlists"][0]["futurePredicate"] = "broad"
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "unsupported field"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_allowlists_and_rules_must_be_arrays_of_tables(self):
        for key, value in (("allowlists", {}), ("rules", [None])):
            with self.subTest(key=key):
                config = self.config()
                config[key] = value
                with tempfile.TemporaryDirectory() as directory:
                    with self.assertRaises(ValueError):
                        write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_non_finite_entropy_and_boolean_secret_group_are_rejected(self):
        config = self.config()
        config["rules"][0]["entropy"] = float("nan")
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "finite number"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")
        config = self.config()
        config["rules"][0]["secretGroup"] = True
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "non-negative integer"):
                write_toml_config(config, pathlib.Path(directory) / "config.toml")

    def test_empty_root_allowlists_stays_outside_extend_table(self):
        config = {
            "title": "first-parent safety config",
            "extend": {"useDefault": True},
            "allowlists": [],
        }
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "first-parent.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                parsed = tomllib.load(handle)
            self.assertEqual(parsed, config)
            self.assertEqual(parsed["allowlists"], [])
            self.assertNotIn("allowlists", parsed["extend"])

    def test_empty_root_rules_and_allowlists_stay_outside_extend_table(self):
        config = {
            "extend": {"useDefault": True},
            "rules": [],
            "allowlists": [],
        }
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "empty-root-arrays.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                self.assertEqual(tomllib.load(handle), config)

    def test_empty_rules_and_allowlists_are_preserved(self):
        config = {"rules": [], "allowlists": []}
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                self.assertEqual(tomllib.load(handle), config)

    def test_deprecated_single_allowlist_tables_round_trip_without_array_form(self):
        config = self.config()
        config.pop("allowlists")
        config["allowlist"] = {
            "description": "deprecated compatibility table",
            "condition": "OR",
            "paths": [r"^legacy/.*$"],
        }
        config["rules"][0].pop("allowlists")
        config["rules"][0]["allowlist"] = {
            "description": "legacy rule-level allowlist",
            "condition": "AND",
            "regexes": ["legacy-value"],
        }
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "legacy.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                self.assertEqual(tomllib.load(handle), config)
            self.assertIn("[allowlist]", destination.read_text(encoding="utf-8"))

    def test_deprecated_and_array_allowlist_forms_cannot_be_combined(self):
        config = self.config()
        config["allowlist"] = {"paths": [r"^legacy/.*$"]}
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "cannot be combined"):
                write_toml_config(config, pathlib.Path(directory) / "bad.toml")
        config = self.config()
        config["rules"][0]["allowlist"] = {"paths": [r"^legacy/.*$"]}
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "cannot be combined"):
                write_toml_config(config, pathlib.Path(directory) / "bad-rule.toml")

    def test_unsupported_allowlist_condition_and_regex_target_fail_closed(self):
        for key, value in (("condition", "XOR"), ("regexTarget", "unknown")):
            config = self.config()
            config["allowlists"][0][key] = value
            with self.subTest(key=key):
                with tempfile.TemporaryDirectory() as directory:
                    with self.assertRaisesRegex(ValueError, "not supported"):
                        write_toml_config(config, pathlib.Path(directory) / "bad.toml")

    def test_extend_path_and_use_default_conflict_is_rejected(self):
        config = self.config()
        config["extend"]["useDefault"] = True
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "cannot be set together"):
                write_toml_config(config, pathlib.Path(directory) / "bad.toml")

    def test_output_is_written_atomically_with_private_permissions(self):
        config = self.config()
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o600)
            self.assertEqual(list(pathlib.Path(directory).iterdir()), [destination])


if __name__ == "__main__":
    unittest.main()
