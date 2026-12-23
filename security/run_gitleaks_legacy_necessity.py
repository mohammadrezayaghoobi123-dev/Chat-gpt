#!/usr/bin/env python3
"""Causally test every trusted legacy Gitleaks allowlist commit scope.

Each run removes exactly one legacy entry, scans one commit from that entry's
pinned commit list, and requires one or more findings confined to the entry's
rule/path scope. Raw reports remain private and are never printed.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import pathlib
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import (  # noqa: E402
    EXPECTED_FIXTURES,
    EXPECTED_LINE_EXCEPTIONS,
    build_single_legacy_allowlist_necessity_config,
    canonical_finding_identity,
    verify_legacy_allowlist_necessity_report,
    write_toml_config,
)


def _git_object_exists(repo_root: pathlib.Path, revision: str) -> bool:
    result = subprocess.run(
        ["git", "cat-file", "-e", revision],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def run_legacy_necessity_matrix(
    *, gitleaks_bin: str, config_path: pathlib.Path,
    repo_root: pathlib.Path, workspace: pathlib.Path,
) -> tuple[int, list[dict]]:
    try:
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError):
        print("FAIL: legacy necessity policy could not be loaded", file=sys.stderr)
        return 2, []

    allowlists = config.get("allowlists") if isinstance(config, dict) else None
    if not isinstance(allowlists, list):
        print("FAIL: legacy necessity policy inventory is malformed", file=sys.stderr)
        return 2, []

    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy_entries = [
        entry for entry in allowlists
        if isinstance(entry, dict) and entry.get("description") not in excluded
    ]
    if len(legacy_entries) != 14:
        print("FAIL: expected exactly 14 active trusted legacy allowlist entries", file=sys.stderr)
        return 1, []

    total_scans = sum(
        len(entry.get("commits", []))
        for entry in legacy_entries
        if isinstance(entry.get("commits"), list)
    )
    if total_scans < len(legacy_entries):
        print("FAIL: one or more legacy entries have no pinned commit scope", file=sys.stderr)
        return 1, []

    workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
    evidence: list[dict] = []
    scan_index = 0

    for entry_index, entry in enumerate(legacy_entries, start=1):
        description = entry.get("description")
        if not isinstance(description, str):
            print(f"FAIL: legacy entry {entry_index}/{len(legacy_entries)} has no description", file=sys.stderr)
            return 1, []
        try:
            reduced = build_single_legacy_allowlist_necessity_config(config, description)
            suffix = hashlib.sha256(description.encode("utf-8")).hexdigest()[:16]
            diagnostic_config = workspace / f"config-{suffix}.toml"
            write_toml_config(reduced, diagnostic_config)
        except (OSError, ValueError):
            print(f"FAIL: legacy entry {entry_index}/{len(legacy_entries)} could not be isolated", file=sys.stderr)
            return 1, []

        for commit in entry["commits"]:
            scan_index += 1
            if not _git_object_exists(repo_root, commit) or not _git_object_exists(repo_root, f"{commit}^"):
                print(f"FAIL: legacy scan {scan_index}/{total_scans}: pinned Git object unavailable", file=sys.stderr)
                return 1, []

            report_path = workspace / f"report-{suffix}-{scan_index}.json"
            command = [
                gitleaks_bin, "git",
                "--config", str(diagnostic_config),
                "--redact",
                "--exit-code", "2",
                "--report-format", "json",
                "--report-path", str(report_path),
                f"--log-opts={commit}^..{commit}",
                ".",
            ]
            try:
                result = subprocess.run(
                    command, cwd=repo_root, capture_output=True, text=True, check=False
                )
            except OSError:
                print(f"FAIL: legacy scan {scan_index}/{total_scans}: Gitleaks could not be executed", file=sys.stderr)
                return 2, []

            if result.returncode != 2 or not report_path.is_file():
                print(
                    f"FAIL: legacy scan {scan_index}/{total_scans}: expected scoped finding(s); scanner exit={result.returncode}",
                    file=sys.stderr,
                )
                return 1, []

            try:
                with report_path.open("r", encoding="utf-8") as handle:
                    report = json.load(handle)
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                print(f"FAIL: legacy scan {scan_index}/{total_scans}: report is invalid", file=sys.stderr)
                return 1, []

            errors = verify_legacy_allowlist_necessity_report(
                report, commit=commit, entry=entry, repo_root=repo_root
            )
            if errors:
                print(f"FAIL: legacy scan {scan_index}/{total_scans}: {errors[0]}", file=sys.stderr)
                return 1, []

            identities = []
            for finding in report:
                identity = canonical_finding_identity(finding)
                assert identity is not None
                identities.append({
                    "Commit": identity[0],
                    "File": identity[1],
                    "RuleID": identity[2],
                    "StartLine": identity[3],
                    "StartColumn": identity[4],
                    "EndLine": identity[5],
                    "EndColumn": identity[6],
                })
            evidence.append({
                "entry_id": suffix,
                "commit": commit,
                "finding_count": len(identities),
                "findings": identities,
            })
            print(
                f"LEGACY_ENTRY_CAUSAL_PASS {scan_index}/{total_scans} "
                f"entry={suffix} commit={commit} findings={len(identities)}"
            )

    manifest_path = workspace / "legacy-causal-necessity-evidence.json"
    temporary_path = workspace / ".legacy-causal-necessity-evidence.tmp"
    try:
        temporary_path.write_text(
            json.dumps(evidence, sort_keys=True, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
        temporary_path.replace(manifest_path)
    except OSError:
        print("FAIL: legacy causal necessity evidence could not be persisted", file=sys.stderr)
        return 2, []

    return 0, evidence


def main() -> int:
    parser = argparse.ArgumentParser(description="Run claim-derived legacy Gitleaks allowlist necessity scans.")
    parser.add_argument("--gitleaks-bin", required=True)
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--workspace", required=True)
    args = parser.parse_args()
    status, evidence = run_legacy_necessity_matrix(
        gitleaks_bin=args.gitleaks_bin,
        config_path=pathlib.Path(args.config).resolve(),
        repo_root=pathlib.Path(args.repo_root).resolve(),
        workspace=pathlib.Path(args.workspace).resolve(),
    )
    if status == 0:
        entries = len({item["entry_id"] for item in evidence})
        scans = len(evidence)
        print(f"LEGACY_ALLOWLIST_ENTRY_NECESSITY: PASS entries={entries} commit_scopes={scans}")
        print("LEGACY_REGEX_PREDICATE_NECESSITY: UNKNOWN")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
