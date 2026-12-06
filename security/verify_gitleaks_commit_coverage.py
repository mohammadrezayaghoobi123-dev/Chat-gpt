#!/usr/bin/env python3
"""Verify Gitleaks' reported history count against non-merge file-change fragments."""

from __future__ import annotations

import argparse
import pathlib
import re
import subprocess
import sys


_COMMIT_MARKER = re.compile(rb"COMMIT:(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_STATUS = re.compile(rb"(?:[ACDMRTUXB]|[RC][0-9]{1,3})\Z")
_SCANNED_COUNT = re.compile(r"([0-9]+) commits scanned\.", re.MULTILINE)


class CoverageError(RuntimeError):
    pass


def expected_gitleaks_non_merge_commits(repository: pathlib.Path) -> int:
    try:
        result = subprocess.run(
            [
                "git", "log", "--all", "--no-merges",
                "--format=COMMIT:%H", "--name-status", "-z",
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
    current_has_fragment = False
    scannable_commits = 0
    marker_count = 0
    paths_remaining = 0
    for token in tokens:
        if _COMMIT_MARKER.fullmatch(token):
            if paths_remaining:
                raise CoverageError("Git returned an incomplete rename/copy status record")
            if current_commit and current_has_fragment:
                scannable_commits += 1
            current_commit = True
            current_has_fragment = False
            marker_count += 1
        elif token:
            if paths_remaining:
                paths_remaining -= 1
                continue
            if not current_commit:
                raise CoverageError("Git returned status data outside a commit record")
            status = token.lstrip(b"\n")
            if _STATUS.fullmatch(status) is None:
                raise CoverageError("Git returned an unrecognized name-status record")
            paths_remaining = 2 if status.startswith((b"R", b"C")) else 1
            # Gitleaks skips whole-file deletions, but it yields fragments for
            # other text changes, including deletion-only edits to a retained file.
            if status != b"D":
                current_has_fragment = True

    if paths_remaining:
        raise CoverageError("Git returned an incomplete rename/copy status record")
    if current_commit and current_has_fragment:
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
