import copy
import hashlib
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
ORACLE_PATH = ROOT / "security" / "gitleaks_evidence_oracle.py"


def load_oracle():
    if not ORACLE_PATH.is_file():
        return None
    spec = importlib.util.spec_from_file_location("gitleaks_evidence_oracle", ORACLE_PATH)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GitleaksEvidenceOracleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = pathlib.Path(self.temp.name) / "repo"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.name", "Oracle Test"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.email", "oracle@example.invalid"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "config", "core.autocrlf", "false"], check=True)
        self.relative_path = "security/example.txt"
        source = b"ordinary line" + bytes((13,)) + b"continued" + bytes((10,)) + b"candidate marker" + bytes((10,))
        target = self.repo / self.relative_path
        target.parent.mkdir(parents=True)
        target.write_bytes(source)
        subprocess.run(["git", "-C", str(self.repo), "add", self.relative_path], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "fixture"], check=True)
        self.commit = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True
        ).strip()
        self.blob_oid = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", f"HEAD:{self.relative_path}"], text=True
        ).strip()
        self.blob = subprocess.check_output(
            ["git", "-C", str(self.repo), "cat-file", "blob", self.blob_oid]
        )
        line = self.blob.split(bytes((10,)))[1] + bytes((10,))
        description = "Historical fixture rationale"
        self.policy_entry = {
            "description": description,
            "condition": "AND",
            "targetRules": ["generic-api-key"],
            "commits": [self.commit],
            "paths": [r"^security/example\.txt$"],
            "regexTarget": "line",
            "regexes": [r"^\s*candidate marker$"],
        }
        config_lines = ["[[allowlists]]"]
        for key, value in self.policy_entry.items():
            config_lines.append(f"{key} = {json.dumps(value, ensure_ascii=False)}")
        config_bytes = bytes((10,)).join(line.encode("utf-8") for line in config_lines) + bytes((10,))
        (self.repo / ".gitleaks.toml").write_bytes(config_bytes)
        subprocess.run(["git", "-C", str(self.repo), "add", ".gitleaks.toml"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "pin policy"], check=True)
        self.scan_head = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True
        ).strip()
        self.ref_name = subprocess.check_output(
            ["git", "-C", str(self.repo), "symbolic-ref", "HEAD"], text=True
        ).strip()
        self.manifest = {
            "schema_version": 1,
            "evidence_set_id": "unit-test-evidence-v1",
            "scanner_version": "8.30.1",
            "scan_head_sha": self.scan_head,
            "scan_refs": [{"ref": self.ref_name, "commit": self.scan_head}],
            "evidence_commits": [self.commit],
            "policy_config_sha256": hashlib.sha256(config_bytes).hexdigest(),
            "config_sha256": "a" * 64,
            "findings": [{
                "commit": self.commit,
                "path": self.relative_path,
                "rule_id": "generic-api-key",
                "start_line": 2,
                "start_column": 1,
                "end_line": 2,
                "end_column": 10,
                "blob_oid": self.blob_oid,
                "blob_sha256": hashlib.sha256(self.blob).hexdigest(),
                "line_sha256": hashlib.sha256(line).hexdigest(),
                "allowlist_entry_sha256": hashlib.sha256(
                    json.dumps(
                        self.policy_entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False
                    ).encode("utf-8")
                ).hexdigest(),
                "category": "historical-test-fixture",
                "rationale": description,
            }],
        }

    def tearDown(self):
        self.temp.cleanup()

    def test_valid_manifest_is_verified_against_immutable_git_objects(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle, "independent Git-object evidence oracle is not implemented")
        self.assertEqual(oracle.verify_manifest(self.repo, self.manifest), [])

    def test_manifest_rejects_broad_regex_even_when_policy_and_entry_digests_are_recomputed(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        changed_entry = copy.deepcopy(self.policy_entry)
        changed_entry["regexes"] = ["^.*$"]
        config_lines = ["[[allowlists]]"]
        for key, value in changed_entry.items():
            config_lines.append(f"{key} = {json.dumps(value, ensure_ascii=False)}")
        config_bytes = bytes((10,)).join(line.encode("utf-8") for line in config_lines) + bytes((10,))
        (self.repo / ".gitleaks.toml").write_bytes(config_bytes)
        subprocess.run(["git", "-C", str(self.repo), "add", ".gitleaks.toml"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "broaden policy regex"], check=True)
        changed = copy.deepcopy(self.manifest)
        changed["scan_head_sha"] = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True
        ).strip()
        changed["scan_refs"] = [{"ref": self.ref_name, "commit": changed["scan_head_sha"]}]
        changed["policy_config_sha256"] = hashlib.sha256(config_bytes).hexdigest()
        changed["findings"][0]["allowlist_entry_sha256"] = hashlib.sha256(
            json.dumps(
                changed_entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False
            ).encode("utf-8")
        ).hexdigest()
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("exact pinned source line" in error for error in errors))

    def test_manifest_ref_snapshot_allows_fast_forward_of_an_existing_ref(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        subprocess.run(
            ["git", "-C", str(self.repo), "commit", "--allow-empty", "-m", "fast forward"],
            check=True,
        )
        self.assertEqual(oracle.verify_manifest(self.repo, self.manifest), [])

    def test_manifest_ref_snapshot_remains_valid_when_new_refs_are_added(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        subprocess.run(["git", "-C", str(self.repo), "branch", "later-ref"], check=True)
        self.assertEqual(oracle.verify_manifest(self.repo, self.manifest), [])

    def test_manifest_ignores_ephemeral_pull_request_refs(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        subprocess.run(
            ["git", "-C", str(self.repo), "update-ref", "refs/pull/123/merge", "HEAD"],
            check=True,
        )
        self.assertEqual(oracle.verify_manifest(self.repo, self.manifest), [])

    def test_manifest_rejects_findings_outside_the_declared_evidence_commits(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        subprocess.run(
            ["git", "-C", str(self.repo), "checkout", "--orphan", "rogue"],
            check=True,
            capture_output=True,
        )
        rogue_path = self.repo / "security" / "rogue.txt"
        rogue_line = b"rogue source line" + bytes((10,))
        rogue_path.write_bytes(rogue_line)
        subprocess.run(["git", "-C", str(self.repo), "add", "security/rogue.txt"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "unscanned orphan"], check=True)
        rogue_commit = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True
        ).strip()
        rogue_blob_oid = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD:security/rogue.txt"], text=True
        ).strip()
        rogue_blob = subprocess.check_output(
            ["git", "-C", str(self.repo), "cat-file", "blob", rogue_blob_oid]
        )
        subprocess.run(["git", "-C", str(self.repo), "update-ref", "-d", "refs/heads/rogue"], check=True)
        original_branch = self.ref_name.removeprefix("refs/heads/")
        subprocess.run(["git", "-C", str(self.repo), "checkout", original_branch], check=True, capture_output=True)

        rogue_entry = {
            "description": "Unscanned orphan rationale",
            "condition": "AND",
            "targetRules": ["generic-api-key"],
            "commits": [rogue_commit],
            "paths": [r"^security/rogue\.txt$"],
            "regexTarget": "line",
            "regexes": [r"^rogue source line$"],
        }
        config_lines = ["[[allowlists]]"]
        for key, value in rogue_entry.items():
            config_lines.append(f"{key} = {json.dumps(value, ensure_ascii=False)}")
        config_bytes = bytes((10,)).join(line.encode("utf-8") for line in config_lines) + bytes((10,))
        (self.repo / ".gitleaks.toml").write_bytes(config_bytes)
        subprocess.run(["git", "-C", str(self.repo), "add", ".gitleaks.toml"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "pin rogue policy"], check=True)
        changed = copy.deepcopy(self.manifest)
        scan_head = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"], text=True
        ).strip()
        changed["scan_head_sha"] = scan_head
        changed["scan_refs"] = [{"ref": self.ref_name, "commit": scan_head}]
        changed["policy_config_sha256"] = hashlib.sha256(config_bytes).hexdigest()
        changed["findings"][0].update({
            "commit": rogue_commit,
            "path": "security/rogue.txt",
            "start_line": 1,
            "end_line": 1,
            "start_column": 1,
            "end_column": 4,
            "blob_oid": rogue_blob_oid,
            "blob_sha256": hashlib.sha256(rogue_blob).hexdigest(),
            "line_sha256": hashlib.sha256(rogue_line).hexdigest(),
            "allowlist_entry_sha256": hashlib.sha256(
                json.dumps(rogue_entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            ).hexdigest(),
            "rationale": rogue_entry["description"],
        })
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("not declared as a historical evidence commit" in error for error in errors))

    def test_manifest_rejects_worktree_policy_drift(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        policy_path = self.repo / ".gitleaks.toml"
        original = policy_path.read_bytes()
        try:
            policy_path.write_bytes(original + bytes((10,)) + b"# drift")
            errors = oracle.verify_manifest(self.repo, self.manifest)
            self.assertTrue(any("working tree Gitleaks policy config digest differs" in error for error in errors))
        finally:
            policy_path.write_bytes(original)

    def test_manifest_rejects_secret_bearing_fields_without_echoing_values(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        changed = copy.deepcopy(self.manifest)
        changed["findings"][0]["Secret"] = "SENTINEL_SECRET_VALUE"
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("secret-bearing schema" in error for error in errors))
        self.assertNotIn("SENTINEL_SECRET_VALUE", " ".join(errors))

    def test_manifest_rejects_a_tampered_policy_config_digest(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        changed = copy.deepcopy(self.manifest)
        changed["policy_config_sha256"] = "0" * 64
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("policy config digest does not match" in error for error in errors))

    def test_manifest_rejects_a_tampered_allowlist_entry_digest(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        changed = copy.deepcopy(self.manifest)
        changed["findings"][0]["allowlist_entry_sha256"] = "0" * 64
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("allowlist entry digest does not match" in error for error in errors))

    def test_manifest_rejects_columns_outside_the_pinned_source_line(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        changed = copy.deepcopy(self.manifest)
        changed["findings"][0]["end_column"] = 10000
        errors = oracle.verify_manifest(self.repo, changed)
        self.assertTrue(any("coordinates exceed source line" in error for error in errors))

    def test_full_scan_and_independent_replay_must_match_manifest_coordinates(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        record = self.manifest["findings"][0]
        second = copy.deepcopy(record)
        first_line = self.blob.split(bytes((10,)))[0] + bytes((10,))
        second.update({
            "start_line": 1,
            "end_line": 1,
            "start_column": 1,
            "end_column": 3,
            "line_sha256": hashlib.sha256(first_line).hexdigest(),
        })
        changed_manifest = copy.deepcopy(self.manifest)
        changed_manifest["findings"] = [record, second]
        report = []
        for item in changed_manifest["findings"]:
            report.append({
                "Commit": item["commit"],
                "File": item["path"],
                "RuleID": item["rule_id"],
                "StartLine": item["start_line"],
                "StartColumn": item["start_column"],
                "EndLine": item["end_line"],
                "EndColumn": item["end_column"],
                "Secret": "SENTINEL_DO_NOT_EMIT",
                "Match": "SENTINEL_DO_NOT_EMIT",
                "Line": "SENTINEL_DO_NOT_EMIT",
            })
        verify = getattr(oracle, "verify_scan_reports", None)
        self.assertIsNotNone(verify, "full-scan and replay comparison is not implemented")
        self.assertEqual(verify(report, [{"commit": record["commit"], "findings": report}], changed_manifest), [])

    def test_single_exception_counterfactual_must_reveal_exactly_its_target(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        record = self.manifest["findings"][0]
        report = [{
            "Commit": record["commit"],
            "File": record["path"],
            "RuleID": record["rule_id"],
            "StartLine": record["start_line"],
            "StartColumn": record["start_column"],
            "EndLine": record["end_line"],
            "EndColumn": record["end_column"],
            "Secret": "SENTINEL_SECRET_VALUE",
            "Match": "SENTINEL_SECRET_VALUE",
            "Line": "SENTINEL_SECRET_VALUE",
        }]
        verify = getattr(oracle, "verify_single_exception_report", None)
        self.assertIsNotNone(verify, "single-exception counterfactual verifier is not implemented")
        self.assertEqual(verify(report, record), [])
        self.assertTrue(any("exactly one finding" in error for error in verify(report + [report[0]], record)))

    def test_replay_report_must_be_bound_to_its_requested_commit(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        record = self.manifest["findings"][0]
        report = [{
            "Commit": record["commit"],
            "File": record["path"],
            "RuleID": record["rule_id"],
            "StartLine": record["start_line"],
            "StartColumn": record["start_column"],
            "EndLine": record["end_line"],
            "EndColumn": record["end_column"],
        }]
        errors = oracle.verify_scan_reports(
            report,
            [{"commit": "0" * 40, "findings": report}],
            self.manifest,
        )
        self.assertTrue(any("unexpected replay commit" in error for error in errors))

    def test_replay_findings_must_match_the_replay_envelope_commit(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        record = self.manifest["findings"][0]
        finding = {
            "Commit": "0" * 40,
            "File": record["path"],
            "RuleID": record["rule_id"],
            "StartLine": record["start_line"],
            "StartColumn": record["start_column"],
            "EndLine": record["end_line"],
            "EndColumn": record["end_column"],
        }
        errors = oracle.verify_scan_reports(
            [finding],
            [{"commit": self.commit, "findings": [finding]}],
            self.manifest,
        )
        self.assertTrue(any("finding commit does not match replay commit" in error for error in errors))

    def test_every_manifest_commit_requires_exactly_one_replay_report(self):
        oracle = load_oracle()
        self.assertIsNotNone(oracle)
        record = self.manifest["findings"][0]
        finding = {
            "Commit": record["commit"],
            "File": record["path"],
            "RuleID": record["rule_id"],
            "StartLine": record["start_line"],
            "StartColumn": record["start_column"],
            "EndLine": record["end_line"],
            "EndColumn": record["end_column"],
        }
        errors = oracle.verify_scan_reports([finding], [], self.manifest)
        self.assertTrue(any("independent replay reports must be a non-empty array" in error for error in errors))



if __name__ == "__main__":
    unittest.main()
