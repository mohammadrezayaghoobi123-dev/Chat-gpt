#!/usr/bin/env python3
"""Fail-closed Gitleaks scan of every reachable two-parent merge resolution diff.

Gitleaks remerge reports omit Commit. Each invocation is therefore restricted to
exactly one verified merge SHA; only allowlists explicitly naming that SHA have
their commit predicate removed in a temporary config. All path/rule/line predicates
remain intact. Octopus merges use a conservative first-parent scan with unmodified allowlists; any finding fails closed.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import tomllib
from typing import Any

from merge_coverage_inventory import build_merge_coverage_inventory
from validate_gitleaks_allowlists import build_remerge_config, write_toml_config


class ScanError(RuntimeError):
    pass


def run(command: list[str], *, cwd: pathlib.Path, expected: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(command, cwd=cwd, text=True, capture_output=True, check=False)
    if result.returncode not in expected:
        raise ScanError(f"command failed ({result.returncode}): {pathlib.Path(command[0]).name} {command[1]}")
    return result


def snapshot_refs(repo: pathlib.Path) -> dict[str, str]:
    result = run(
        ["git", "for-each-ref", "--format=%(refname) %(objectname) %(objecttype)"],
        cwd=repo,
    )
    refs: dict[str, str] = {}
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) != 3:
            raise ScanError("ref enumeration returned a malformed record")
        name, _object_id, _object_type = parts
        commit = run(["git", "rev-parse", "--verify", f"{name}^{{commit}}"], cwd=repo).stdout.strip()
        if not commit:
            raise ScanError(f"ref does not resolve to a commit: {name}")
        refs[name] = commit
    if not refs:
        raise ScanError("no refs were enumerated")
    return refs


def reachable_commit_graph(repo: pathlib.Path) -> dict[str, list[str]]:
    shallow = run(["git", "rev-parse", "--is-shallow-repository"], cwd=repo).stdout.strip()
    if shallow != "false":
        raise ScanError("shallow repository is not eligible for complete merge coverage")
    run(["git", "fsck", "--connectivity-only", "--no-reflogs"], cwd=repo)
    output = run(["git", "rev-list", "--all", "--parents"], cwd=repo).stdout
    graph: dict[str, list[str]] = {}
    for line in output.splitlines():
        fields = line.split()
        if not fields:
            continue
        graph[fields[0]] = fields[1:]
    if not graph:
        raise ScanError("reachable commit enumeration is empty")
    return graph


def scan_one_merge(
    *,
    repo: pathlib.Path,
    gitleaks_bin: str,
    base_config: dict[str, Any],
    merge_sha: str,
    workspace: pathlib.Path,
    diff_mode: str = "remerge",
) -> dict[str, Any]:
    if diff_mode == "remerge":
        transformed, adjusted_allowlists = build_remerge_config(base_config, merge_sha)
    elif diff_mode == "first-parent":
        # Conservative fallback for octopus merges: do not relax any allowlist
        # predicate. Findings inherited from secondary parents may fail the scan,
        # but cannot be suppressed by an allowlist scoped to a different commit.
        transformed = dict(base_config)
        transformed["allowlists"] = []
        adjusted_allowlists = 0
    else:
        raise ValueError("unsupported merge diff mode")
    config_path = workspace / f"{merge_sha}-{diff_mode}.toml"
    report_path = workspace / f"{merge_sha}-{diff_mode}.json"
    write_toml_config(transformed, config_path)

    result = subprocess.run(
        [
            gitleaks_bin,
            "git",
            "--config",
            str(config_path),
            "--redact",
            "--exit-code",
            "2",
            "--report-format",
            "json",
            "--report-path",
            str(report_path),
            f"--log-opts={merge_sha}^! --diff-merges={diff_mode} --no-prefix",
            str(repo),
        ],
        cwd=repo,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode not in (0, 2):
        raise ScanError(f"Gitleaks operational failure for merge {merge_sha}: exit {result.returncode}")
    if not report_path.is_file() or report_path.stat().st_size == 0:
        raise ScanError(f"Gitleaks report missing or empty for merge {merge_sha}")
    try:
        findings = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ScanError(f"Gitleaks report invalid for merge {merge_sha}: {type(exc).__name__}") from exc
    if not isinstance(findings, list):
        raise ScanError(f"Gitleaks report is not a JSON array for merge {merge_sha}")

    for finding in findings:
        if not isinstance(finding, dict):
            raise ScanError(f"Gitleaks report contains a malformed finding for merge {merge_sha}")
        reported_commit = finding.get("Commit")
        if reported_commit not in ("", merge_sha):
            raise ScanError(f"Gitleaks returned a finding outside the single-merge scope {merge_sha}")

    if findings:
        # Never print finding values, lines, or raw Gitleaks output.
        raise ScanError(f"merge {merge_sha} has {len(findings)} unallowlisted finding(s)")

    return {
        "merge_sha": merge_sha,
        "status": "covered",
        "adjusted_allowlist_count": adjusted_allowlists,
        "finding_count": 0,
        "diff_mode": diff_mode,
        "commit_binding": "single-merge-revision-range",
    }


def scan_repository(repo: pathlib.Path, gitleaks_bin: str, config_path: pathlib.Path) -> dict[str, Any]:
    refs_before = snapshot_refs(repo)
    graph = reachable_commit_graph(repo)
    initial = build_merge_coverage_inventory(
        refs_before=refs_before,
        refs_after=refs_before,
        reachable_commits=graph,
        enumeration_complete=True,
        object_inventory_complete=True,
    )
    if initial["snapshot_status"] != "complete":
        raise ScanError("Git ref/object snapshot is incomplete: " + ",".join(initial["reasons"]))

    try:
        with config_path.open("rb") as handle:
            base_config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ScanError(f"Gitleaks config unavailable or invalid: {type(exc).__name__}") from exc

    merges = initial["merges"]
    eligible = [item for item in merges if item["status"] == "eligible_unscanned"]
    octopus = [item for item in merges if item["status"] == "unsupported_parent_count"]
    scans: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="gitleaks-merge-resolution-") as temporary:
        workspace = pathlib.Path(temporary)
        for item in eligible:
            scans.append(
                scan_one_merge(
                    repo=repo,
                    gitleaks_bin=gitleaks_bin,
                    base_config=base_config,
                    merge_sha=item["sha"],
                    workspace=workspace,
                    diff_mode="remerge",
                )
            )
        for item in octopus:
            scans.append(
                scan_one_merge(
                    repo=repo,
                    gitleaks_bin=gitleaks_bin,
                    base_config=base_config,
                    merge_sha=item["sha"],
                    workspace=workspace,
                    diff_mode="first-parent",
                )
            )

    refs_after = snapshot_refs(repo)
    final_inventory = build_merge_coverage_inventory(
        refs_before=refs_before,
        refs_after=refs_after,
        reachable_commits=graph,
        enumeration_complete=True,
        object_inventory_complete=True,
    )
    if final_inventory["snapshot_status"] != "complete":
        raise ScanError("Git refs changed or object inventory became incomplete during merge scanning")

    complete = len(scans) == len(merges)
    return {
        "schema_version": 1,
        "status": "complete" if complete else "incomplete",
        "snapshot_status": final_inventory["snapshot_status"],
        "ref_count": len(refs_before),
        "reachable_commit_count": final_inventory["reachable_commit_count"],
        "merge_count": final_inventory["merge_count"],
        "eligible_two_parent_count": len(eligible),
        "octopus_conservative_count": len(octopus),
        "covered_count": len(scans),
        "unsupported_merge_count": 0,
        "unscanned_count": len(merges) - len(scans),
        "scans": scans,
        "unsupported": [],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Scan every reachable merge resolution diff with Gitleaks.")
    parser.add_argument("--repo", default=".")
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--gitleaks-bin", default=os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks"))
    parser.add_argument("--summary", default=None)
    args = parser.parse_args()
    repo = pathlib.Path(args.repo).resolve()
    config_path = pathlib.Path(args.config)
    if not config_path.is_absolute():
        config_path = (repo / config_path).resolve()
    try:
        summary = scan_repository(repo, args.gitleaks_bin, config_path)
    except (OSError, ScanError, ValueError) as exc:
        print(f"FAIL: merge-resolution scan stopped safely: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    rendered = json.dumps(summary, sort_keys=True, indent=2)
    if args.summary:
        pathlib.Path(args.summary).write_text(rendered + "\n", encoding="utf-8")
    for item in summary["scans"]:
        if item["diff_mode"] == "first-parent":
            print(f"CONSERVATIVE_OCTOPUS_SCAN sha={item['merge_sha']} mode=first-parent")
    print(
        "MERGE_RESOLUTION_SCAN "
        f"status={summary['status']} covered={summary['covered_count']} "
        f"eligible={summary['eligible_two_parent_count']} "
        f"unsupported={summary['unsupported_merge_count']} "
        f"unscanned={summary['unscanned_count']}"
    )
    if summary["status"] != "complete":
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
