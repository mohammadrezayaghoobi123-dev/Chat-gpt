#!/usr/bin/env python3
"""Reconcile Gitleaks' non-merge scan count with the reachable Git object graph.

Gitleaks counts commits that yield at least one non-deleted text or archive
fragment. Text deletion hunks can still yield empty added-side fragments, while
whole-file deletions and non-archive binary files are skipped. Merge revisions
are scanned separately by scan_merge_resolution_secrets.py.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys


_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")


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


def _git_bytes(repo: Path, args: list[str]) -> bytes:
    try:
        result = subprocess.run(
            ["git", "-C", str(repo), *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
            env=_env(),
            timeout=180,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AuditError("Git patch inventory command failed or timed out") from exc
    if result.returncode != 0:
        raise AuditError("Git patch inventory command returned a non-zero status")
    return result.stdout


def _count_gitleaks_visible_commits(repo: Path, oid_length: int) -> tuple[int, int, list[str]]:
    """Count commits that yield at least one Gitleaks-visible non-merge fragment.

    Gitleaks v8.30.1 adds a commit to its scan counter when a fragment with a
    commit SHA is yielded. Deleted files and non-archive binary files are skipped;
    text fragments are yielded even when their added side is empty. Binary-only
    commits require archive classification and therefore fail closed here.
    """
    raw = _git_bytes(repo, ["log", "-p", "-U0", "--all", "--format=%H%x00"])
    markers = list(re.finditer(rb"(?m)^([0-9a-f]{40}|[0-9a-f]{64})\x00", raw))
    if not markers:
        raise AuditError("Git patch inventory is empty or malformed")

    eligible = 0
    binary_only: list[str] = []
    seen: set[str] = set()
    for marker_index, marker in enumerate(markers):
        sha_bytes = marker.group(1)
        if len(sha_bytes) != oid_length:
            raise AuditError("Git patch inventory commit ID length does not match object format")
        sha = sha_bytes.decode("ascii")
        if sha in seen:
            raise AuditError("duplicate commit in Gitleaks patch inventory")
        seen.add(sha)
        patch_end = markers[marker_index + 1].start() if marker_index + 1 < len(markers) else len(raw)
        patch = raw[marker.end():patch_end]

        sections = re.split(rb"(?m)(?=^diff --git )", patch)
        has_text_fragment = False
        has_binary_fragment = False
        for section in sections:
            if not section.startswith(b"diff --git "):
                continue
            deleted = (
                re.search(rb"(?m)^deleted file mode ", section) is not None
                or re.search(rb"(?m)^\+\+\+ /dev/null(?:\s|$)", section) is not None
            )
            if deleted:
                continue
            if (
                re.search(rb"(?m)^Binary files ", section) is not None
                or re.search(rb"(?m)^GIT binary patch$", section) is not None
            ):
                has_binary_fragment = True
                continue
            if re.search(rb"(?m)^@@ ", section):
                has_text_fragment = True

        if has_text_fragment:
            eligible += 1
        elif has_binary_fragment:
            binary_only.append(sha)

    return eligible, len(binary_only), binary_only

def audit(repo: Path, gitleaks_scanned: int) -> dict[str, int]:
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
        fields = line.split("\x00")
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
    for _sha, (tree, parents) in records.items():
        if len(parents) > 1:
            merges += 1
            continue
        nonmerge += 1
        if not parents:
            if tree == empty_tree:
                empty_nonmerge += 1
        elif tree == records[parents[0]][0]:
            empty_nonmerge += 1

    if merges != merge_reported:
        raise AuditError("merge count does not reconcile with Git's merge inventory")

    gitleaks_eligible, binary_only, binary_commits = _count_gitleaks_visible_commits(repo, oid_length)
    if not isinstance(gitleaks_scanned, int) or gitleaks_scanned < 0:
        raise AuditError("Gitleaks scanned count must be a non-negative integer")
    if binary_only:
        raise AuditError(
            "binary-only commits require independent archive classification: "
            f"binary_only={binary_only} binary_commit_ids={','.join(binary_commits)}"
        )
    expected_scans = gitleaks_eligible
    if gitleaks_scanned != expected_scans:
        raise AuditError(
            f"Gitleaks scan count does not match non-deleted text-fragment commits: "
            f"gitleaks_scanned={gitleaks_scanned} text_fragments={gitleaks_eligible} "
            f"binary_commit_ids={','.join(binary_commits)} "
            f"reachable={len(records)} merges={merges} nonmerge={nonmerge} "
            f"empty_nonmerge={empty_nonmerge}"
        )

    refs_after = _ref_snapshot(repo)
    if refs_before != refs_after:
        raise AuditError("Git refs changed during commit-tree reconciliation")

    return {
        "reachable_commits": len(records),
        "merge_commits": merges,
        "nonmerge_commits": nonmerge,
        "empty_nonmerge_commits": empty_nonmerge,
        "gitleaks_eligible_non_deleted_text_fragment_commits": gitleaks_eligible,
        "gitleaks_binary_only_unclassified_commits": binary_only,
        "gitleaks_commits_scanned": gitleaks_scanned,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Reconcile Gitleaks commit counts with Git commit additions.")
    parser.add_argument("--gitleaks-count", required=True, type=int)
    args = parser.parse_args()
    try:
        counts = audit(Path.cwd(), args.gitleaks_count)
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
