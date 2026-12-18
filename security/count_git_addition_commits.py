#!/usr/bin/env python3
"""Independent inventory of reachable non-merge commits containing added text.

This is an aggregate cross-check for Gitleaks' reported commit count. It does
not prove per-commit scanner identity or replace the separate merge-resolution
scanner. Any incomplete Git enumeration fails closed.
"""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import json

_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
_TIMEOUT_SECONDS = 180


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

    log_output = _git(
        repo,
        ["log", "--all", "--no-merges", "--root", "--format=%H", "--numstat"],
    )
    try:
        lines = log_output.decode("utf-8", errors="strict").splitlines()
    except UnicodeError as exc:
        raise RuntimeError("git log inventory was not valid UTF-8") from exc

    log_ids: list[str] = []
    eligible: set[str] = set()
    current: str | None = None
    for line in lines:
        if not line:
            continue
        if _OBJECT_ID.fullmatch(line):
            if line in log_ids:
                raise RuntimeError("git log returned duplicate commit IDs")
            log_ids.append(line)
            current = line
            continue
        fields = line.split("\t", 2)
        if current is None or len(fields) != 3:
            raise RuntimeError("git log returned a malformed numstat record")
        additions = fields[0]
        if additions.isdecimal() and int(additions) > 0:
            eligible.add(current)
        # Binary numstat records use '-' and are not counted as text additions.
        # Pinned Gitleaks integration tests characterize this aggregate rule.

    if set(log_ids) != rev_set:
        raise RuntimeError("git log and rev-list commit inventories disagree")

    ordered_all = "\n".join(sorted(rev_set)).encode("ascii")
    ordered_eligible = "\n".join(sorted(eligible)).encode("ascii")
    return {
        "schema_version": 1,
        "reachable_non_merge_commit_count": len(rev_set),
        "eligible_addition_commit_count": len(eligible),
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
        fd, temporary = tempfile.mkstemp(prefix=".git-addition-inventory-", dir=destination.parent)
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
            "GIT_ADDITION_INVENTORY "
            f"commits={inventory['reachable_non_merge_commit_count']} "
            f"eligible={inventory['eligible_addition_commit_count']}"
        )
        return 0
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"GIT_ADDITION_INVENTORY_INVALID reason={type(exc).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
