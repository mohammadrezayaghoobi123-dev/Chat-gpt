#!/usr/bin/env python3
"""Prove each pinned historical line exception is individually necessary.

For every reviewed exception, run the real Gitleaks engine against only its
pinned commit and path with exactly that one exception removed. A clean or
ambiguous result fails closed. Reports remain private; only canonical,
redacted-safe source coordinates are emitted.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "security"))

from validate_gitleaks_allowlists import (  # noqa: E402
    EXPECTED_LINE_EXCEPTIONS,
    build_single_exception_necessity_config,
    canonical_finding_identity,
    verify_single_exception_necessity_report,
    write_toml_config,
)


def _git_object_exists(repo_root: pathlib.Path, revision: str) -> bool:
    result = subprocess.run(
        ["git", "cat-file", "-e", revision],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def run_necessity_matrix(
    *, gitleaks_bin: str, config_path: pathlib.Path,
    repo_root: pathlib.Path, workspace: pathlib.Path,
) -> tuple[int, list[dict]]:
    try:
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError):
        print("FAIL: necessity policy could not be loaded", file=sys.stderr)
        return 2, []

    if not isinstance(config, dict):
        print("FAIL: necessity policy root is invalid", file=sys.stderr)
        return 2, []

    workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
    evidence: list[dict] = []
    total = len(EXPECTED_LINE_EXCEPTIONS)

    for index, (description, (commit, path, line_number)) in enumerate(
        EXPECTED_LINE_EXCEPTIONS.items(), start=1
    ):
        if not _git_object_exists(repo_root, commit) or not _git_object_exists(
            repo_root, f"{commit}^"
        ):
            print(f"FAIL: necessity {index}/{total}: pinned Git object unavailable", file=sys.stderr)
            return 1, []

        try:
            reduced = build_single_exception_necessity_config(config, description)
            suffix = hashlib.sha256(description.encode("utf-8")).hexdigest()[:16]
            diagnostic_config = workspace / f"config-{suffix}.toml"
            report_path = workspace / f"report-{suffix}.json"
            write_toml_config(reduced, diagnostic_config)
        except (OSError, ValueError):
            print(f"FAIL: necessity {index}/{total}: exact policy reduction failed", file=sys.stderr)
            return 1, []

        # Gitleaks parses --log-opts as space-separated git-log arguments.
        # Avoid pathspecs: Gitleaks' git-diff parser has historically returned
        # zero commits when a pathspec is supplied. Scan the exact commit and
        # validate the resulting Finding's path in the independent verifier.
        log_options = f"{commit}^..{commit}"
        command = [
            gitleaks_bin, "git",
            "--config", str(diagnostic_config),
            "--redact",
            "--exit-code", "2",
            "--report-format", "json",
            "--report-path", str(report_path),
            f"--log-opts={log_options}",
            ".",
        ]
        try:
            result = subprocess.run(
                command, cwd=repo_root, capture_output=True, text=True, check=False
            )
        except OSError:
            print(f"FAIL: necessity {index}/{total}: Gitleaks could not be executed", file=sys.stderr)
            return 2, []

        if result.returncode != 2 or not report_path.is_file():
            print(
                f"FAIL: necessity {index}/{total}: expected one finding; scanner exit={result.returncode}",
                file=sys.stderr,
            )
            return 1, []

        try:
            with report_path.open("r", encoding="utf-8") as handle:
                report = json.load(handle)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            print(f"FAIL: necessity {index}/{total}: report is invalid", file=sys.stderr)
            return 1, []

        errors = verify_single_exception_necessity_report(
            report, commit=commit, path=path, line_number=line_number
        )
        if errors:
            print(f"FAIL: necessity {index}/{total}: {errors[0]}", file=sys.stderr)
            return 1, []

        identity = canonical_finding_identity(report[0])
        assert identity is not None
        evidence.append({
            "description": description,
            "Commit": identity[0],
            "File": identity[1],
            "RuleID": identity[2],
            "StartLine": identity[3],
            "StartColumn": identity[4],
            "EndLine": identity[5],
            "EndColumn": identity[6],
        })
        print(
            f"CAUSAL_NECESSITY_PASS {index}/{total} "
            f"commit={identity[0]} path={identity[1]} rule={identity[2]} "
            f"start={identity[3]}:{identity[4]} end={identity[5]}:{identity[6]}"
        )

    manifest_path = workspace / "causal-necessity-evidence.json"
    temporary_path = workspace / ".causal-necessity-evidence.tmp"
    try:
        temporary_path.write_text(
            json.dumps(evidence, sort_keys=True, separators=(",", ":")) + "\n",
            encoding="utf-8",
        )
        temporary_path.replace(manifest_path)
    except OSError:
        print("FAIL: causal necessity evidence could not be persisted", file=sys.stderr)
        return 2, []

    return 0, evidence


def main() -> int:
    parser = argparse.ArgumentParser(description="Run claim-derived per-exception Gitleaks necessity scans.")
    parser.add_argument("--gitleaks-bin", required=True)
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--workspace", required=True)
    args = parser.parse_args()
    status, evidence = run_necessity_matrix(
        gitleaks_bin=args.gitleaks_bin,
        config_path=pathlib.Path(args.config).resolve(),
        repo_root=pathlib.Path(args.repo_root).resolve(),
        workspace=pathlib.Path(args.workspace).resolve(),
    )
    if status == 0:
        print(f"CAUSAL_NECESSITY_PASS total={len(evidence)}")
        print("INDEPENDENT_FULL_COORDINATE_ORACLE: UNKNOWN")
        print("LEGACY_ALLOWLIST_NECESSITY: UNKNOWN")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
