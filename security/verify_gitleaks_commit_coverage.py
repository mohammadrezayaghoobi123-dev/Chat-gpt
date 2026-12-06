#!/usr/bin/env python3
"""Verify Gitleaks' reported history count against non-merge fragments."""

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
_STATUS = re.compile(rb"(?:[ACDMRTUXB]|[RC][0-9]{1,3})\Z")
_NUMSTAT = re.compile(rb"\n?(-|[0-9]+)\t(-|[0-9]+)\t")
_SCANNED_COUNT = re.compile(r"([0-9]+) commits scanned\.", re.MULTILINE)


class CoverageError(RuntimeError):
    pass


def _git_output(repository: pathlib.Path, *args: str) -> bytes:
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=120,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CoverageError("Git history enumeration failed") from exc
    if result.returncode != 0:
        raise CoverageError("Git history enumeration returned a non-zero exit")
    return result.stdout


def _changed_paths_by_commit(repository: pathlib.Path) -> dict[bytes, list[bytes]]:
    raw = _git_output(
        repository, "log", "--all", "--no-merges",
        "--format=COMMIT:%H", "--name-status", "-z",
    )
    records: dict[bytes, list[bytes]] = {}
    current_commit: bytes | None = None
    pending_status: bytes | None = None
    pending_paths: list[bytes] = []
    paths_needed = 0

    for token in raw.split(b"\0"):
        if _COMMIT_MARKER.fullmatch(token):
            if paths_needed:
                raise CoverageError("Git returned an incomplete rename/copy status record")
            current_commit = token.removeprefix(b"COMMIT:")
            records.setdefault(current_commit, [])
            pending_status = None
            pending_paths = []
            continue
        if not token:
            continue
        if current_commit is None:
            raise CoverageError("Git returned status data outside a commit record")
        if pending_status is None:
            status = token.lstrip(b"\n")
            if _STATUS.fullmatch(status) is None:
                raise CoverageError("Git returned an unrecognized name-status record")
            pending_status = status
            paths_needed = 2 if status.startswith((b"R", b"C")) else 1
            pending_paths = []
            continue

        pending_paths.append(token)
        paths_needed -= 1
        if paths_needed == 0:
            # Whole-file deletions are skipped by Gitleaks. For renames and
            # copies, the destination path is the file content Gitleaks scans.
            if pending_status != b"D":
                records[current_commit].append(pending_paths[-1])
            pending_status = None
            pending_paths = []

    if paths_needed:
        raise CoverageError("Git returned an incomplete rename/copy status record")
    if not records:
        raise CoverageError("Git returned no reachable non-merge commits")
    return records


def _binary_paths_by_commit(repository: pathlib.Path) -> set[tuple[bytes, bytes]]:
    raw = _git_output(
        repository, "log", "--all", "--no-merges",
        "--format=COMMIT:%H", "--numstat", "-z",
    )
    binary_paths: set[tuple[bytes, bytes]] = set()
    current_commit: bytes | None = None
    rename_paths_remaining = 0
    rename_paths: list[bytes] = []
    rename_is_binary = False

    for token in raw.split(b"\0"):
        if _COMMIT_MARKER.fullmatch(token):
            if rename_paths_remaining:
                raise CoverageError("Git returned an incomplete binary rename/copy record")
            current_commit = token.removeprefix(b"COMMIT:")
            continue
        if not token:
            continue
        if rename_paths_remaining:
            rename_paths.append(token)
            rename_paths_remaining -= 1
            if rename_paths_remaining == 0:
                assert current_commit is not None
                if rename_is_binary:
                    binary_paths.add((current_commit, rename_paths[-1]))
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
        if not path_field:
            rename_paths_remaining = 2
            rename_paths = []
            rename_is_binary = additions == b"-" and deletions == b"-"
        elif additions == b"-" and deletions == b"-":
            binary_paths.add((current_commit, path_field))

    if rename_paths_remaining:
        raise CoverageError("Git returned an incomplete binary rename/copy record")
    return binary_paths


def _is_archive(data: bytes) -> bool:
    stream = io.BytesIO(data)
    if zipfile.is_zipfile(stream):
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
    changed_paths = _changed_paths_by_commit(repository)
    binary_paths = _binary_paths_by_commit(repository)
    scannable_commits = 0

    for commit, paths in changed_paths.items():
        for path in paths:
            if (commit, path) in binary_paths:
                if not _is_archive(_git_blob(repository, commit, path)):
                    continue
            scannable_commits += 1
            break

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
