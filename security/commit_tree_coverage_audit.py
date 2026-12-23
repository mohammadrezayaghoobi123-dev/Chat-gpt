#!/usr/bin/env python3
"""Reconcile Gitleaks' non-merge commit count with the reachable Git object graph.

Gitleaks reports commits that contribute a diff. Empty non-merge commits have no
content delta; merge revisions are scanned separately by scan_merge_resolution_secrets.py.
This read-only audit proves the count relationship instead of assuming it.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys


_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z")
_SCANNED = re.compile(r"\\b([0-9]+) commits scanned\\.")


class AuditError(RuntimeError):
    pass


def _env() -> dict[str, str]:
    result = os.environ.copy()
    for key in tuple(result):
        if key.startswith("GIT_"):
            result.pop(key, None)
    result.update({
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    })
    return result


def _git(repo: Path, args: list[str], input_bytes: bytes | None = None) -> str:
    try:
        result = subprocess.run(
            ["git", "-C", str(repo), *args],
            input=input_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
            env=_env(),
            timeout=90,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AuditError("Git inventory command failed or timed out") from exc
    if result.returncode != 0:
        raise AuditError("Git inventory command returned a non-zero status")
    try:
        return result.stdout.decode("ascii", errors="strict")
    except UnicodeError as exc:
        raise AuditError("Git inventory output was not valid ASCII") from exc


def _ref_snapshot(repo: Path) -> str:
    return _git(repo, ["for-each-ref", "--format=%(refname)%00%(objectname)"])


def audit(repo: Path, gitleaks_log: Path) -> dict[str, int]:
    repo = repo.resolve()
    if not repo.is_dir():
        raise AuditError("repository path must exist")
    object_format = _git(repo, ["rev-parse", "--show-object-format"]).strip()
    oid_length = {"sha1": 40, "sha256": 64}.get(object_format)
    if oid_length is None:
        raise AuditError("unsupported Git object format")
    if _git(repo, ["rev-parse", "--is-shallow-repository"]).strip() != "false":
        raise AuditError("shallow repository cannot be reconciled")

    refs_before = _ref_snapshot(repo)
    records: dict[str, tuple[str, list[str]]] = {}
    raw = _git(repo, ["log", "--all", "--format=%H%x00%T%x00%P"])
    for line in raw.splitlines():
        if not line:
            continue
        fields = line.split("\\x00")
        if len(fields) != 3:
            raise AuditError("malformed commit-tree record")
        sha, tree, parent_text = fields
        if len(sha) != oid_length or len(tree) != oid_length or not _OID.fullmatch(sha) or not _OID.fullmatch(tree):
            raise AuditError("malformed commit or tree object ID")
        parents = parent_text.split() if parent_text else []
        if any(len(parent) != oid_length or not _OID.fullmatch(parent) for parent in parents):
            raise AuditError("malformed parent object ID")
        if sha in records:
            raise AuditError("duplicate commit in reachable graph")
        records[sha] = (tree, parents)

    if not records:
        raise AuditError("no reachable commits found")
    if any(parent not in records for _, parents in records.values() for parent in parents):
        raise AuditError("reachable commit graph contains a missing parent")

    total_reported = int(_git(repo, ["rev-list", "--all", "--count"]).strip())
    merge_reported = int(_git(repo, ["rev-list", "--all", "--merges", "--count"]).strip())
    if total_reported != len(records):
        raise AuditError("git log and rev-list reachable commit inventories disagree")

    empty_tree = _git(repo, ["hash-object", "-t", "tree", "--stdin"], input_bytes=b"").strip()
    merges = 0
    nonmerge = 0
    empty_nonmerge = 0
    for sha, (tree, parents) in records.items():
        if len(parents) > 1:
            merges += 1
            continue
        nonmerge += 1
        if not parents:
            if tree == empty_tree:
                empty_nonmerge += 1
        else:
            parent_tree = records[parents[0]][0]
            if tree == parent_tree:
                empty_nonmerge += 1

    if merges != merge_reported:
        raise AuditError("merge count does not reconcile with Git's merge inventory")
    nonempty_nonmerge = nonmerge - empty_nonmerge

    try:
        log_text = gitleaks_log.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise AuditError("Gitleaks log is unavailable or invalid") from exc
    matches = _SCANNED.findall(log_text)
    if len(matches) != 1:
        raise AuditError("Gitleaks log must contain exactly one commits-scanned count")
    gitleaks_scanned = int(matches[0])
    if gitleaks_scanned != nonempty_nonmerge:
        raise AuditError(
            "Gitleaks scan count does not match non-empty non-merge commit diffs"
        )

    refs_after = _ref_snapshot(repo)
    if refs_before != refs_after:
        raise AuditError("Git refs changed during commit-tree reconciliation")

    return {
        "reachable_commits": len(records),
        "merge_commits": merges,
        "nonmerge_commits": nonmerge,
        "empty_nonmerge_commits": empty_nonmerge,
        "nonempty_nonmerge_commits": nonempty_nonmerge,
        "gitleaks_commits_scanned": gitleaks_scanned,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Reconcile Gitleaks commit counts with Git commit trees.")
    parser.add_argument("--repo", default=".")
    parser.add_argument("--gitleaks-log", required=True)
    args = parser.parse_args()
    try:
        counts = audit(Path(args.repo), Path(args.gitleaks_log))
    except AuditError as exc:
        print(f"COMMIT_TREE_COVERAGE_RECONCILIATION=FAIL reason={exc}", file=sys.stderr)
        return 1
    print(
        "GITLEAKS_COMMIT_COVERAGE_RECONCILED "
        + " ".join(f"{key}={value}" for key, value in counts.items())
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
