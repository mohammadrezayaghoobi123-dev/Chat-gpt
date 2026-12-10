"""Fail-closed Gitleaks historical and legacy allowlist necessity proof runner."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from typing import Any


_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_EXPECTED_GITLEAKS_VERSION = "8.30.1"


def build_frozen_ref_log_opts(manifest: object) -> str:
    """Return immutable commit roots; never use mutable --all in proof scans."""
    if not isinstance(manifest, dict):
        raise ValueError("evidence manifest must be an object")
    refs = manifest.get("scan_refs")
    if not isinstance(refs, list) or not refs:
        raise ValueError("evidence manifest has no frozen scan refs")
    commits: set[str] = set()
    for item in refs:
        if not isinstance(item, dict) or set(item) != {"ref", "commit"}:
            raise ValueError("evidence manifest contains an invalid scan ref")
        commit = item.get("commit")
        if not isinstance(commit, str) or not _OBJECT_ID.fullmatch(commit):
            raise ValueError("evidence manifest contains an invalid scan root")
        commits.add(commit)
    if not commits:
        raise ValueError("evidence manifest has no valid scan roots")
    return " ".join(sorted(commits))


def build_historical_evidence_log_opts(manifest: object) -> str:
    """Return only the immutable commit roots declared for historical evidence replay."""
    if not isinstance(manifest, dict):
        raise ValueError("evidence manifest must be an object")
    commits = manifest.get("evidence_commits")
    if (
        not isinstance(commits, list)
        or not commits
        or any(not isinstance(commit, str) or not _OBJECT_ID.fullmatch(commit) for commit in commits)
        or commits != sorted(set(commits))
    ):
        raise ValueError("evidence manifest has invalid historical evidence commits")
    return "--no-walk " + " ".join(commits)

def _git_environment() -> dict[str, str]:
    environment = os.environ.copy()
    for key in tuple(environment):
        if key.startswith("GIT_"):
            environment.pop(key, None)
    environment.update({
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_PAGER": "cat",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    })
    return environment


def _run_scan(
    binary: Path,
    repository: Path,
    config_path: Path,
    log_options: str,
    report_path: Path,
    *,
    timeout_seconds: int = 180,
) -> tuple[list[dict], int]:
    command = [
        str(binary),
        "git",
        "--config", str(config_path),
        "--redact",
        "--log-level", "error",
        "--no-banner",
        "--exit-code", "2",
        "--report-format", "json",
        "--report-path", str(report_path),
        "--log-opts", log_options,
        str(repository),
    ]
    try:
        result = subprocess.run(
            command,
            cwd=repository,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            env=_git_environment(),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError("Gitleaks scan did not complete successfully") from exc
    if result.returncode not in (0, 2):
        raise RuntimeError("Gitleaks scan returned an operational error")
    if not report_path.is_file():
        raise RuntimeError("Gitleaks scan report is missing")
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Gitleaks scan report is unreadable or malformed") from exc
    if not isinstance(report, list) or any(not isinstance(item, dict) for item in report):
        raise RuntimeError("Gitleaks scan report is not a JSON finding array")
    if bool(report) != (result.returncode == 2):
        raise RuntimeError("Gitleaks exit status disagrees with report findings")
    return report, result.returncode


def run_frozen_policy_control(
    binary: Path,
    repository: Path,
    frozen_log_options: str,
    report_path: Path,
) -> tuple[list[dict], int]:
    """Run Cfull over exactly the immutable roots used by every counterfactual."""
    return _run_scan(
        binary,
        repository,
        repository / ".gitleaks.toml",
        frozen_log_options,
        report_path,
    )


def _load_json_array(path: Path) -> list[dict]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("baseline report is unreadable or malformed") from exc
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise RuntimeError("baseline report is not a JSON finding array")
    return value


def _load_policy_from_git_head(repository: Path) -> tuple[dict, bytes]:
    policy_path = repository / ".gitleaks.toml"
    try:
        metadata = policy_path.lstat()
        if not stat.S_ISREG(metadata.st_mode):
            raise RuntimeError("checked-out Gitleaks policy must be a regular file")
        result = subprocess.run(
            ["git", "-C", str(repository), "show", "HEAD:.gitleaks.toml"],
            capture_output=True,
            timeout=15,
            env=_git_environment(),
            check=True,
        )
        policy_bytes = result.stdout
        policy = tomllib.loads(policy_bytes.decode("utf-8"))
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
        raise RuntimeError("fixed-HEAD Gitleaks policy object could not be loaded") from exc
    if not isinstance(policy, dict) or not isinstance(policy.get("allowlists"), list):
        raise RuntimeError("fixed-HEAD Gitleaks policy config has an invalid schema")
    return policy, policy_bytes


def _resolve_private_gitleaks_binary(binary: Path) -> Path:
    try:
        if binary.is_symlink():
            raise RuntimeError("pinned Gitleaks binary must not be a symbolic link")
        resolved = binary.resolve(strict=True)
        metadata = resolved.stat()
        parent_metadata = resolved.parent.stat()
    except (OSError, RuntimeError) as exc:
        raise RuntimeError("pinned Gitleaks binary is unavailable or unsafe") from exc
    if not stat.S_ISREG(metadata.st_mode):
        raise RuntimeError("pinned Gitleaks binary must be a regular file")
    if os.name == "posix":
        if parent_metadata.st_mode & 0o077:
            raise RuntimeError("pinned Gitleaks binary must reside in a private directory")
        if metadata.st_mode & 0o077:
            raise RuntimeError("pinned Gitleaks binary permissions must be private")
    return resolved


def run_proof(
    repository: Path,
    manifest_path: Path,
    baseline_report_path: Path,
    gitleaks_binary: Path,
) -> dict[str, Any]:
    """Run all historical and legacy counterfactual scans in a private ephemeral workspace."""
    started = time.perf_counter()
    repository = repository.resolve(strict=True)
    manifest_path = manifest_path.resolve(strict=True)
    baseline_report_path = baseline_report_path.resolve(strict=True)
    gitleaks_binary = _resolve_private_gitleaks_binary(gitleaks_binary)

    security_dir = Path(__file__).resolve().parent
    if str(security_dir) not in sys.path:
        sys.path.insert(0, str(security_dir))
    import gitleaks_evidence_oracle as oracle
    import gitleaks_necessity_planner as planner
    import validate_gitleaks_allowlists as validator

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("historical evidence manifest is unreadable") from exc
    if not isinstance(manifest, dict):
        raise RuntimeError("historical evidence manifest has an invalid root schema")

    oracle_errors = oracle.verify_manifest(repository, manifest)
    if oracle_errors:
        raise RuntimeError("independent Git-object and policy evidence verification failed")

    shallow = subprocess.run(
        ["git", "-C", str(repository), "rev-parse", "--is-shallow-repository"],
        capture_output=True,
        text=True,
        timeout=15,
        env=_git_environment(),
        check=False,
    )
    if shallow.returncode != 0 or shallow.stdout.strip() != "false":
        raise RuntimeError("necessity proof requires complete Git history")

    version = subprocess.run(
        [str(gitleaks_binary), "version"],
        capture_output=True,
        text=True,
        timeout=15,
        env=_git_environment(),
        check=False,
    )
    if version.returncode != 0 or _EXPECTED_GITLEAKS_VERSION not in (version.stdout + version.stderr):
        raise RuntimeError("Gitleaks binary version is not the pinned version")

    baseline_report = _load_json_array(baseline_report_path)
    if validator.verify_baseline_report(baseline_report):
        raise RuntimeError("Cfull current-policy baseline report is not clean")

    policy, policy_bytes = _load_policy_from_git_head(repository)
    if hashlib.sha256(policy_bytes).hexdigest() != manifest["policy_config_sha256"]:
        raise RuntimeError("pinned policy config digest differs from the evidence manifest")

    frozen_log_options = build_frozen_ref_log_opts(manifest)
    frozen_root_count = len(set(frozen_log_options.split()))
    historical_commits = sorted({item["commit"] for item in manifest["findings"]})
    historical_log_options = build_historical_evidence_log_opts(manifest)
    if historical_commits != manifest["evidence_commits"]:
        raise RuntimeError("historical evidence commit roots do not exactly cover manifest findings")
    historical_descriptions = {item["rationale"] for item in manifest["findings"]}
    if len(historical_descriptions) != 27:
        raise RuntimeError("historical exception manifest is not a one-to-one 27-entry set")

    with tempfile.TemporaryDirectory(prefix="gitleaks-necessity-proof-") as raw_workspace:
        proof_workspace = Path(raw_workspace)

        necessity_config = validator.build_necessity_config(policy)
        necessity_config_path = proof_workspace / "historical-all-removed.toml"
        validator.write_toml_config(necessity_config, necessity_config_path)
        necessity_digest = hashlib.sha256(necessity_config_path.read_bytes()).hexdigest()
        if necessity_digest != manifest["config_sha256"]:
            raise RuntimeError("generated necessity config digest differs from the reviewed manifest")

        full_history_report, full_history_exit = _run_scan(
            gitleaks_binary,
            repository,
            necessity_config_path,
            historical_log_options,
            proof_workspace / "historical-full.json",
        )
        if full_history_exit != 2:
            raise RuntimeError("historical all-exceptions-removed scan did not expose findings")
        historical_commits = sorted({item["commit"] for item in manifest["findings"]})
        replay_reports = []
        for index, commit in enumerate(historical_commits):
            report, replay_exit = _run_scan(
                gitleaks_binary,
                repository,
                necessity_config_path,
                f"--no-walk {commit}",
                proof_workspace / f"historical-replay-{index:02d}.json",
            )
            if replay_exit != 2:
                raise RuntimeError("per-commit replay did not expose its expected finding")
            replay_reports.append({"commit": commit, "findings": report})
        if oracle.verify_scan_reports(full_history_report, replay_reports, manifest):
            raise RuntimeError("full-history and per-commit replay identities contradict the evidence manifest")

        for index, record in enumerate(manifest["findings"]):
            variant = validator.build_historical_exception_counterfactual_config(
                policy,
                record["rationale"],
            )
            variant_path = proof_workspace / f"historical-single-{index:02d}.toml"
            validator.write_toml_config(variant, variant_path)
            report, single_exit = _run_scan(
                gitleaks_binary,
                repository,
                variant_path,
                f"--no-walk {record['commit']}",
                proof_workspace / f"historical-single-{index:02d}.json",
            )
            if single_exit != 2:
                raise RuntimeError("single-exception scan did not expose its target finding")
            if oracle.verify_single_exception_report(report, record):
                raise RuntimeError("a single-exception counterfactual did not expose exactly its target")

        frozen_full_report, frozen_full_exit = run_frozen_policy_control(
            gitleaks_binary,
            repository,
            frozen_log_options,
            proof_workspace / "legacy-Cfull-frozen.json",
        )
        if frozen_full_exit != 0:
            raise RuntimeError("frozen Cfull policy control is not clean")

        legacy_plan = planner.build_legacy_scan_matrix(
            policy,
            historical_descriptions,
            set(validator.EXPECTED_FIXTURES),
        )
        c0_config_path = _write_variant(
            validator,
            legacy_plan["c0"],
            proof_workspace / "legacy-C0.toml",
        )
        c0_report, _ = _run_scan(
            gitleaks_binary,
            repository,
            c0_config_path,
            frozen_log_options,
            proof_workspace / "legacy-C0.json",
        )
        ci_reports: dict[str, list[dict]] = {}
        for index, description in enumerate(legacy_plan["legacy_descriptions"]):
            config_path = _write_variant(
                validator,
                legacy_plan["single_entry_configs"][description],
                proof_workspace / f"legacy-Ci-{index:02d}.toml",
            )
            report, _ = _run_scan(
                gitleaks_binary,
                repository,
                config_path,
                frozen_log_options,
                proof_workspace / f"legacy-Ci-{index:02d}.json",
            )
            ci_reports[description] = report

        legacy_evaluation = planner.evaluate_legacy_matrix(
            c0_report,
            ci_reports,
            frozen_full_report,
            expected_descriptions=legacy_plan["legacy_descriptions"],
        )
        decision = legacy_evaluation.get("decision")
        if decision not in {"PROVEN", "DISPROVEN", "CONTRADICTED", "UNKNOWN"}:
            raise RuntimeError("legacy allowlist matrix returned an invalid decision")

        classifications = {
            "necessary": len(legacy_evaluation.get("necessary_entries", [])),
            "interchangeable": len(legacy_evaluation.get("interchangeable_entries", [])),
            "redundant": len(legacy_evaluation.get("redundant_entries", [])),
            "ineffective": len(legacy_evaluation.get("ineffective_entries", [])),
        }
        decision_reason = legacy_evaluation.get("decision_reason")
        if not decision_reason:
            decision_reason = {
                "CONTRADICTED": "LEGACY_FINDING_RECONCILIATION_CONFLICT",
                "UNKNOWN": "LEGACY_EVIDENCE_INCOMPLETE_OR_INVALID",
            }.get(decision, "LEGACY_DECISION_UNSPECIFIED")
        return {
            "decision": decision,
            "decision_reason": decision_reason,
            "scanner_version": _EXPECTED_GITLEAKS_VERSION,
            "frozen_ref_count": len(manifest["scan_refs"]),
            "unique_frozen_root_count": frozen_root_count,
            "historical_findings": len(manifest["findings"]),
            "historical_commit_replays": len(replay_reports),
            "historical_single_exception_scans": len(manifest["findings"]),
            "legacy_matrix_scans": 1 + len(ci_reports),
            "legacy_full_policy_control_scans": 1,
            "legacy_full_policy_control_findings": len(frozen_full_report),
            "legacy_control_findings": legacy_evaluation["c0_finding_count"],
            "legacy_minimal_cover_count": legacy_evaluation["minimal_cover_count"],
            "legacy_classification_counts": classifications,
            "legacy_ineffective_entries": legacy_evaluation.get("ineffective_entries", []),
            "legacy_interchangeable_entries": legacy_evaluation.get("interchangeable_entries", []),
            "legacy_redundant_entries": legacy_evaluation.get("redundant_entries", []),
            "proof_scans_excluding_all_refs_cfull": 2 + len(replay_reports) + len(manifest["findings"]) + 1 + len(ci_reports),
            "total_scans_including_all_refs_cfull": 3 + len(replay_reports) + len(manifest["findings"]) + 1 + len(ci_reports),
            "elapsed_seconds": round(time.perf_counter() - started, 2),
        }


def _write_variant(validator: Any, config: dict, path: Path) -> Path:
    validator.write_toml_config(config, path)
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path("."))
    parser.add_argument(
        "--manifest",
        type=Path,
        default=Path("security/evidence/gitleaks-historical-findings.v1.json"),
    )
    parser.add_argument("--baseline-report", type=Path, required=True)
    parser.add_argument("--gitleaks-bin", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = run_proof(
            args.repo,
            args.manifest,
            args.baseline_report,
            args.gitleaks_bin,
        )
    except Exception as exc:
        print(json.dumps({
            "decision": "UNKNOWN",
            "error_type": type(exc).__name__,
        }, sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0 if result.get("decision") == "PROVEN" else 1


if __name__ == "__main__":
    raise SystemExit(main())
