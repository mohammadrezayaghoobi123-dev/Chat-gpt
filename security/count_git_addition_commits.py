#!/usr/bin/env python3
"""Fail-closed inventory of non-merge commits with Gitleaks-scannable diffs.

Gitleaks v8.30.1 scans added text fragments and binary files whose path matches
its pinned mholt/archives v0.1.2 format registry. It skips deleted files,
empty commits, and non-archive binary files. The path-only archive check is
mirrored below so the independent commit-count inventory has the same scope.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
_TIMEOUT_SECONDS = 180
_STATUS_CODES = {"A", "M", "D", "T", "U", "X", "B"}

# Exact filename extensions registered by github.com/mholt/archives v0.1.2,
# the version pinned by Gitleaks v8.30.1. Its Git source calls Identify(path,
# nil), so this is deliberately a filename-only check (not content sniffing).
# Most registered formats use strings.Contains; Lzip uses filepath.Ext.
_ARCHIVE_SUBSTRINGS = (
    ".br", ".bz2", ".zip", ".gz", ".lz4", ".mz", ".sz", ".s2",
    ".xz", ".zz", ".zst", ".tar", ".rar", ".7z",
)


def _environment() -> dict[str, str]:
    env = os.environ.copy()
    for key in tuple(env):
        if key.startswith("GIT_"):
            env.pop(key, None)
    env.update({
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_PAGER": "cat",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    })
    return env


def _git(repository: Path, args: list[str]) -> bytes:
    try:
        result = subprocess.run(
            ["git", "-C", str(repository), *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_environment(),
            timeout=_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError("git inventory command failed or timed out") from exc
    if result.returncode != 0:
        raise RuntimeError("git inventory command returned non-zero")
    if len(result.stdout) > _MAX_OUTPUT_BYTES:
        raise RuntimeError("git inventory output limit exceeded")
    return result.stdout


def _commit_records(output: bytes, kind: str) -> dict[str, list[str]]:
    try:
        lines = output.decode("utf-8", errors="strict").splitlines()
    except UnicodeError as exc:
        raise RuntimeError(f"{kind} inventory was not valid UTF-8") from exc
    records: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines:
        if not line:
            continue
        if _OBJECT_ID.fullmatch(line):
            if line in records:
                raise RuntimeError(f"{kind} inventory contains duplicate commit IDs")
            records[line] = []
            current = line
            continue
        if current is None:
            raise RuntimeError(f"{kind} inventory record has no commit")
        records[current].append(line)
    return records


def _is_gitleaks_archive_path(path: str) -> bool:
    filename = Path(path).name.lower()
    return (
        any(extension in filename for extension in _ARCHIVE_SUBSTRINGS)
        or Path(filename).suffix == ".lz"
    )


def build_inventory(repository: str | os.PathLike[str]) -> dict[str, object]:
    repo = Path(repository).resolve()
    if not repo.is_dir():
        raise ValueError("repository must be an existing directory")

    rev_output = _git(repo, ["rev-list", "--all", "--no-merges"])
    try:
        rev_ids = rev_output.decode("ascii").splitlines()
    except UnicodeError as exc:
        raise RuntimeError("rev-list returned non-ASCII commit IDs") from exc
    if not rev_ids or any(not _OBJECT_ID.fullmatch(oid) for oid in rev_ids):
        raise RuntimeError("rev-list returned an empty or malformed commit inventory")
    if len(rev_ids) != len(set(rev_ids)):
        raise RuntimeError("rev-list returned duplicate commit IDs")
    rev_set = set(rev_ids)

    common = ["log", "--all", "--no-merges", "--root", "--no-renames", "--format=%H"]
    status_records = _commit_records(
        _git(repo, [*common, "--name-status"]),
        "name-status",
    )
    numstat_records = _commit_records(
        _git(repo, [*common, "--numstat"]),
        "numstat",
    )
    if set(status_records) != rev_set or set(numstat_records) != rev_set:
        raise RuntimeError("Git log and rev-list commit inventories disagree")

    eligible: set[str] = set()
    for commit in sorted(rev_set):
        statuses: dict[str, str] = {}
        for record in status_records[commit]:
            fields = record.split("\t")
            if len(fields) != 2 or fields[0] not in _STATUS_CODES:
                raise RuntimeError("Git name-status record is malformed or unsupported")
            status, path = fields
            if path in statuses:
                raise RuntimeError("Git name-status inventory contains duplicate paths")
            statuses[path] = status

        for record in numstat_records[commit]:
            fields = record.split("\t", 2)
            if len(fields) != 3:
                raise RuntimeError("Git numstat record is malformed")
            additions, deletions, path = fields
            status = statuses.get(path)
            if status is None:
                raise RuntimeError("Git numstat path has no matching name-status record")
            if status == "D":
                continue
            if additions == "-" or deletions == "-":
                # Match Gitleaks sources.Git.Fragments: binary non-archives are
                # skipped; archive/compressed paths are opened from the commit
                # blob and scanned as archives. Do not count ordinary binaries.
                if _is_gitleaks_archive_path(path):
                    eligible.add(commit)
                continue
            if not additions.isdecimal() or not deletions.isdecimal():
                raise RuntimeError("Git numstat counts are malformed")
            if int(additions) + int(deletions) > 0:
                eligible.add(commit)

    ordered_all = "\n".join(sorted(rev_set)).encode("ascii")
    ordered_eligible = "\n".join(sorted(eligible)).encode("ascii")
    return {
        "schema_version": 2,
        "reachable_non_merge_commit_count": len(rev_set),
        "eligible_text_diff_commit_count": len(eligible),
        "commit_set_sha256": hashlib.sha256(ordered_all).hexdigest(),
        "eligible_commit_set_sha256": hashlib.sha256(ordered_eligible).hexdigest(),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=".")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        inventory = build_inventory(args.repo)
        destination = Path(args.output)
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=".git-scannable-inventory-", dir=destination.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(inventory, handle, sort_keys=True, separators=(",", ":"))
                handle.write("\n")
            os.chmod(temporary, 0o600)
            os.replace(temporary, destination)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        print(
            "GIT_SCANNABLE_INVENTORY "
            f"commits={inventory['reachable_non_merge_commit_count']} "
            f"eligible={inventory['eligible_text_diff_commit_count']}"
        )
        return 0
    except RuntimeError as exc:
        # RuntimeError messages in this module are fixed, non-sensitive classifications.
        print(f"GIT_SCANNABLE_INVENTORY_INVALID reason={str(exc).replace(chr(32), chr(95))}", file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print("GIT_SCANNABLE_INVENTORY_INVALID reason=non_runtime_error", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
