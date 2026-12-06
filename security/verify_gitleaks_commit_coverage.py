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
_SCANNED_COUNT = re.compile(r"([0-9]+) commits scanned\.", re.MULTILINE)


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


_ARCHIVE_SUFFIXES = (
    b".7z", b".bz2", b".br", b".gz", b".lz4", b".lz", b".mz",
    b".rar", b".sz", b".tar", b".xz", b".zz", b".zst", b".zip",
)


def _is_archive_path(path: bytes) -> bool:
    # Gitleaks 8.30.1 calls mholt/archives Identify(path, nil), which is
    # filename-based. Mirror the pinned mholt/archives v0.1.5 registered
    # extensions rather than guessing from blob magic bytes.
    basename = path.replace(b"\\", b"/").rsplit(b"/", 1)[-1].lower()
    return any(basename.endswith(suffix) for suffix in _ARCHIVE_SUFFIXES)


def _git_path_exists(repository: pathlib.Path, commit: bytes, path: bytes) -> bool:
    commit_text = commit.decode("ascii")
    path_text = path.decode("utf-8", errors="surrogateescape")
    spec = commit_text + ":" + path_text
    current = subprocess.run(
        ["git", "cat-file", "-e", spec],
        cwd=repository,
        capture_output=True,
        check=False,
        timeout=30,
    )
    if current.returncode == 0:
        return True

    # Gitleaks skips deleted files. Confirm the missing path existed in the
    # parent before classifying it as a deletion; unexpected lookup failures
    # remain fail-closed.
    parent = subprocess.run(
        ["git", "rev-parse", "--verify", commit_text + "^"],
        cwd=repository,
        capture_output=True,
        check=False,
        timeout=30,
    )
    if parent.returncode == 0:
        parent_sha = parent.stdout.decode("ascii").strip()
        previous = subprocess.run(
            ["git", "cat-file", "-e", parent_sha + ":" + path_text],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=30,
        )
        if previous.returncode == 0:
            return False
    raise CoverageError("Unable to resolve a binary Git path")


def expected_gitleaks_non_merge_commits(repository: pathlib.Path) -> int:
    # Disable rename detection so every numstat record has one unambiguous
    # destination path. Gitleaks scans additions, not pure deletions or
    # mode-only changes; binary additions are eligible only when archives.
    raw = _git_output(
        repository, "log", "--all", "--no-merges", "--no-renames",
        "--format=COMMIT:%H", "--numstat", "-z",
    )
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
            # With -z, Git emits the binary pathname as a separate NUL token.
            if path_field:
                path = path_field
            else:
                if index >= len(tokens):
                    raise CoverageError("Git returned a binary numstat record without a path")
                path = tokens[index]
                index += 1
                if not path or _COMMIT_MARKER.fullmatch(path):
                    raise CoverageError("Git returned an invalid binary numstat path")
            if _is_archive_path(path) and _git_path_exists(repository, current_commit, path):
                current_has_fragment = True
        elif additions.isdigit() and int(additions) > 0:
            current_has_fragment = True

    if current_commit is not None and current_has_fragment:
        scannable_commits += 1
    if marker_count == 0:
        raise CoverageError("Git returned no reachable non-merge commits")
    if scannable_commits == 0:
        raise CoverageError("Git returned no scannable non-merge commits")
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
