#!/usr/bin/env python3
"""Fail-closed structural validator for repository Gitleaks allowlists."""
import re
import sys
import tomllib
from pathlib import Path

EXPECTED_ALLOWLIST_COUNT = 39
SHA40 = re.compile(r"[0-9a-f]{40}\Z")


def validate_document(document):
    errors = []
    entries = document.get("allowlists")
    if not isinstance(entries, list):
        return ["allowlists must be a TOML array of tables"]
    if len(entries) != EXPECTED_ALLOWLIST_COUNT:
        errors.append(f"expected {EXPECTED_ALLOWLIST_COUNT} unique allowlists, found {len(entries)}")

    seen = set()
    for index, entry in enumerate(entries):
        prefix = f"allowlists[{index}]"
        if not isinstance(entry, dict):
            errors.append(f"{prefix} must be a table")
            continue
        rules, commits = entry.get("targetRules"), entry.get("commits")
        paths, regexes, target = entry.get("paths"), entry.get("regexes"), entry.get("regexTarget")
        if entry.get("condition") != "AND":
            errors.append(f"{prefix}.condition must be AND")
        if not isinstance(rules, list) or not rules or not all(isinstance(x, str) and x for x in rules):
            errors.append(f"{prefix}.targetRules must be a non-empty string list")
        if not isinstance(commits, list) or not commits or not all(isinstance(x, str) and SHA40.fullmatch(x) for x in commits):
            errors.append(f"{prefix}.commits must contain full 40-character lowercase Git SHAs")
        if not isinstance(paths, list) or not paths or not all(isinstance(x, str) and x.startswith("^") and (x.endswith("$") or x.endswith(r"\x24")) for x in paths):
            errors.append(f"{prefix}.paths must be non-empty anchored regexes")
        else:
            for value in paths:
                if ".*" in value or ".+" in value or "[^/]+" in value:
                    errors.append(f"{prefix}.paths contains an unbounded wildcard")
                try:
                    re.compile(value)
                except re.error as exc:
                    errors.append(f"{prefix}.paths contains invalid regex: {exc}")
        if target is None:
            # Commit+single-path exceptions are reserved for reviewed historical
            # test-file revisions whose finding is caused by the fixture itself.
            if not isinstance(commits, list) or len(commits) != 1:
                errors.append(f"{prefix} commit-only exception must name exactly one commit")
            if not isinstance(paths, list) or len(paths) != 1:
                errors.append(f"{prefix} commit-only exception must name exactly one path")
            if not isinstance(rules, list) or len(rules) != 1:
                errors.append(f"{prefix} commit-only exception must name exactly one rule")
            if regexes not in (None, []):
                errors.append(f"{prefix} commit-only exception must not include regexes")
        else:
            if target not in {"line", "secret"}:
                errors.append(f"{prefix}.regexTarget must be line or secret")
            if not isinstance(regexes, list) or not regexes or not all(isinstance(x, str) and x for x in regexes):
                errors.append(f"{prefix}.regexes must be a non-empty string list")
            else:
                for value in regexes:
                    try:
                        re.compile(value)
                    except re.error as exc:
                        errors.append(f"{prefix}.regexes contains invalid regex: {exc}")
        # Descriptions are metadata, not part of the effective matching scope.
        identity = (
            tuple(sorted(rules)) if isinstance(rules, list) else rules,
            entry.get("condition"),
            tuple(sorted(commits)) if isinstance(commits, list) else commits,
            tuple(sorted(paths)) if isinstance(paths, list) else paths,
            target,
            tuple(sorted(regexes)) if isinstance(regexes, list) else regexes,
        )
        if identity in seen:
            errors.append(f"{prefix} duplicates an existing effective allowlist")
        seen.add(identity)
    return errors


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".gitleaks.toml")
    try:
        document = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        print(f"FAIL: cannot load {path}: {exc}", file=sys.stderr)
        return 2
    errors = validate_document(document)
    if errors:
        for error in errors:
            print(f"FAIL: {error}", file=sys.stderr)
        return 1
    print(f"PASS: {EXPECTED_ALLOWLIST_COUNT} unique, commit-scoped, path-scoped allowlists")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
