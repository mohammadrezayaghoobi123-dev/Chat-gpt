#!/usr/bin/env python3
"""Verify Gitleaks' reported history count against non-merge added fragments."""

from __future__ import annotations

import argparse
import io
import pathlib
import re
import subprocess
import sys
import tarfile
import zipfile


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


def _is_archive(data: bytes) -> bool:
    if zipfile.is_zipfile(io.BytesIO(data)):
        return True
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:*"):
            return True
    except (tarfile.TarError, OSError):
        pass
    signatures = (
        b"\x1f\x8b",                 # gzip
        b"BZh",                      # bzip2
        b"\xfd7zXZ\x00",             # xz
        b"\x28\xb5\x2f\xfd",         # zstd
        b"7z\xbc\xaf\x27\x1c",       # 7-Zip
        b"Rar!\x1a\x07",             # RAR
        b"070701", b"070702", b"070707",  # cpio
        b"!<arch>\n",                # ar (including Debian packages)
        b"\x04\x22\x4d\x18",         # lz4
        b"LZIP",                     # lzip
        b"MSCF",                     # CAB
        b"xar!",                     # XAR
        b"MSWIM",                    # WIM
        b"\xed\xab\xee\xdb",         # RPM
    )
    return any(data.startswith(signature) for signature in signatures)


def _git_blob(repository: pathlib.Path, commit: bytes, path: bytes) -> bytes:
    spec = commit.decode("ascii") + ":" + path.decode("utf-8", errors="surrogateescape")
    try:
        result = subprocess.run(
            ["git", "cat-file", "blob", spec],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CoverageError("Unable to inspect a binary Git blob") from exc
    if result.returncode != 0:
        raise CoverageError("Unable to inspect a binary Git blob")
    return result.stdout


def expected_gitleaks_non_merge_commits(repository: pathlib.Path) -> int:
    raw = _git_output(
        repository, "log", "--all", "--no-merges",
        "--format=COMMIT:%H", "--numstat", "-z",
    )
    current_commit: bytes | None = None
    current_has_fragment = False
    scannable_commits = 0
    marker_count = 0
    rename_paths_remaining = 0
    rename_paths: list[bytes] = []
    rename_is_binary = False

    for token in raw.split(b"\0"):
        if _COMMIT_MARKER.fullmatch(token):
            if rename_paths_remaining:
                raise CoverageError("Git returned an incomplete rename/copy numstat record")
            if current_commit is not None and current_has_fragment:
                scannable_commits += 1
            current_commit = token.removeprefix(b"COMMIT:")
            current_has_fragment = False
            marker_count += 1
            continue
        if not token:
            continue
        if rename_paths_remaining:
            rename_paths.append(token)
            rename_paths_remaining -= 1
            if rename_paths_remaining == 0:
                if rename_is_binary:
                    assert current_commit is not None
                    if _is_archive(_git_blob(repository, current_commit, rename_paths[-1])):
                        current_has_fragment = True
                rename_paths = []
                rename_is_binary = False
            continue
        if current_commit is None:
            raise CoverageError("Git returned numstat data outside a commit record")
        match = _NUMSTAT.match(token)
        if match is None:
            raise CoverageError("Git returned an unrecognized numstat record")
        additions, deletions = match.group(1), match.group(2)
        path_field = token[match.end():]
        if additions == b"-" and deletions == b"-":
            if path_field:
                if _is_archive(_git_blob(repository, current_commit, path_field)):
                    current_has_fragment = True
            else:
                rename_paths_remaining = 2
                rename_paths = []
                rename_is_binary = True
        elif additions.isdigit() and int(additions) > 0:
            current_has_fragment = True
            if not path_field:
                # Text rename/copy records also emit the old and new names as
                # separate NUL-delimited tokens; consume them before next stat.
                rename_paths_remaining = 2
                rename_paths = []
                rename_is_binary = False
        elif not path_field:
            # A zero-addition text rename/copy still has two path tokens.
            rename_paths_remaining = 2
            rename_paths = []
            rename_is_binary = False

    if rename_paths_remaining:
        raise CoverageError("Git returned an incomplete rename/copy numstat record")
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
