#!/usr/bin/env python3
"""Prove each active legacy Gitleaks regex alternative is independently necessary.

For each alternative, remove only that predicate, scan the exact historical
commit scope, and require a finding on a source line that matches the removed
predicate but none of the remaining alternatives. Raw reports are never
printed or persisted outside the private workspace.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import (  # noqa: E402
    EXPECTED_FIXTURES,
    EXPECTED_LINE_EXCEPTIONS,
    canonical_finding_identity,
    verify_legacy_allowlist_necessity_report,
    write_toml_config,
)

EXPECTED_MULTI_REGEX_ENTRIES = {
    "Synthetic idempotency test values, restricted to exact literals in one historical test file and commit.": 9,
    "Synthetic Vault-proposal idempotency test keys (not credentials); restricted to the exact commit, test file, and two literals.": 2,
    "Synthetic Queue-consumer event and idempotency identifiers in one historical unit-test commit; exact commit, file, and literals only.": 2,
}
EXPECTED_MULTI_REGEX_ALTERNATIVES = 13
EXPECTED_REDUNDANT_REGEX_ALTERNATIVES = {
    ("Synthetic Queue-consumer event and idempotency identifiers in one historical unit-test commit; exact commit, file, and literals only.", 1),
    ("Synthetic Queue-consumer event and idempotency identifiers in one historical unit-test commit; exact commit, file, and literals only.", 2),
}


def _git_object_exists(repo_root: pathlib.Path, revision: str) -> bool:
    result = subprocess.run(
        ["git", "cat-file", "-e", revision],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def _literal_path(path_pattern: str) -> str | None:
    if not isinstance(path_pattern, str) or not path_pattern.startswith("^") or not path_pattern.endswith("$"):
        return None
    body = path_pattern[1:-1]
    literal = re.sub(r"\\([.])", r"\1", body)
    if re.fullmatch(r"[A-Za-z0-9._/-]+", literal) is None:
        return None
    if re.fullmatch(path_pattern, literal) is None:
        return None
    return literal


def _source_lines(repo_root: pathlib.Path, commit: str, path: str) -> list[str] | None:
    result = subprocess.run(
        ["git", "show", f"{commit}:{path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    return result.stdout.splitlines()


def _unique_candidate_line_numbers(
    source_lines: list[str], removed_pattern: str, remaining_patterns: list[str]
) -> set[int]:
    removed = re.compile(removed_pattern)
    remaining = [re.compile(pattern) for pattern in remaining_patterns]
    return {
        line_number
        for line_number, line in enumerate(source_lines, start=1)
        if removed.search(line) and not any(pattern.search(line) for pattern in remaining)
    }


def verify_regex_alternative_necessity_report(
    report: object,
    *,
    commit: str,
    entry: dict,
    removed_pattern: str,
    remaining_patterns: list[str],
    candidate_line_numbers: set[int],
    repo_root: pathlib.Path,
) -> list[str]:
    if not isinstance(report, list) or not report:
        return ["report must contain at least one finding"]
    path = _literal_path(entry["paths"][0])
    rules = entry.get("targetRules")
    if path is None or not isinstance(rules, list) or not rules:
        return ["entry scope is malformed"]
    source_lines = _source_lines(repo_root, commit, path)
    if source_lines is None:
        return ["historical source object is unavailable"]
    removed = re.compile(removed_pattern)
    remaining = [re.compile(pattern) for pattern in remaining_patterns]
    seen = set()
    for finding in report:
        identity = canonical_finding_identity(finding)
        if identity is None:
            return ["finding identity is malformed"]
        finding_commit, finding_path, rule, start_line, _start_col, end_line, _end_col = identity
        if (
            finding_commit != commit
            or finding_path != path
            or rule not in rules
            or start_line != end_line
            or start_line not in candidate_line_numbers
            or start_line > len(source_lines)
        ):
            return ["finding escaped the exact alternative commit/path/rule/line scope"]
        source_line = source_lines[start_line - 1]
        if not removed.search(source_line):
            return ["finding source line does not match the removed regex alternative"]
        if any(pattern.search(source_line) for pattern in remaining):
            return ["finding source line is still covered by a remaining regex alternative"]
        if identity in seen:
            return ["duplicate finding identity"]
        seen.add(identity)
    return []


def run_regex_alternative_necessity_matrix(
    *,
    gitleaks_bin: str,
    config_path: pathlib.Path,
    repo_root: pathlib.Path,
    workspace: pathlib.Path,
) -> tuple[int, list[dict]]:
    try:
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError):
        print("FAIL: regex-alternative policy could not be loaded", file=sys.stderr)
        return 2, []

    allowlists = config.get("allowlists") if isinstance(config, dict) else None
    if not isinstance(allowlists, list):
        print("FAIL: regex-alternative policy inventory is malformed", file=sys.stderr)
        return 2, []

    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy_entries = [
        entry for entry in allowlists
        if isinstance(entry, dict) and entry.get("description") not in excluded
    ]
    multi_entries = {
        entry.get("description"): entry
        for entry in legacy_entries
        if isinstance(entry.get("regexes"), list) and len(entry["regexes"]) > 1
    }
    if set(multi_entries) != set(EXPECTED_MULTI_REGEX_ENTRIES):
        print("FAIL: multi-regex legacy entry inventory changed", file=sys.stderr)
        return 1, []
    if sum(len(entry["regexes"]) for entry in multi_entries.values()) != EXPECTED_MULTI_REGEX_ALTERNATIVES:
        print("FAIL: expected exactly 13 active legacy regex alternatives", file=sys.stderr)
        return 1, []

    plan = []
    for description, expected_count in EXPECTED_MULTI_REGEX_ENTRIES.items():
        entry = multi_entries[description]
        patterns = entry.get("regexes")
        commits = entry.get("commits")
        paths = entry.get("paths")
        if (
            not isinstance(patterns, list)
            or len(patterns) != expected_count
            or not all(isinstance(pattern, str) for pattern in patterns)
            or entry.get("regexTarget") != "line"
            or not isinstance(commits, list)
            or len(commits) != 1
            or not isinstance(paths, list)
            or len(paths) != 1
            or entry.get("targetRules") != ["generic-api-key"]
        ):
            print("FAIL: a multi-regex legacy entry does not match its pinned structure", file=sys.stderr)
            return 1, []
        path = _literal_path(paths[0])
        if path is None:
            print("FAIL: a multi-regex legacy path is not a literal anchored path", file=sys.stderr)
            return 1, []
        commit = commits[0]
        if not _git_object_exists(repo_root, commit) or not _git_object_exists(repo_root, f"{commit}^"):
            print("FAIL: a multi-regex legacy Git object is unavailable", file=sys.stderr)
            return 1, []
        source_lines = _source_lines(repo_root, commit, path)
        if source_lines is None:
            print("FAIL: a multi-regex legacy source object is unavailable", file=sys.stderr)
            return 1, []
        for alternative_index, removed_pattern in enumerate(patterns):
            remaining = patterns[:alternative_index] + patterns[alternative_index + 1:]
            candidates = _unique_candidate_line_numbers(source_lines, removed_pattern, remaining)
            plan.append({
                "description": description,
                "entry": entry,
                "path": path,
                "commit": commit,
                "alternative_index": alternative_index,
                "removed_pattern": removed_pattern,
                "remaining_patterns": remaining,
                "candidate_line_numbers": candidates,
            })

    workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
    evidence: list[dict] = []
    redundant_count = 0
    total = len(plan)
    for scan_index, item in enumerate(plan, start=1):
        description = item["description"]
        alternative_index = item["alternative_index"]
        suffix = hashlib.sha256(f"{description}:{alternative_index}".encode("utf-8")).hexdigest()[:16]
        reduced = copy.deepcopy(config)
        matches = [
            candidate for candidate in reduced["allowlists"]
            if isinstance(candidate, dict) and candidate.get("description") == description
        ]
        if len(matches) != 1:
            print("FAIL: exact multi-regex entry could not be isolated", file=sys.stderr)
            return 1, []
        matches[0]["regexes"] = item["remaining_patterns"]
        diagnostic_config = workspace / f"config-{suffix}.toml"
        try:
            write_toml_config(reduced, diagnostic_config)
        except (OSError, ValueError):
            print("FAIL: reduced regex-alternative config could not be written", file=sys.stderr)
            return 2, []

        report_path = workspace / f"report-{suffix}.json"
        command = [
            gitleaks_bin, "git",
            "--config", str(diagnostic_config),
            "--redact",
            "--exit-code", "2",
            "--report-format", "json",
            "--report-path", str(report_path),
            f"--log-opts={item['commit']}^..{item['commit']} -- {item['path']}",
            ".",
        ]
        try:
            result = subprocess.run(
                command, cwd=repo_root, capture_output=True, text=True, check=False
            )
        except OSError:
            print("FAIL: Gitleaks could not execute a regex-alternative scan", file=sys.stderr)
            return 2, []
        if not report_path.is_file():
            print(f"FAIL: regex-alternative scan {scan_index}/{total} produced no report", file=sys.stderr)
            return 1, []
        try:
            with report_path.open("r", encoding="utf-8") as handle:
                report = json.load(handle)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            print("FAIL: regex-alternative report is invalid", file=sys.stderr)
            return 1, []

        if not item["candidate_line_numbers"]:
            if result.returncode == 0 and report == []:
                redundant_count += 1
                evidence.append({
                    "entry_id": suffix,
                    "alternative_index": alternative_index + 1,
                    "commit": item["commit"],
                    "candidate_line_count": 0,
                    "finding_count": 0,
                    "status": "REDUNDANT",
                    "findings": [],
                })
                print(
                    f"LEGACY_REGEX_ALTERNATIVE_REDUNDANT {scan_index}/{total} "
                    f"entry={suffix} alternative={alternative_index + 1} scanner_exit=0",
                    file=sys.stderr,
                )
                continue
            print(
                f"FAIL: regex-alternative scan {scan_index}/{total} has no independent source-line witness "
                f"but scanner exit={result.returncode}",
                file=sys.stderr,
            )
            return 1, []
        if result.returncode != 2 or not report:
            print(
                f"FAIL: regex-alternative scan {scan_index}/{total} expected scoped finding(s); "
                f"scanner exit={result.returncode}",
                file=sys.stderr,
            )
            return 1, []

        isolated_entry = copy.deepcopy(item["entry"])
        isolated_entry["regexes"] = [item["removed_pattern"]]
        errors = verify_legacy_allowlist_necessity_report(
            report, commit=item["commit"], entry=isolated_entry, repo_root=repo_root
        )
        if errors:
            print(f"FAIL: regex-alternative scan {scan_index}/{total}: {errors[0]}", file=sys.stderr)
            return 1, []
        errors = verify_regex_alternative_necessity_report(
            report,
            commit=item["commit"],
            entry=item["entry"],
            removed_pattern=item["removed_pattern"],
            remaining_patterns=item["remaining_patterns"],
            candidate_line_numbers=item["candidate_line_numbers"],
            repo_root=repo_root,
        )
        if errors:
            print(f"FAIL: regex-alternative scan {scan_index}/{total}: {errors[0]}", file=sys.stderr)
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
            "alternative_index": alternative_index + 1,
            "status": "NECESSARY",
            "commit": item["commit"],
            "candidate_line_count": len(item["candidate_line_numbers"]),
            "finding_count": len(identities),
            "findings": identities,
        })
        print(
            f"LEGACY_REGEX_ALTERNATIVE_CAUSAL_PASS {scan_index}/{total} "
            f"entry={suffix} alternative={alternative_index + 1} "
            f"commit={item['commit']} findings={len(identities)}"
        )

    manifest_path = workspace / "regex-alternative-causal-necessity-evidence.json"
    temporary_path = workspace / ".regex-alternative-causal-necessity-evidence.tmp"
    try:
        temporary_path.write_text(
            json.dumps(evidence, sort_keys=True, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
        temporary_path.replace(manifest_path)
    except OSError:
        print("FAIL: regex-alternative evidence could not be persisted", file=sys.stderr)
        return 2, []
    if redundant_count:
        print(
            f"LEGACY_REGEX_PREDICATE_NECESSITY: REDUNDANT alternatives={redundant_count} "
            f"total={total}; retire exact redundant predicates before claiming PASS",
            file=sys.stderr,
        )
        return 1, evidence
    return 0, evidence


def main() -> int:
    parser = argparse.ArgumentParser(description="Run independent legacy Gitleaks regex-alternative necessity scans.")
    parser.add_argument("--gitleaks-bin", required=True)
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--workspace", required=True)
    args = parser.parse_args()
    status, evidence = run_regex_alternative_necessity_matrix(
        gitleaks_bin=args.gitleaks_bin,
        config_path=pathlib.Path(args.config).resolve(),
        repo_root=pathlib.Path(args.repo_root).resolve(),
        workspace=pathlib.Path(args.workspace).resolve(),
    )
    if status == 0:
        entries = len({item["entry_id"] for item in evidence})
        alternatives = len(evidence)
        scans = len(evidence)
        print(
            f"LEGACY_REGEX_PREDICATE_NECESSITY: PASS "
            f"entries={entries} alternatives={alternatives} commit_scopes={scans}"
        )
    return status


if __name__ == "__main__":
    raise SystemExit(main())
