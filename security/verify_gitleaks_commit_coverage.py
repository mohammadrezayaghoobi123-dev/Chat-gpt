#!/usr/bin/env python3
"""Verify Gitleaks' reported history count against non-merge added fragments."""

from __future__ import annotations

import argparse
import pathlib
import re
import subprocess
import sys


_COMMIT_MARKER = re.compile(rb"COMMIT:(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_NUMSTAT = re.compile(rb"\n?(-|[0-9]+)\t(-|[0-9]+)\t")
_MAX_SCAN_LOG_CHARACTERS = 1_048_576
_SCAN_COUNT_MARKER = " commits scanned."


class CoverageError(RuntimeError):
    pass


def _git_output(repository: pathlib.Path, *args: str, timeout: int = 120) -> bytes:
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CoverageError("Git history enumeration failed") from exc
    if result.returncode != 0:
        raise CoverageError("Git history enumeration returned a non-zero exit")
    return result.stdout


def _deleted_paths_by_commit(repository: pathlib.Path) -> set[tuple[bytes, bytes]]:
    """Collect whole-file deletions in one NUL-delimited Git traversal."""
    raw = _git_output(
        repository, "log", "--all", "--no-merges", "--no-renames",
        "--diff-filter=D", "--format=COMMIT:%H", "--name-status", "-z",
    )
    tokens = raw.split(b"\0")
    deleted_paths: set[tuple[bytes, bytes]] = set()
    current_commit: bytes | None = None
    index = 0

    while index < len(tokens):
        token = tokens[index]
        index += 1
        if not token:
            continue

        # Git may keep the pretty-format record separator as a newline while
        # NUL-delimiting path records. Accept a commit header and its first
        # status record in the same token, as well as separate tokens.
        token = token.lstrip(b"\r\n")
        marker = re.match(rb"COMMIT:([0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])", token)
        if marker is not None:
            current_commit = marker.group(1)
            token = token[marker.end():].lstrip(b"\r\n")
            if not token:
                continue
        elif token.startswith(b"COMMIT:"):
            raise CoverageError("Git returned an invalid deletion commit marker")

        if token.startswith(b"D\t"):
            path = token[2:]
        elif token == b"D":
            if index >= len(tokens):
                raise CoverageError("Git returned a deletion record without a path")
            path = tokens[index]
            index += 1
        else:
            raise CoverageError("Git returned an invalid whole-file deletion inventory")

        if current_commit is None or not path:
            raise CoverageError("Git returned an invalid whole-file deletion path")
        deleted_paths.add((current_commit, path))

    return deleted_paths


def expected_gitleaks_non_merge_commits(repository: pathlib.Path) -> int:
    # Disable rename detection so every numstat record has one unambiguous
    # destination path. Gitleaks scans additions, not pure deletions or
    # mode-only changes; binary additions are eligible only when archives.
    raw = _git_output(
        repository, "log", "--all", "--no-merges", "--no-renames",
        "--format=COMMIT:%H", "--numstat", "-z",
    )
    deleted_paths = _deleted_paths_by_commit(repository)
    tokens = raw.split(b"\0")
    current_commit: bytes | None = None
    current_has_fragment = False
    scannable_commits = 0
    marker_count = 0
    index = 0

    while index < len(tokens):
        token = tokens[index]
        index += 1
        if _COMMIT_MARKER.fullmatch(token):
            if current_commit is not None and current_has_fragment:
                scannable_commits += 1
            current_commit = token.removeprefix(b"COMMIT:")
            current_has_fragment = False
            marker_count += 1
            continue
        if not token:
            continue
        if current_commit is None:
            raise CoverageError("Git returned numstat data outside a commit record")
        match = _NUMSTAT.match(token)
        if match is None:
            raise CoverageError("Git returned an unrecognized numstat record")
        additions, deletions = match.group(1), match.group(2)
        path_field = token[match.end():]

        if additions == b"-" and deletions == b"-":
            # Gitleaks 8.30.1 defaults max-archive-depth to zero. Binary
            # fragments are therefore excluded, including archive files.
            # With -z, consume the separate pathname token before continuing.
            if not path_field:
                if index >= len(tokens):
                    raise CoverageError("Git returned a binary numstat record without a path")
                path = tokens[index]
                index += 1
                if not path:
                    raise CoverageError("Git returned an invalid binary numstat path")
            continue

        if not path_field:
            raise CoverageError("Git returned a text numstat record without a path")
        has_text_delta = (
            (additions.isdigit() and int(additions) > 0) or
            (deletions.isdigit() and int(deletions) > 0)
        )
        if has_text_delta and (current_commit, path_field) not in deleted_paths:
            # Gitleaks skips whole-file deletions but still yields modified
            # text files whose diff contains only removed lines.
            current_has_fragment = True

    if current_commit is not None and current_has_fragment:
        scannable_commits += 1
    if marker_count == 0:
        raise CoverageError("Git returned no reachable non-merge commits")
    if scannable_commits == 0:
        raise CoverageError("Git returned no scannable non-merge commits")
    return scannable_commits


def _scanned_commit_counts(log_text: str) -> list[int]:
    """Parse scan-count markers with a bounded, linear-time string scan."""
    matches: list[int] = []
    cursor = 0
    while True:
        marker_index = log_text.find(_SCAN_COUNT_MARKER, cursor)
        if marker_index < 0:
            return matches
        start = marker_index
        while start > 0 and "0" <= log_text[start - 1] <= "9":
            start -= 1
        if start < marker_index:
            digits = log_text[start:marker_index]
            if len(digits) > 10:
                raise CoverageError("Gitleaks commit-scan count exceeds the supported range")
            matches.append(int(digits))
        cursor = marker_index + len(_SCAN_COUNT_MARKER)


def verify_coverage(repository: pathlib.Path, scan_log_text: str) -> tuple[int, int]:
    if not isinstance(scan_log_text, str) or len(scan_log_text) > _MAX_SCAN_LOG_CHARACTERS:
        raise CoverageError("Gitleaks scan log is unavailable or exceeds the configured limit")
    matches = _scanned_commit_counts(scan_log_text)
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
    args = parser.parse_args()
    try:
        scan_log_text = sys.stdin.read(_MAX_SCAN_LOG_CHARACTERS + 1)
        expected, observed = verify_coverage(args.repository, scan_log_text)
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
