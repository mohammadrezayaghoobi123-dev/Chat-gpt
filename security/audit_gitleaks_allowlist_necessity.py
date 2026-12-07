#!/usr/bin/env python3
"""Prove each repository Gitleaks allowlist suppresses a real, exactly scoped finding.

Each iteration removes exactly one allowlist from a temporary TOML copy and scans
only that entry's exact commit(s), using Git's --no-walk option. The independent
full-history scan remains a separate CI gate. Reports remain temporary and private.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / ".gitleaks.toml"
BINARY = Path(os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks"))


def split_allowlist_blocks(source):
    lines = source.splitlines(keepends=True)
    starts = [i for i, line in enumerate(lines) if line.strip() == "[[allowlists]]"]
    if not starts:
        raise ValueError("configuration contains no [[allowlists]] blocks")
    prefix = "".join(lines[:starts[0]])
    blocks = []
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(lines)
        blocks.append("".join(lines[start:end]))
    return prefix, blocks


def finding_matches_entry(finding, entry):
    rules = entry.get("targetRules", [])
    commits = entry.get("commits", [])
    paths = entry.get("paths", [])
    if finding.get("RuleID") not in rules:
        return False
    if finding.get("Commit") not in commits:
        return False
    file_path = finding.get("File", "").replace("\\", "/")
    if not any(re.search(pattern, file_path) for pattern in paths):
        return False
    target = entry.get("regexTarget")
    if target is None:
        return True
    candidate = finding.get("Match" if target == "line" else "Secret", "")
    if not isinstance(candidate, str) or not candidate:
        return False
    return any(re.search(pattern, candidate) for pattern in entry.get("regexes", []))


def run_scan(config_path, report_path, commits):
    # Gitleaks forwards --log-opts to `git log`. --no-walk makes this a
    # targeted commit-diff audit instead of rescanning all ancestors/history.
    if not commits or not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in commits):
        raise ValueError("allowlist commits must be non-empty full lowercase Git SHAs")
    log_opts = "--no-walk " + " ".join(commits)
    result = subprocess.run(
        [
            str(BINARY), "git", "--config", str(config_path),
            "--log-opts", log_opts,
            "--report-format", "json", "--report-path", str(report_path),
            "--exit-code", "2", "--no-banner", ".",
        ],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if result.returncode not in (0, 2):
        raise RuntimeError(f"Gitleaks returned unexpected exit code {result.returncode}")
    if not report_path.exists():
        if result.returncode == 0:
            return []
        raise RuntimeError("Gitleaks reported findings but did not create a JSON report")
    try:
        findings = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"cannot parse Gitleaks report: {exc}") from exc
    if not isinstance(findings, list):
        raise RuntimeError("Gitleaks report must be a JSON array")
    if result.returncode == 0 and findings:
        raise RuntimeError("Gitleaks returned success with a non-empty findings report")
    if result.returncode == 2 and not findings:
        raise RuntimeError("Gitleaks returned findings exit code with an empty report")
    return findings


def main():
    if not BINARY.is_file() or not os.access(BINARY, os.X_OK):
        print(f"FAIL: executable Gitleaks binary not found: {BINARY}", file=sys.stderr)
        return 2
    try:
        source = CONFIG.read_text(encoding="utf-8")
        document = tomllib.loads(source)
        prefix, blocks = split_allowlist_blocks(source)
    except (OSError, tomllib.TOMLDecodeError, ValueError) as exc:
        print(f"FAIL: cannot load allowlist configuration: {exc}", file=sys.stderr)
        return 2

    entries = document.get("allowlists")
    if not isinstance(entries, list) or len(entries) != len(blocks):
        print("FAIL: parsed allowlist count does not match source block count", file=sys.stderr)
        return 2

    failures = []
    with tempfile.TemporaryDirectory(prefix="gitleaks-allowlist-audit-") as temp:
        temp_dir = Path(temp)
        for index, (entry, _) in enumerate(zip(entries, blocks)):
            config_path = temp_dir / f"without-{index:02d}.toml"
            report_path = temp_dir / f"finding-{index:02d}.json"
            config_path.write_text(
                prefix + "".join(block for block_index, block in enumerate(blocks) if block_index != index),
                encoding="utf-8",
            )
            commits = entry.get("commits")
            if not isinstance(commits, list) or not commits:
                failures.append(f"allowlists[{index}] has no commit targets")
                continue
            missing_commits = [
                sha for sha in commits
                if subprocess.run(
                    ["git", "cat-file", "-e", f"{sha}^{{commit}}"],
                    cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    check=False,
                ).returncode != 0
            ]
            if missing_commits:
                failures.append(
                    f"allowlists[{index}] references {len(missing_commits)} commit(s) absent from the checkout"
                )
                continue
            findings = run_scan(config_path, report_path, commits)
            if not findings:
                failures.append(f"allowlists[{index}] is not proven necessary: removal produced no finding")
                continue
            mismatches = [finding for finding in findings if not finding_matches_entry(finding, entry)]
            if mismatches:
                failures.append(
                    f"allowlists[{index}] removal exposed {len(mismatches)} finding(s) outside its declared scope"
                )
                continue
            print(f"PASS: allowlists[{index}] is necessary; {len(findings)} finding(s) match its exact scope")

    if failures:
        for failure in failures:
            print(f"FAIL: {failure}", file=sys.stderr)
        print(f"FAIL: {len(failures)} of {len(entries)} allowlists failed necessity review", file=sys.stderr)
        return 1
    print(f"PASS: all {len(entries)} allowlists independently suppress necessary, exactly scoped findings")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
