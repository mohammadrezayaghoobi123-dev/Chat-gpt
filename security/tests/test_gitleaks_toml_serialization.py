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
                "allowlist": {
                    "description": "one scoped rule allowlist",
                    "condition": "AND",
                    "commits": ["a" * 40],
                    "paths": [r"^tests/fixture\.txt$"],
                    "regexTarget": "line",
                    "regexes": ["synthetic-value"],
                    "stopWords": ["placeholder"],
                },
                "allowlists": [{
                    "description": "nested array-table allowlist",
                    "condition": "OR",
                    "paths": [r"^tests/nested\.txt$"],
                }],
                "required": [{"id": "other-rule", "withinLines": 2, "withinColumns": 10}],
                "skipReport": True,
            }],
            "allowlist": {
                "description": "deprecated compatibility table",
                "condition": "OR",
                "paths": [r"^legacy/.*$"],
            },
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

    def test_description_and_deprecated_global_allowlist_are_not_silently_dropped(self):
        config = self.config()
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            text = destination.read_text(encoding="utf-8")
            self.assertIn("description =", text)
            self.assertIn("[allowlist]", text)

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

    def test_empty_rules_and_allowlists_are_preserved(self):
        config = {"rules": [], "allowlists": []}
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            with destination.open("rb") as handle:
                self.assertEqual(tomllib.load(handle), config)

    def test_output_is_written_atomically_with_private_permissions(self):
        config = self.config()
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "config.toml"
            write_toml_config(config, destination)
            self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o600)
            self.assertEqual(list(pathlib.Path(directory).iterdir()), [destination])


if __name__ == "__main__":
    unittest.main()
