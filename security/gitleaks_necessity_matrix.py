from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import subprocess
import stat
import sys
import tempfile
import tomllib
from collections import Counter

from validate_gitleaks_allowlists import (
    EXPECTED_FIXTURES,
    EXPECTED_LINE_EXCEPTIONS,
    RETIRED_LEGACY_ALLOWLISTS,
    TRUSTED_BASELINE_COMMIT,
    build_necessity_config,
    canonical_finding_identity,
    validate_config,
    verify_necessity_report,
    write_toml_config,
)

IDENTITY_FIELDS = (
    "Commit", "File", "RuleID", "StartLine",
    "StartColumn", "EndLine", "EndColumn",
)
EXPECTED_LEGACY_ALLOWLISTS = 14
EXPECTED_LINE_FINDINGS = len(EXPECTED_LINE_EXCEPTIONS)

REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[1]
GITLEAKS_BINARY = REPOSITORY_ROOT / ".tools" / "gitleaks"


def validate_private_executable(path: pathlib.Path | str) -> pathlib.Path:
    """Accept only a real executable in a current-user-owned, non-publicly-writable directory."""
    candidate = pathlib.Path(path)
    if not candidate.is_absolute():
        raise RuntimeError("Gitleaks binary path must be absolute")
    try:
        resolved = candidate.resolve(strict=True)
        if resolved != candidate:
            raise RuntimeError("Gitleaks binary path must not traverse symlinks or parent aliases")
        directory_stat = resolved.parent.stat()
        executable_stat = resolved.stat()
    except OSError as exc:
        raise RuntimeError("Gitleaks binary is unavailable") from exc

    if not stat.S_ISDIR(directory_stat.st_mode) or not stat.S_ISREG(executable_stat.st_mode):
        raise RuntimeError("Gitleaks binary must be a regular file in a real directory")
    writable_by_others = stat.S_IWGRP | stat.S_IWOTH
    if directory_stat.st_mode & writable_by_others or executable_stat.st_mode & writable_by_others:
        raise RuntimeError("Gitleaks binary directory and file must not be group/world writable")
    get_uid = getattr(os, "getuid", None)
    if get_uid is not None:
        uid = get_uid()
        if directory_stat.st_uid != uid or executable_stat.st_uid != uid:
            raise RuntimeError("Gitleaks binary directory and file must be owned by the current user")
    if not os.access(resolved, os.X_OK):
        raise RuntimeError("Gitleaks binary is not executable")
    return resolved


def resolve_repository_file(value: str, repo_root: pathlib.Path, label: str) -> pathlib.Path:
    """Resolve a regular repository file while rejecting symlinks and root escapes."""
    root = pathlib.Path(repo_root).resolve(strict=True)
    candidate = pathlib.Path(value)
    if not candidate.is_absolute():
        candidate = root / candidate
    if candidate.is_symlink():
        raise ValueError(f"{label} must not be a symlink")
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as exc:
        raise ValueError(f"{label} is unavailable") from exc
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise ValueError(f"{label} must remain inside repository root") from exc
    if not resolved.is_file():
        raise ValueError(f"{label} must be a regular file")
    return resolved


def _git_config(repo_root: pathlib.Path) -> dict:
    result = subprocess.run(
        ["git", "show", f"{TRUSTED_BASELINE_COMMIT}:.gitleaks.toml"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if result.returncode != 0:
        raise ValueError("trusted Gitleaks baseline is unavailable")
    try:
        baseline = tomllib.loads(result.stdout)
    except tomllib.TOMLDecodeError as exc:
        raise ValueError("trusted Gitleaks baseline is invalid TOML") from exc
    return baseline


def build_legacy_allowlist_matrix(config: dict, repo_root: pathlib.Path) -> list[tuple[str, dict]]:
    """Build 14 variants, each removing exactly one non-retired immutable baseline allowlist."""
    errors = validate_config(config, repo_root)
    if errors:
        raise ValueError("current Gitleaks configuration failed integrity validation")

    baseline = _git_config(repo_root)
    baseline_entries = baseline.get("allowlists")
    if not isinstance(baseline_entries, list):
        raise ValueError("trusted baseline allowlists are not an array")
    baseline_legacy = [
        item for item in baseline_entries
        if item.get("description") not in EXPECTED_FIXTURES
    ]
    baseline_by_description = {
        item.get("description"): item for item in baseline_legacy
    }
    for description, expected_entry in RETIRED_LEGACY_ALLOWLISTS.items():
        if baseline_by_description.get(description) != expected_entry:
            raise ValueError("retired allowlist does not match the exact trusted baseline")
    legacy = [
        item for item in baseline_legacy
        if item.get("description") not in RETIRED_LEGACY_ALLOWLISTS
    ]
    if len(baseline_legacy) != 15 or len(legacy) != EXPECTED_LEGACY_ALLOWLISTS:
        raise ValueError("trusted baseline must contain 15 legacy allowlists, exactly one explicitly retired")

    current_entries = config.get("allowlists")
    if not isinstance(current_entries, list):
        raise ValueError("current allowlists are not an array")
    current_by_description = {
        item.get("description"): item
        for item in current_entries
        if isinstance(item, dict)
    }
    if len(current_by_description) != len(current_entries):
        raise ValueError("current allowlist descriptions must be unique")
    if any(description in current_by_description for description in RETIRED_LEGACY_ALLOWLISTS):
        raise ValueError("retired legacy allowlist must not be reintroduced")
    for entry in legacy:
        description = entry.get("description")
        if current_by_description.get(description) != entry:
            raise ValueError("legacy allowlist differs from the immutable baseline")

    cases = []
    for entry in legacy:
        description = entry["description"]
        variant = json.loads(json.dumps(config))
        before = variant["allowlists"]
        after = [
            item for item in before
            if item.get("description") != description
        ]
        if len(before) != 39 or len(after) != 38 or len(before) - len(after) != 1:
            raise ValueError("legacy matrix variant must remove exactly one of 39 active allowlists")
        removed = {
            item.get("description") for item in before
        } - {
            item.get("description") for item in after
        }
        if removed != {description}:
            raise ValueError("legacy matrix variant changed an unexpected allowlist")
        variant["allowlists"] = after
        cases.append((description, variant))
    if len(cases) != EXPECTED_LEGACY_ALLOWLISTS:
        raise ValueError("legacy allowlist matrix is incomplete")
    return cases


def build_line_exception_discovery(report: object) -> list[dict]:
    """Accept only one valid full-coordinate finding for each pinned source line."""
    if not isinstance(report, list):
        raise ValueError("line-exception discovery report must be a JSON array")
    expected = Counter(
        (commit, path, line_number, "generic-api-key")
        for commit, path, line_number in EXPECTED_LINE_EXCEPTIONS.values()
    )
    observed = Counter()
    identities = []
    malformed = 0
    for finding in report:
        identity = canonical_finding_identity(finding)
        if identity is None:
            malformed += 1
            continue
        commit, path, rule, start_line, _start_col, _end_line, _end_col = identity
        observed[(commit, path, start_line, rule)] += 1
        identities.append({field: finding[field] for field in IDENTITY_FIELDS})
    if malformed:
        raise ValueError(f"line-exception discovery contains {malformed} malformed findings")
    if len(report) != EXPECTED_LINE_FINDINGS or observed != expected:
        raise ValueError(
            "line-exception discovery must contain exactly one finding per pinned "
            f"source line ({EXPECTED_LINE_FINDINGS} expected, {len(report)} observed)"
        )
    identities.sort(key=lambda item: (
        item["Commit"], item["File"], item["RuleID"],
        item["StartLine"], item["StartColumn"], item["EndLine"], item["EndColumn"],
    ))
    if len({tuple(item[field] for field in IDENTITY_FIELDS) for item in identities}) != len(identities):
        raise ValueError("line-exception discovery contains duplicate full-coordinate identities")
    return identities


def _source_line_for_finding(repo_root: pathlib.Path, finding: dict) -> str | None:
    """Rebuild Gitleaks' non-serialized Line field from its immutable Git coordinates."""
    identity = canonical_finding_identity(finding)
    if identity is None:
        return None
    commit, path, _rule, start_line, _start_column, end_line, _end_column = identity
    if (
        len(path) > 512
        or path.startswith("/")
        or "\\" in path
        or any(ord(char) < 32 or ord(char) == 127 for char in path)
        or any(part in {"", ".", ".."} for part in path.split("/"))
    ):
        return None
    # Current pinned legacy line-target exceptions are single-line matches.
    # Fail closed on multi-line matches rather than guessing how Gitleaks built
    # Finding.Line for a multi-line or decoded segment.
    if start_line != end_line:
        return None
    try:
        result = subprocess.run(
            ["git", "show", f"{commit}:{path}"],
            cwd=repo_root,
            env=_clean_git_environment(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="strict",
            check=False,
            timeout=30,
        )
    except (OSError, UnicodeDecodeError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    lines = result.stdout.splitlines()
    if start_line < 1 or start_line > len(lines):
        return None
    return lines[start_line - 1]


def finding_matches_allowlist(
    finding: object,
    entry: dict,
    repo_root: pathlib.Path,
) -> bool:
    """Check source coordinates and every active AND predicate in one entry."""
    identity = canonical_finding_identity(finding)
    if identity is None:
        return False
    # Stop-word semantics target the extracted Secret and are not independently
    # modeled here. No pinned legacy entry uses stopwords; fail closed if one does.
    if entry.get("stopwords") or entry.get("stopWords"):
        return False
    if entry.get("condition") != "AND":
        return False
    if finding.get("RuleID") not in entry.get("targetRules", []):
        return False
    if finding.get("Commit") not in entry.get("commits", []):
        return False
    path = finding.get("File")
    if not isinstance(path, str) or not any(
        re.search(pattern, path) is not None
        for pattern in entry.get("paths", [])
    ):
        return False
    regex_target = entry.get("regexTarget")
    if regex_target == "line":
        target = _source_line_for_finding(repo_root, finding)
    elif regex_target == "match":
        target = finding.get("Match")
    elif regex_target == "secret":
        target = finding.get("Secret")
    else:
        return False
    if not isinstance(target, str) or not target:
        return False
    regexes = entry.get("regexes")
    if not isinstance(regexes, list) or not regexes:
        return False
    try:
        return any(re.search(pattern, target) is not None for pattern in regexes)
    except re.error:
        return False


def _safe_allowlist_diagnostic(
    finding: dict,
    entry: dict,
    repo_root: pathlib.Path,
) -> dict:
    """Return only finding coordinates and predicate booleans; never secret-bearing fields."""
    identity = canonical_finding_identity(finding)
    if identity is None:
        return {"identity": "malformed"}
    commit, path, rule, start_line, start_column, end_line, end_column = identity
    path_match = isinstance(path, str) and any(
        re.search(pattern, path) is not None
        for pattern in entry.get("paths", [])
    )
    if entry.get("regexTarget") == "line":
        target = _source_line_for_finding(repo_root, finding)
    else:
        target_field = {"match": "Match", "secret": "Secret"}.get(entry.get("regexTarget"))
        target = finding.get(target_field) if target_field else None
    regex_match = False
    if isinstance(target, str) and target:
        try:
            regex_match = any(
                re.search(pattern, target) is not None
                for pattern in entry.get("regexes", [])
            )
        except re.error:
            regex_match = False
    return {
        "commit": commit,
        "path": path,
        "rule": rule,
        "start": f"{start_line}:{start_column}",
        "end": f"{end_line}:{end_column}",
        "rule_match": rule in entry.get("targetRules", []),
        "commit_match": commit in entry.get("commits", []),
        "path_match": path_match,
        "regex_target": entry.get("regexTarget"),
        "source_line_available": entry.get("regexTarget") != "line" or target is not None,
        "regex_match": regex_match,
        "stopwords_present": bool(entry.get("stopwords") or entry.get("stopWords")),
        "condition_is_and": entry.get("condition") == "AND",
    }


def verify_legacy_allowlist_report(
    report: object,
    entry: dict,
    repo_root: pathlib.Path,
) -> list[str]:
    """A one-entry-removal scan must reveal only findings suppressed by that entry."""
    if not isinstance(report, list):
        return ["legacy necessity report must be a JSON array"]
    if not report:
        return ["removing a legacy allowlist revealed no finding; necessity is unproven"]
    identities = []
    errors = []
    out_of_scope = []
    for finding in report:
        identity = canonical_finding_identity(finding)
        if identity is None:
            errors.append("legacy necessity report contains malformed full-coordinate findings")
            continue
        if not finding_matches_allowlist(finding, entry, repo_root):
            if len(out_of_scope) < 10 and isinstance(finding, dict):
                out_of_scope.append(_safe_allowlist_diagnostic(finding, entry, repo_root))
            continue
        identities.append(identity)
    if out_of_scope:
        errors.append(
            "legacy necessity findings fall outside the removed allowlist predicates: "
            + json.dumps(out_of_scope, sort_keys=True, separators=(",", ":"))
        )
    counts = Counter(identities)
    if any(count > 1 for count in counts.values()):
        errors.append("legacy necessity report contains duplicate full-coordinate findings")
    return errors


def _clean_git_environment() -> dict:
    env = dict(os.environ)
    for key in list(env):
        if key.startswith("GIT_"):
            env.pop(key, None)
    env.update({
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_TERMINAL_PROMPT": "0",
    })
    return env


def reachable_commit_ids(repo_root: pathlib.Path) -> set[str]:
    """Return all commits reachable from refs fetched into the current checkout.

    A missing object, shallow/incomplete observation, malformed object ID, or
    Git operational failure is not interpreted as an empty/incomplete set:
    it fails closed so an allowlist is never labelled obsolete on partial data.
    """
    try:
        shallow = subprocess.run(
            ["git", "rev-parse", "--is-shallow-repository"],
            cwd=repo_root,
            env=_clean_git_environment(),
            capture_output=True,
            text=True,
            encoding="ascii",
            errors="strict",
            check=False,
            timeout=30,
        )
        if shallow.returncode != 0 or shallow.stdout.strip() != "false":
            raise RuntimeError(
                "Git ref reachability census requires a complete, non-shallow history"
            )
        result = subprocess.run(
            ["git", "rev-list", "--all"],
            cwd=repo_root,
            env=_clean_git_environment(),
            capture_output=True,
            text=True,
            encoding="ascii",
            errors="strict",
            check=False,
            timeout=90,
        )
    except (OSError, UnicodeDecodeError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError("Git ref reachability census could not be completed") from exc
    if result.returncode != 0:
        raise RuntimeError("Git ref reachability census failed")
    commit_ids = set(result.stdout.splitlines())
    if not commit_ids:
        raise RuntimeError("Git ref reachability census returned no reachable commits")
    lengths = {len(commit) for commit in commit_ids}
    if len(lengths) != 1 or next(iter(lengths)) not in {40, 64}:
        raise RuntimeError("Git ref reachability census returned malformed object IDs")
    if any(re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit) is None for commit in commit_ids):
        raise RuntimeError("Git ref reachability census returned malformed object IDs")
    return commit_ids


def run_gitleaks_scan(
    *,
    repo_root: pathlib.Path,
    config_path: pathlib.Path,
    report_path: pathlib.Path,
    allow_clean: bool = False,
) -> list[dict]:
    """Run one private, unredacted scan with the repository-pinned Gitleaks executable."""
    gitleaks_binary = validate_private_executable(GITLEAKS_BINARY)
    command = [
        str(gitleaks_binary), "git",
        "--config", str(config_path),
        "--exit-code", "2",
        "--report-format", "json",
        "--report-path", str(report_path),
        "--log-opts=--all",
        str(repo_root),
    ]
    try:
        result = subprocess.run(
            command,
            cwd=repo_root,
            shell=False,
            env=_clean_git_environment(),
            capture_output=True,
            text=True,
            check=False,
            timeout=90,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("Gitleaks necessity scan timed out") from exc
    except OSError as exc:
        raise RuntimeError("Gitleaks necessity scanner could not be executed") from exc
    if result.returncode not in ({0, 2} if allow_clean else {2}):
        # Never echo stdout/stderr: either can contain secret-bearing scan details.
        raise RuntimeError(f"Gitleaks necessity scan returned unexpected status {result.returncode}")
    try:
        with report_path.open("r", encoding="utf-8") as handle:
            report = json.load(handle)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Gitleaks necessity report is missing or invalid") from exc
    if not isinstance(report, list):
        raise RuntimeError("Gitleaks necessity report is not a JSON array")
    if result.returncode == 0:
        if report:
            raise RuntimeError("Gitleaks returned clean status with a non-empty report")
        if not allow_clean:
            raise RuntimeError("Gitleaks necessity scan unexpectedly returned no findings")
        return []
    if not report:
        raise RuntimeError("Gitleaks reported findings but the report array is empty")
    return report


def run_discovery(
    *,
    config: dict,
    repo_root: pathlib.Path,
    work_dir: pathlib.Path,
) -> list[dict]:
    reduced = build_necessity_config(config)
    config_path = work_dir / "line-exceptions-removed.toml"
    report_path = work_dir / "line-exceptions-report.json"
    write_toml_config(reduced, config_path)
    report = run_gitleaks_scan(
        repo_root=repo_root,
        config_path=config_path,
        report_path=report_path,
    )
    return build_line_exception_discovery(report)


def run_full_matrix(
    *,
    config: dict,
    manifest: object,
    repo_root: pathlib.Path,
    work_dir: pathlib.Path,
) -> dict:
    """Run one 23-line exception scan plus 15 single-legacy-entry removal scans."""
    reduced = build_necessity_config(config)
    line_config = work_dir / "line-exceptions-removed.toml"
    line_report_path = work_dir / "line-exceptions-report.json"
    write_toml_config(reduced, line_config)
    line_report = run_gitleaks_scan(
        repo_root=repo_root,
        config_path=line_config,
        report_path=line_report_path,
    )
    line_errors = verify_necessity_report(line_report, manifest)
    if line_errors:
        raise RuntimeError("line-exception necessity verification failed: " + "; ".join(line_errors))

    cases = build_legacy_allowlist_matrix(config, repo_root)
    reachable = reachable_commit_ids(repo_root)
    legacy_counts = []
    redundant_candidates = []
    executed_scans = 0
    for index, (description, variant) in enumerate(cases, start=1):
        variant_path = work_dir / f"legacy-{index:02d}.toml"
        report_path = work_dir / f"legacy-{index:02d}.json"
        entry = next(
            item for item in config["allowlists"]
            if item.get("description") == description
        )
        scoped_commits = entry.get("commits", [])
        reachable_scope = sorted(set(scoped_commits) & reachable)
        if not reachable_scope:
            redundant_candidates.append({
                "index": index,
                "description": description,
                "reason": "SCOPED_COMMITS_UNREACHABLE_FROM_FETCHED_REFS",
                "scoped_commit_count": len(scoped_commits),
            })
            continue

        write_toml_config(variant, variant_path)
        report = run_gitleaks_scan(
            repo_root=repo_root,
            config_path=variant_path,
            report_path=report_path,
            allow_clean=True,
        )
        executed_scans += 1
        if not report:
            redundant_candidates.append({
                "index": index,
                "description": description,
                "reason": "NO_FINDINGS_AFTER_REMOVAL",
                "reachable_scoped_commit_count": len(reachable_scope),
            })
            continue
        errors = verify_legacy_allowlist_report(report, entry, repo_root)
        if errors:
            raise RuntimeError(
                f"legacy necessity scan {index:02d} failed: " + "; ".join(errors)
            )
        legacy_counts.append({"index": index, "findings": len(report)})
    return {
        "line_exception_findings": len(line_report),
        "legacy_allowlists_proven": len(legacy_counts),
        "legacy_scans": legacy_counts,
        "redundant_candidates": redundant_candidates,
        "legacy_entries_examined": len(cases),
        "total_necessity_scans": 1 + executed_scans,
        "reachable_commit_count": len(reachable),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run independently reviewed, full-coordinate Gitleaks allowlist necessity scans."
    )
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--manifest", default=None)
    parser.add_argument("--discover-line-exceptions", action="store_true")
    args = parser.parse_args()

    repo_root = pathlib.Path(args.repo_root).resolve(strict=True)
    try:
        config_path = resolve_repository_file(args.config, repo_root, "configuration")
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, ValueError, tomllib.TOMLDecodeError) as exc:
        print(f"Necessity configuration load failed: {type(exc).__name__}", file=sys.stderr)
        return 2

    errors = validate_config(config, repo_root)
    if errors:
        print("Necessity configuration integrity validation failed", file=sys.stderr)
        return 1
    if bool(args.manifest) == bool(args.discover_line_exceptions):
        print("Provide exactly one of --manifest or --discover-line-exceptions", file=sys.stderr)
        return 2

    old_umask = os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory(prefix="gitleaks-necessity-") as directory:
            work_dir = pathlib.Path(directory)
            os.chmod(work_dir, 0o700)
            if args.discover_line_exceptions:
                identities = run_discovery(
                    config=config,
                    repo_root=repo_root,
                    work_dir=work_dir,
                )
                print(
                    "NECESSITY_DISCOVERY_ONLY: reviewed manifest not yet supplied; "
                    "coordinates below are redacted-safe and are not a PASS."
                )
                for identity in identities:
                    print(json.dumps(identity, sort_keys=True, separators=(",", ":")))
                return 0

            try:
                manifest_path = resolve_repository_file(args.manifest, repo_root, "manifest")
                with manifest_path.open("r", encoding="utf-8") as handle:
                    manifest = json.load(handle)
                summary = run_full_matrix(
                    config=config,
                    manifest=manifest,
                    repo_root=repo_root,
                    work_dir=work_dir,
                )
            except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError, RuntimeError) as exc:
                print(f"NECESSITY_MATRIX_FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
                return 1
            if summary["redundant_candidates"]:
                print(
                    "NECESSITY_MATRIX_REVIEW_REQUIRED "
                    f"line_exception_findings={summary['line_exception_findings']} "
                    f"legacy_entries_examined={summary['legacy_entries_examined']} "
                    f"necessary={summary['legacy_allowlists_proven']} "
                    f"redundant_candidates={len(summary['redundant_candidates'])} "
                    f"reachable_commits={summary['reachable_commit_count']} "
                    f"total_scans={summary['total_necessity_scans']}"
                )
                for item in summary["redundant_candidates"]:
                    print("REDUNDANT_ALLOWLIST_CANDIDATE " + json.dumps(
                        item, sort_keys=True, separators=(",", ":")
                    ))
                for result in summary["legacy_scans"]:
                    print(
                        f"LEGACY_ALLOWLIST_SCAN_PASS index={result['index']} "
                        f"findings={result['findings']}"
                    )
                return 3
            print(
                "NECESSITY_MATRIX_PASS "
                f"line_exception_findings={summary['line_exception_findings']} "
                f"legacy_allowlists={summary['legacy_allowlists_proven']} "
                f"reachable_commits={summary['reachable_commit_count']} "
                f"total_scans={summary['total_necessity_scans']}"
            )
            for result in summary["legacy_scans"]:
                print(
                    f"LEGACY_ALLOWLIST_SCAN_PASS index={result['index']} "
                    f"findings={result['findings']}"
                )
            return 0
    finally:
        os.umask(old_umask)


if __name__ == "__main__":
    sys.exit(main())
