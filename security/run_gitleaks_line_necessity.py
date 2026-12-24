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
import os
import pathlib
import re
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "security"))


# Pinned from gitleaks/gitleaks v8.30.1 config/gitleaks.toml.
# The digest is independently checked before this regex is used as the
# source-coordinate oracle; it is not obtained from a Gitleaks scan report.
GENERIC_API_KEY_RULE_REGEX = r'''(?i)[\w.-]{0,50}?(?:access|auth|(?-i:[Aa]pi|API)|credential|creds|key|passw(?:or)?d|secret|token)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([\w.=-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})(?:[\x60'"\s;]|\\[nr]|$)'''
PINNED_RULE_PATTERN_DIGEST_SHA256 = "7495022a38032a23021a467d3489c2092ffc4d38de187712c81413ef3cdbf7fa"
IDENTITY_FIELDS = (
    "Commit", "File", "RuleID", "StartLine", "StartColumn", "EndLine", "EndColumn"
)


def _added_fragment_line_index(
    repo_root: pathlib.Path, commit: str, path: str, target_line: int
) -> int:
    """Return the zero-based added-line index in the exact -U0 Git hunk."""
    result = subprocess.run(
        [
            "git", "show", "--format=", "--no-ext-diff", "--unified=0",
            commit, "--", path,
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise ValueError("pinned historical Git diff is unavailable")

    hunk = False
    new_line = 0
    added_index = 0
    for patch_line in result.stdout.splitlines():
        if patch_line.startswith("@@ "):
            match = re.match(r"^@@ -\\d+(?:,\\d+)? \\+(\\d+)(?:,(\\d+))? @@", patch_line)
            if match is None:
                raise ValueError("historical Git diff contains a malformed hunk header")
            hunk = True
            new_line = int(match.group(1))
            added_index = 0
            continue
        if not hunk:
            continue
        if patch_line.startswith("diff --git "):
            hunk = False
            continue
        if patch_line.startswith("+") and not patch_line.startswith("+++"):
            if new_line == target_line:
                return added_index
            new_line += 1
            added_index += 1
        elif patch_line.startswith("-") and not patch_line.startswith("---"):
            continue
        elif patch_line.startswith(" "):
            if new_line == target_line:
                raise ValueError("pinned finding is not on an added line")
            new_line += 1
        elif patch_line.startswith("\\\\"):
            continue
    raise ValueError("pinned source line is not present in the commit's added diff fragment")


def build_independent_source_manifest(repo_root: pathlib.Path) -> list[dict]:
    """Reconstruct finding coordinates from pinned Git source using Go's RE2 engine.

    Gitleaks v8.30.1 locates the full regex match in the added-line fragment.
    Its location() implementation retains the previous newline byte index, so
    every added line after the first in a zero-context fragment is shifted by
    one byte in both columns. This reproduces that pinned scanner behavior from
    Git objects and the upstream regex, without using Gitleaks JSON.
    """
    digest = hashlib.sha256(GENERIC_API_KEY_RULE_REGEX.encode("utf-8")).hexdigest()
    if digest != PINNED_RULE_PATTERN_DIGEST_SHA256:
        raise ValueError("pinned upstream generic-api-key regex digest mismatch")

    source_records: list[dict] = []
    for description, (commit, path, line_number) in EXPECTED_LINE_EXCEPTIONS.items():
        if (re.fullmatch(r"[0-9a-f]{40}", commit) is None or not path or
                path.startswith("/") or "\\" in path or
                any(part in {"", ".", ".."} for part in path.split("/")) or
                type(line_number) is not int or line_number < 1):
            raise ValueError("pinned source coordinate is malformed")
        source = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
        if source.returncode != 0:
            raise ValueError("pinned historical source object is unavailable")
        lines = source.stdout.splitlines()
        if line_number > len(lines):
            raise ValueError("pinned source line is outside the historical object")
        fragment_line_index = _added_fragment_line_index(
            repo_root, commit, path, line_number
        )
        source_records.append({
            "description": description,
            "commit": commit,
            "path": path,
            "line_number": line_number,
            "source_line": lines[line_number - 1],
            "fragment_line_index": fragment_line_index,
        })

    helper = repo_root / "security" / "gitleaks_source_coordinate_oracle.go"
    payload = [
        {
            "id": str(index),
            "line": item["source_line"],
            "fragment_line_index": item["fragment_line_index"],
        }
        for index, item in enumerate(source_records)
    ]
    environment = os.environ.copy()
    environment["GO111MODULE"] = "off"
    try:
        result = subprocess.run(
            ["go", "run", str(helper)],
            cwd=repo_root,
            input=json.dumps(payload, ensure_ascii=False),
            capture_output=True,
            text=True,
            check=False,
            env=environment,
        )
    except OSError as exc:
        raise ValueError("independent Go source-coordinate oracle could not execute") from exc
    if result.returncode != 0:
        raise ValueError("independent Go source-coordinate oracle failed")
    try:
        coordinates = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise ValueError("independent Go source-coordinate oracle returned invalid JSON") from exc
    if not isinstance(coordinates, list) or len(coordinates) != len(source_records):
        raise ValueError("independent Go source-coordinate oracle returned an incomplete manifest")

    manifest: list[dict] = []
    for index, (source_record, coordinate) in enumerate(zip(source_records, coordinates, strict=True)):
        if (
            not isinstance(coordinate, dict)
            or coordinate.get("id") != str(index)
            or type(coordinate.get("start_column")) is not int
            or type(coordinate.get("end_column")) is not int
            or coordinate["start_column"] < 1
            or coordinate["end_column"] <= coordinate["start_column"]
        ):
            raise ValueError("independent Go source-coordinate oracle returned malformed coordinates")
        manifest.append({
            "Commit": source_record["commit"],
            "File": source_record["path"],
            "RuleID": "generic-api-key",
            "StartLine": source_record["line_number"],
            "StartColumn": coordinate["start_column"],
            "EndLine": source_record["line_number"],
            "EndColumn": coordinate["end_column"],
        })

    errors = verify_necessity_report(manifest, manifest)
    if errors:
        raise ValueError("independent source manifest failed structural validation")
    return manifest

from validate_gitleaks_allowlists import (  # noqa: E402
    EXPECTED_LINE_EXCEPTIONS,
    build_single_exception_necessity_config,
    canonical_finding_identity,
    verify_single_exception_necessity_report,
    verify_necessity_report,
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
    try:
        independent_manifest = build_independent_source_manifest(repo_root)
    except (OSError, ValueError):
        print("FAIL: independent source-coordinate oracle could not be reconstructed", file=sys.stderr)
        return 1, []
    independent_by_description = {
        description: record
        for description, record in zip(EXPECTED_LINE_EXCEPTIONS, independent_manifest, strict=True)
    }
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
        expected_identity = canonical_finding_identity(independent_by_description[description])
        if identity != expected_identity:
            if identity is not None and expected_identity is not None:
                print(
                    f"FAIL: necessity {index}/{total}: scanner coordinates disagree with independent source oracle "
                    f"observed_start={identity[3]}:{identity[4]} observed_end={identity[5]}:{identity[6]} "
                    f"expected_start={expected_identity[3]}:{expected_identity[4]} "
                    f"expected_end={expected_identity[5]}:{expected_identity[6]}",
                    file=sys.stderr,
                )
            else:
                print(f"FAIL: necessity {index}/{total}: scanner coordinates are malformed", file=sys.stderr)
            return 1, []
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

    observed_manifest = [
        {field: item[field] for field in IDENTITY_FIELDS}
        for item in evidence
    ]
    oracle_errors = verify_necessity_report(observed_manifest, independent_manifest)
    if oracle_errors:
        print("FAIL: independent full-coordinate oracle comparison failed", file=sys.stderr)
        return 1, []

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
        print(f"INDEPENDENT_FULL_COORDINATE_ORACLE: PASS total={len(evidence)}")
        print("LEGACY_ALLOWLIST_NECESSITY: UNKNOWN")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
