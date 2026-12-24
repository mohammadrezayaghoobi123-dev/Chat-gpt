#!/usr/bin/env python3
"""Prove each individual predicate in every multi-regex legacy Gitleaks entry."""
from __future__ import annotations

import argparse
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
    build_isolated_legacy_regex_necessity_config,
    canonical_finding_identity,
    verify_legacy_allowlist_necessity_report,
    write_toml_config,
)


def run_regex_necessity_matrix(
    *, gitleaks_bin: str, config_path: pathlib.Path,
    repo_root: pathlib.Path, workspace: pathlib.Path,
) -> tuple[int, list[dict]]:
    try:
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError):
        print("FAIL: legacy regex necessity policy could not be loaded", file=sys.stderr)
        return 2, []

    allowlists = config.get("allowlists") if isinstance(config, dict) else None
    if not isinstance(allowlists, list) or len(allowlists) != 50:
        print("FAIL: legacy regex necessity policy inventory is malformed", file=sys.stderr)
        return 1, []
    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy = [
        entry for entry in allowlists
        if isinstance(entry, dict) and entry.get("description") not in excluded
    ]
    multi = [
        entry for entry in legacy
        if isinstance(entry.get("regexes"), list) and len(entry["regexes"]) > 1
    ]
    expected_inventory = {
        "Synthetic idempotency test values, restricted to exact literals in one historical test file and commit.": 9,
        "Synthetic Vault-proposal idempotency test keys (not credentials); restricted to the exact commit, test file, and two literals.": 2,
        "Synthetic Queue-consumer event and idempotency identifiers in one historical unit-test commit; exact commit, file, and literals only.": 2,
    }
    observed_inventory = {entry.get("description"): len(entry["regexes"]) for entry in multi}
    if (
        len(legacy) != 14
        or observed_inventory != expected_inventory
        or any(len(entry.get("commits", [])) != 1 for entry in multi)
    ):
        print("FAIL: multi-regex legacy predicate or commit-scope inventory changed", file=sys.stderr)
        return 1, []
    total = sum(len(entry["regexes"]) * len(entry.get("commits", [])) for entry in multi)
    if total != 13:
        print("FAIL: expected exactly 13 pinned legacy regex predicates", file=sys.stderr)
        return 1, []

    workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
    evidence: list[dict] = []
    scan_index = 0
    for entry in multi:
        description = entry["description"]
        entry_id = hashlib.sha256(description.encode("utf-8")).hexdigest()[:16]
        original_patterns = list(entry["regexes"])
        if len(set(original_patterns)) != len(original_patterns):
            print("FAIL: duplicate predicates make deterministic retirement ambiguous", file=sys.stderr)
            return 1, []
        for original_index, pattern in enumerate(original_patterns):
            current_entry = next(
                item for item in config["allowlists"]
                if item.get("description") == description
            )
            current_patterns = current_entry.get("regexes")
            if not isinstance(current_patterns, list) or pattern not in current_patterns:
                print("FAIL: legacy regex necessity state lost a pinned predicate", file=sys.stderr)
                return 1, []
            current_index = current_patterns.index(pattern)
            last_predicate = len(current_patterns) == 1
            try:
                # Run only the target allowlist (or no allowlists for its final
                # predicate). Other legacy entries must not mask this finding.
                reduced = build_isolated_legacy_regex_necessity_config(
                    config, description, None if last_predicate else current_index
                )
                suffix = f"{entry_id}-{original_index:02d}"
                diagnostic_config = workspace / f"config-{suffix}.toml"
                write_toml_config(reduced, diagnostic_config)
            except (OSError, ValueError):
                print("FAIL: one legacy regex predicate could not be isolated", file=sys.stderr)
                return 1, []
            # The diagnostic config contains only this entry's remaining
            # predicates, so another allowlist cannot mask its source finding.
            expected_entry = {**entry, "regexes": [pattern]}
            for commit in entry["commits"]:
                scan_index += 1
                parent = subprocess.run(
                    ["git", "rev-parse", "--verify", f"{commit}^"],
                    cwd=repo_root, capture_output=True, text=True, check=False,
                )
                if parent.returncode != 0:
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: pinned parent unavailable", file=sys.stderr)
                    return 1, []
                report_path = workspace / f"report-{suffix}-{scan_index}.json"
                command = [
                    gitleaks_bin, "git",
                    "--config", str(diagnostic_config),
                    "--redact", "--exit-code", "2",
                    "--report-format", "json", "--report-path", str(report_path),
                    f"--log-opts={commit}^..{commit}", ".",
                ]
                try:
                    result = subprocess.run(
                        command, cwd=repo_root, capture_output=True, text=True, check=False
                    )
                except OSError:
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: scanner unavailable", file=sys.stderr)
                    return 2, []
                if result.returncode not in {0, 2} or not report_path.is_file():
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: scanner execution or report failure", file=sys.stderr)
                    return 1, []
                try:
                    with report_path.open("r", encoding="utf-8") as handle:
                        report = json.load(handle)
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: report invalid", file=sys.stderr)
                    return 1, []
                if not isinstance(report, list):
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: report is not a JSON array", file=sys.stderr)
                    return 1, []
                if result.returncode == 0:
                    if report:
                        print(f"FAIL: legacy regex scan {scan_index}/{total}: clean exit returned non-empty findings", file=sys.stderr)
                        return 1, []
                    if last_predicate:
                        print(
                            f"FAIL: legacy regex scan {scan_index}/{total}: removing the final predicate "
                            "did not reproduce the entry-level finding",
                            file=sys.stderr,
                        )
                        return 1, []
                    evidence.append({
                        "entry_id": entry_id, "regex_index": original_index,
                        "commit": commit, "status": "REDUNDANT", "finding_count": 0,
                        "findings": [],
                    })
                    print(
                        f"LEGACY_REGEX_PREDICATE_REDUNDANT {scan_index}/{total} "
                        f"entry={entry_id} predicate={original_index + 1}"
                    )
                    current_entry["regexes"] = [
                        value for value in current_patterns if value != pattern
                    ]
                    continue
                if not report:
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: finding exit returned an empty report", file=sys.stderr)
                    return 1, []
                errors = verify_legacy_allowlist_necessity_report(
                    report, commit=commit, entry=expected_entry, repo_root=repo_root
                )
                if errors:
                    print(f"FAIL: legacy regex scan {scan_index}/{total}: {errors[0]}", file=sys.stderr)
                    return 1, []
                identities = []
                for finding in report:
                    identity = canonical_finding_identity(finding)
                    if identity is None:
                        print("FAIL: legacy regex report has malformed finding identity", file=sys.stderr)
                        return 1, []
                    identities.append({
                        "Commit": identity[0], "File": identity[1], "RuleID": identity[2],
                        "StartLine": identity[3], "StartColumn": identity[4],
                        "EndLine": identity[5], "EndColumn": identity[6],
                    })
                evidence.append({
                    "entry_id": entry_id, "regex_index": original_index,
                    "commit": commit, "status": "NECESSARY", "finding_count": len(identities),
                    "findings": identities,
                })
                print(
                    f"LEGACY_REGEX_PREDICATE_PASS {scan_index}/{total} "
                    f"entry={entry_id} predicate={original_index + 1} findings={len(identities)}"
                )
                for item in identities:
                    print(
                        "LEGACY_REGEX_PREDICATE_FINDING "
                        f"entry={entry_id} predicate={original_index + 1} "
                        f"commit={item['Commit']} path={item['File']} rule={item['RuleID']} "
                        f"start={item['StartLine']}:{item['StartColumn']} "
                        f"end={item['EndLine']}:{item['EndColumn']}"
                    )

    evidence_path = workspace / "legacy-regex-predicate-necessity-evidence.json"
    temporary_path = workspace / ".legacy-regex-predicate-necessity-evidence.tmp"
    try:
        temporary_path.write_text(
            json.dumps(evidence, sort_keys=True, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
        temporary_path.replace(evidence_path)
    except OSError:
        print("FAIL: legacy regex predicate evidence could not be persisted", file=sys.stderr)
        return 2, []
    redundant = sum(item.get("status") == "REDUNDANT" for item in evidence)
    if redundant:
        print(
            f"FAIL: {redundant}/{len(evidence)} legacy regex predicates are redundant "
            "within the isolated target allowlist; review and retire exact redundant predicates before PASS.",
            file=sys.stderr,
        )
        return 1, evidence
    return 0, evidence


def main() -> int:
    parser = argparse.ArgumentParser(description="Prove necessity of each legacy Gitleaks regex predicate.")
    parser.add_argument("--gitleaks-bin", required=True)
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--workspace", required=True)
    args = parser.parse_args()
    status, evidence = run_regex_necessity_matrix(
        gitleaks_bin=args.gitleaks_bin,
        config_path=pathlib.Path(args.config).resolve(),
        repo_root=pathlib.Path(args.repo_root).resolve(),
        workspace=pathlib.Path(args.workspace).resolve(),
    )
    if status == 0:
        print(f"LEGACY_REGEX_PREDICATE_NECESSITY: PASS predicates={len(evidence)}")
    elif evidence and any(item.get("status") == "REDUNDANT" for item in evidence):
        redundant = sum(item.get("status") == "REDUNDANT" for item in evidence)
        print(f"LEGACY_REGEX_PREDICATE_NECESSITY: FAIL predicates={len(evidence)} redundant={redundant}")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
