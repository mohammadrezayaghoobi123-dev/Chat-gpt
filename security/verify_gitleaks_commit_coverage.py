#!/usr/bin/env python3
"""Verify Gitleaks' reported history count against scannable non-merge commits."""

from __future__ import annotations

import argparse
import pathlib
import re
import subprocess
import sys


_COMMIT_MARKER = re.compile(rb"COMMIT:(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_NUMSTAT = re.compile(rb"\n?([0-9]+|-)\t([0-9]+|-)\t")
_SCANNED_COUNT = re.compile(r"([0-9]+) commits scanned\.", re.MULTILINE)


class CoverageError(RuntimeError):
    pass


def expected_gitleaks_non_merge_commits(repository: pathlib.Path) -> int:
    try:
        result = subprocess.run(
            [
                "git", "log", "--all", "--no-merges",
                "--format=COMMIT:%H", "--numstat", "-z",
            ],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=120,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CoverageError("Git history enumeration failed") from exc
    if result.returncode != 0:
        raise CoverageError("Git history enumeration returned a non-zero exit")

    tokens = result.stdout.split(b"\0")
    current_commit = False
    current_has_scannable_diff = False
    scannable_commits = 0
    marker_count = 0
    rename_paths_remaining = 0
    for token in tokens:
        if _COMMIT_MARKER.fullmatch(token):
            if rename_paths_remaining:
                raise CoverageError("Git returned an incomplete rename/copy numstat record")
            if current_commit and current_has_scannable_diff:
                scannable_commits += 1
            current_commit = True
            current_has_scannable_diff = False
            marker_count += 1
        elif token:
            if rename_paths_remaining:
                rename_paths_remaining -= 1
                continue
            if not current_commit:
                raise CoverageError("Git returned numstat data outside a commit record")
            match = _NUMSTAT.match(token)
            if match is None:
                raise CoverageError("Git returned an unrecognized numstat record")
            path_field = token[match.end():]
            if not path_field:
                # With -z, Git emits the old and new names as separate tokens
                # after an empty path field for rename/copy records.
                rename_paths_remaining = 2
            additions = match.group(1)
            # Gitleaks counts text additions and binary diffs; deletion-only
            # and empty commits have no added content to scan.
            if additions == b"-" or int(additions) > 0:
                current_has_scannable_diff = True

    if rename_paths_remaining:
        raise CoverageError("Git returned an incomplete rename/copy numstat record")
    if current_commit and current_has_scannable_diff:
        scannable_commits += 1
    if marker_count == 0:
        raise CoverageError("Git returned no reachable non-merge commits")
    return scannable_commits


def verify_coverage(repository: pathlib.Path, scan_log: pathlib.Path) -> tuple[int, int]:
    try:
        log_text = scan_log.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise CoverageError("Gitleaks scan log is unavailable or invalid") from exc
    matches = _SCANNED_COUNT.findall(log_text)
    if len(matches) != 1:
        raise CoverageError("Gitleaks log must contain exactly one commit-scan count")
    observed = int(matches[0])
    if observed < 1:
        raise CoverageError("Gitleaks reported zero commits scanned")
    expected = expected_gitleaks_non_merge_commits(repository)
    if observed != expected:
        raise CoverageError(
            f"Gitleaks commit coverage mismatch: expected {expected} scannable non-merge commits, observed {observed}"
        )
    return expected, observed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=pathlib.Path, required=True)
    parser.add_argument("--scan-log", type=pathlib.Path, required=True)
    args = parser.parse_args()
    try:
        expected, observed = verify_coverage(args.repository, args.scan_log)
    except CoverageError as exc:
        print(f"GITLEAKS_COVERAGE_FAIL: {exc}", file=sys.stderr)
        return 1
    print(
        "GITLEAKS_COMMIT_COVERAGE "
        f"status=complete expected_scannable_non_merge={expected} observed={observed}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
