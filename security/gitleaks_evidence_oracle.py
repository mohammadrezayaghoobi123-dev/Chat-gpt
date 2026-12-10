"""Independent, read-only verification of redacted Gitleaks adjudication evidence.

This module deliberately does not import the policy validator or any of its
expected-finding constants. It verifies source provenance against Git objects.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib


_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_ROOT_FIELDS = {
    "schema_version",
    "evidence_set_id",
    "scanner_version",
    "scan_head_sha",
    "scan_refs",
    "evidence_commits",
    "policy_config_sha256",
    "config_sha256",
    "findings",
}
_FINDING_FIELDS = {
    "commit",
    "path",
    "rule_id",
    "start_line",
    "start_column",
    "end_line",
    "end_column",
    "blob_oid",
    "blob_sha256",
    "line_sha256",
    "allowlist_entry_sha256",
    "category",
    "rationale",
}
_MAX_BLOB_BYTES = 16 * 1024 * 1024
_GIT_TIMEOUT_SECONDS = 10


def _git_environment() -> dict[str, str]:
    environment = os.environ.copy()
    for key in tuple(environment):
        if key.startswith("GIT_"):
            environment.pop(key, None)
    environment.update({
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_PAGER": "cat",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    })
    return environment


def _run_git(repository: Path, arguments: list[str]) -> bytes | None:
    try:
        result = subprocess.run(
            ["git", "-C", str(repository), *arguments],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=_git_environment(),
            timeout=_GIT_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return result.stdout


def _safe_repository_path(value: object) -> bool:
    if not isinstance(value, str) or not value:
        return False
    if value.startswith("/") or "\\" in value:
        return False
    if re.match(r"^[A-Za-z]:", value):
        return False
    if any(ord(character) < 32 or ord(character) == 127 for character in value):
        return False
    return all(part not in {"", ".", ".."} for part in value.split("/"))


def _escape_re2_literal(value: str) -> str:
    """Escape every RE2 metacharacter so the source line is treated literally."""
    meta = set(r"\.^$|?*+()[]{}")
    return "".join("\\" + character if character in meta else character for character in value)


def _valid_coordinate_identity(record: dict) -> bool:
    if not isinstance(record.get("commit"), str) or not _OBJECT_ID.fullmatch(record["commit"]):
        return False
    if not _safe_repository_path(record.get("path")):
        return False
    rule_id = record.get("rule_id")
    if not isinstance(rule_id, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", rule_id):
        return False
    coordinates = (
        record.get("start_line"),
        record.get("start_column"),
        record.get("end_line"),
        record.get("end_column"),
    )
    if any(type(value) is not int or value < 1 for value in coordinates):
        return False
    start_line, start_column, end_line, end_column = coordinates
    return end_line == start_line and end_column > start_column


def verify_manifest(repository: str | Path, manifest: object) -> list[str]:
    """Verify every manifest record against immutable commit/tree/blob contents.

    Diagnostics are structural only. No source bytes or scanner secret fields
    are included in errors or returned values.
    """
    if not isinstance(manifest, dict) or set(manifest) != _ROOT_FIELDS:
        return ["evidence manifest has an invalid root schema"]
    if type(manifest.get("schema_version")) is not int or manifest["schema_version"] != 1:
        return ["evidence manifest schema version is unsupported"]
    evidence_set_id = manifest.get("evidence_set_id")
    if not isinstance(evidence_set_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}", evidence_set_id):
        return ["evidence manifest set identifier is invalid"]
    if manifest.get("scanner_version") != "8.30.1":
        return ["evidence manifest scanner version is not pinned to 8.30.1"]
    scan_head = manifest.get("scan_head_sha")
    if not isinstance(scan_head, str) or not _OBJECT_ID.fullmatch(scan_head):
        return ["evidence manifest scan head is invalid"]
    config_digest = manifest.get("config_sha256")
    if not isinstance(config_digest, str) or not _SHA256.fullmatch(config_digest):
        return ["evidence manifest config digest is invalid"]
    policy_config_digest = manifest.get("policy_config_sha256")
    if not isinstance(policy_config_digest, str) or not _SHA256.fullmatch(policy_config_digest):
        return ["evidence manifest policy config digest is invalid"]
    findings = manifest.get("findings")
    if not isinstance(findings, list) or not findings:
        return ["evidence manifest findings must be a non-empty array"]

    repo = Path(repository).resolve()
    if _run_git(repo, ["cat-file", "-e", f"{scan_head}^{{commit}}"]) is None:
        return ["evidence manifest scan head is not a readable Git commit"]

    declared_refs = manifest.get("scan_refs")
    if not isinstance(declared_refs, list) or not declared_refs:
        return ["evidence manifest scan_refs must be a non-empty array"]

    normalized_refs: list[tuple[str, str]] = []
    for index, item in enumerate(declared_refs):
        if not isinstance(item, dict) or set(item) != {"ref", "commit"}:
            return [f"scan_refs[{index}] has an invalid schema"]
        ref_name = item.get("ref")
        ref_commit = item.get("commit")
        if (
            not isinstance(ref_name, str)
            or not ref_name.startswith("refs/")
            or any(ord(character) < 33 or ord(character) == 127 for character in ref_name)
            or any(character in ref_name for character in "~^:?*[\\")
            or "@{" in ref_name
            or ".." in ref_name
            or "//" in ref_name
            or ref_name.endswith(("/", "."))
            or any(part.startswith(".") or part.endswith(".lock") for part in ref_name.split("/"))
        ):
            return [f"scan_refs[{index}] has an invalid Git ref name"]
        if not isinstance(ref_commit, str) or not _OBJECT_ID.fullmatch(ref_commit):
            return [f"scan_refs[{index}] has an invalid commit object ID"]
        normalized_refs.append((ref_name, ref_commit))

    evidence_commits = manifest.get("evidence_commits")
    if (
        not isinstance(evidence_commits, list)
        or not evidence_commits
        or any(not isinstance(commit, str) or not _OBJECT_ID.fullmatch(commit) for commit in evidence_commits)
        or evidence_commits != sorted(set(evidence_commits))
    ):
        return ["evidence manifest historical commits must be unique, sorted full object IDs"]
    evidence_commit_set = set(evidence_commits)
    for index, commit in enumerate(evidence_commits):
        if _run_git(repo, ["cat-file", "-e", f"{commit}^{{commit}}"]) is None:
            return [f"evidence_commits[{index}] is not a readable Git commit object"]

    declared_ref_names = [ref_name for ref_name, _ in normalized_refs]
    if declared_ref_names != sorted(set(declared_ref_names)):
        return ["evidence manifest scan refs must be unique and sorted"]
    scan_ref_commits = {commit for _, commit in normalized_refs}
    if scan_head not in scan_ref_commits:
        return ["evidence manifest scan head is not one of the scanned ref targets"]
    reachable_bytes = _run_git(repo, ["rev-list", *sorted(scan_ref_commits)])
    if reachable_bytes is None:
        return ["repository commit reachability inventory could not be completed"]
    try:
        reachable_commits = set(reachable_bytes.decode("ascii").splitlines())
    except UnicodeDecodeError:
        return ["repository commit reachability inventory is malformed"]

    policy_blob_oid = _run_git(repo, ["rev-parse", "--verify", f"{scan_head}:.gitleaks.toml"])
    if policy_blob_oid is None:
        return ["pinned Gitleaks policy config is missing from scan head"]
    policy_size = _run_git(repo, ["cat-file", "-s", policy_blob_oid.decode("ascii", "ignore").strip()])
    if policy_size is None:
        return ["pinned Gitleaks policy config size could not be verified"]
    try:
        policy_size_value = int(policy_size.decode("ascii").strip())
    except (UnicodeDecodeError, ValueError):
        return ["pinned Gitleaks policy config size is malformed"]
    if policy_size_value < 0 or policy_size_value > 2 * 1024 * 1024:
        return ["pinned Gitleaks policy config exceeds the evidence size limit"]
    policy_blob = _run_git(repo, ["cat-file", "blob", policy_blob_oid.decode("ascii", "ignore").strip()])
    if policy_blob is None or len(policy_blob) != policy_size_value:
        return ["pinned Gitleaks policy config could not be read completely"]
    if hashlib.sha256(policy_blob).hexdigest() != policy_config_digest:
        return ["pinned policy config digest does not match Git object bytes"]
    current_head_bytes = _run_git(repo, ["rev-parse", "--verify", "HEAD^{commit}"])
    if current_head_bytes is None:
        return ["current repository HEAD is not a readable Git commit"]
    current_head = current_head_bytes.decode("ascii", "ignore").strip()
    current_policy_oid = _run_git(repo, ["rev-parse", "--verify", f"{current_head}:.gitleaks.toml"])
    if current_policy_oid is None or current_policy_oid.decode("ascii", "ignore").strip() != policy_blob_oid.decode("ascii", "ignore").strip():
        return ["current repository policy config differs from the pinned scan snapshot"]
    working_policy = repo / ".gitleaks.toml"
    if working_policy.is_symlink() or not working_policy.is_file():
        return ["working tree Gitleaks policy config is missing or unsafe"]
    try:
        working_policy_bytes = working_policy.read_bytes()
    except OSError:
        return ["working tree Gitleaks policy config could not be read"]
    normalized_working_policy = working_policy_bytes.replace(bytes((13, 10)), bytes((10,)))
    if bytes((13,)) in normalized_working_policy:
        return ["working tree Gitleaks policy config has unsupported newline bytes"]
    if hashlib.sha256(normalized_working_policy).hexdigest() != policy_config_digest:
        return ["working tree Gitleaks policy config digest differs from the pinned snapshot"]
    try:
        policy_model = tomllib.loads(policy_blob.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        return ["pinned Gitleaks policy config is not valid UTF-8 TOML"]
    policy_allowlists = policy_model.get("allowlists") if isinstance(policy_model, dict) else None
    if not isinstance(policy_allowlists, list):
        return ["pinned Gitleaks policy config has no allowlists array"]
    entries_by_description: dict[str, list[dict]] = {}
    for entry in policy_allowlists:
        if isinstance(entry, dict) and isinstance(entry.get("description"), str):
            entries_by_description.setdefault(entry["description"], []).append(entry)

    errors: list[str] = []
    seen: set[tuple] = set()
    for index, record in enumerate(findings):
        label = f"findings[{index}]"
        if not isinstance(record, dict) or set(record) != _FINDING_FIELDS:
            errors.append(f"{label} has an invalid or secret-bearing schema")
            continue
        if not _valid_coordinate_identity(record):
            errors.append(f"{label} has an invalid full-coordinate source identity")
            continue
        identity = (
            record["commit"],
            record["path"],
            record["rule_id"],
            record["start_line"],
            record["start_column"],
            record["end_line"],
            record["end_column"],
        )
        if identity in seen:
            errors.append(f"{label} duplicates a full-coordinate identity")
            continue
        seen.add(identity)

        for field in ("blob_oid",):
            if not isinstance(record.get(field), str) or not _OBJECT_ID.fullmatch(record[field]):
                errors.append(f"{label} has an invalid {field}")
        for field in ("blob_sha256", "line_sha256", "allowlist_entry_sha256"):
            if not isinstance(record.get(field), str) or not _SHA256.fullmatch(record[field]):
                errors.append(f"{label} has an invalid {field}")
        for field in ("category", "rationale"):
            value = record.get(field)
            if (
                not isinstance(value, str)
                or not value
                or len(value) > 512
                or any(ord(character) < 32 or ord(character) == 127 for character in value)
            ):
                errors.append(f"{label} has an invalid {field}")
        if any(
            error.startswith(f"{label} has an invalid ")
            for error in errors[-5:]
        ):
            continue

        commit = record["commit"]
        path = record["path"]
        blob_oid = record["blob_oid"]
        rationale = record["rationale"]
        policy_matches = entries_by_description.get(rationale, [])
        if len(policy_matches) != 1:
            errors.append(f"{label} rationale does not identify exactly one pinned policy entry")
            continue
        policy_entry = policy_matches[0]
        policy_entry_digest = hashlib.sha256(
            json.dumps(
                policy_entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False
            ).encode("utf-8")
        ).hexdigest()
        if policy_entry_digest != record["allowlist_entry_sha256"]:
            errors.append(f"{label} allowlist entry digest does not match pinned policy")
            continue
        if (
            policy_entry.get("condition") != "AND"
            or policy_entry.get("commits") != [commit]
            or policy_entry.get("targetRules") != [record["rule_id"]]
            or policy_entry.get("regexTarget") != "line"
            or not isinstance(policy_entry.get("regexes"), list)
            or len(policy_entry["regexes"]) != 1
            or not isinstance(policy_entry["regexes"][0], str)
            or not isinstance(policy_entry.get("paths"), list)
            or not any(
                isinstance(pattern, str) and re.fullmatch(pattern, path)
                for pattern in policy_entry.get("paths", [])
            )
        ):
            errors.append(f"{label} policy entry scope does not match the finding identity")
            continue
        if commit not in evidence_commit_set:
            errors.append(f"{label} commit is not declared as a historical evidence commit")
            continue
        resolved_blob = _run_git(repo, ["rev-parse", "--verify", f"{commit}:{path}"])
        if resolved_blob is None or resolved_blob.decode("ascii", "ignore").strip() != blob_oid:
            errors.append(f"{label} commit/path does not resolve to the pinned blob")
            continue

        blob_size = _run_git(repo, ["cat-file", "-s", blob_oid])
        if blob_size is None:
            errors.append(f"{label} blob size could not be verified")
            continue
        try:
            size = int(blob_size.decode("ascii").strip())
        except (UnicodeDecodeError, ValueError):
            errors.append(f"{label} blob size is malformed")
            continue
        if size < 0 or size > _MAX_BLOB_BYTES:
            errors.append(f"{label} blob exceeds the evidence size limit")
            continue

        blob = _run_git(repo, ["cat-file", "blob", blob_oid])
        if blob is None or len(blob) != size:
            errors.append(f"{label} blob could not be read completely")
            continue
        if hashlib.sha256(blob).hexdigest() != record["blob_sha256"]:
            errors.append(f"{label} blob digest does not match Git object bytes")
            continue

        raw_lines = blob.split(b"\n") if blob else []
        has_trailing_lf = blob.endswith(b"\n")
        if has_trailing_lf:
            raw_lines.pop()
        source_lines = [
            line + (b"\n" if index < len(raw_lines) - 1 or has_trailing_lf else b"")
            for index, line in enumerate(raw_lines)
        ]
        line_number = record["start_line"]
        if line_number > len(source_lines):
            errors.append(f"{label} source line is outside the pinned blob")
            continue
        source_line = source_lines[line_number - 1]
        if hashlib.sha256(source_line).hexdigest() != record["line_sha256"]:
            errors.append(f"{label} source line digest does not match Git object bytes")
            continue
        line_content = source_line.rstrip(b"\r\n")
        if (
            record["start_column"] > len(line_content)
            or record["end_column"] > len(line_content) + 1
        ):
            errors.append(f"{label} coordinates exceed source line bounds")
            continue
        try:
            source_line_text = line_content.decode("utf-8")
        except UnicodeDecodeError:
            errors.append(f"{label} source line is not valid UTF-8 for a literal policy regex")
            continue
        expected_line_regex = r"^\s*" + _escape_re2_literal(source_line_text.lstrip()) + "$"
        observed_regex = policy_entry["regexes"][0]
        if observed_regex != expected_line_regex:
            errors.append(f"{label} policy regex does not equal the exact pinned source line")
            continue
        try:
            compiled_line_regex = re.compile(observed_regex)
        except re.error:
            errors.append(f"{label} policy regex is invalid")
            continue
        if (
            not compiled_line_regex.fullmatch(source_line_text)
            or not compiled_line_regex.fullmatch("\n" + source_line_text)
            or compiled_line_regex.fullmatch(source_line_text + "x")
        ):
            errors.append(f"{label} policy regex accepts a non-exact source-line mutation")

    return errors


def _report_identity(finding: object) -> tuple | None:
    if not isinstance(finding, dict):
        return None
    mapped = {
        "commit": finding.get("Commit"),
        "path": finding.get("File"),
        "rule_id": finding.get("RuleID"),
        "start_line": finding.get("StartLine"),
        "start_column": finding.get("StartColumn"),
        "end_line": finding.get("EndLine"),
        "end_column": finding.get("EndColumn"),
    }
    if not _valid_coordinate_identity(mapped):
        return None
    return (
        mapped["commit"],
        mapped["path"],
        mapped["rule_id"],
        mapped["start_line"],
        mapped["start_column"],
        mapped["end_line"],
        mapped["end_column"],
    )


def verify_scan_reports(
    full_report: object,
    replay_reports: object,
    manifest: object,
) -> list[str]:
    """Compare full-history findings with independently replayed commit reports.

    Replay entries are explicit {commit, findings} objects. Every manifest
    commit must have exactly one replay report, and every finding in that
    report must name that same commit. Only redacted-safe identity fields are
    read; secret-bearing Gitleaks fields are never copied into diagnostics.
    """
    from collections import Counter, defaultdict

    if not isinstance(manifest, dict) or set(manifest) != _ROOT_FIELDS:
        return ["evidence manifest has an invalid root schema"]
    expected_records = manifest.get("findings")
    if not isinstance(expected_records, list) or not expected_records:
        return ["evidence manifest findings must be a non-empty array"]

    expected = Counter()
    expected_by_commit: dict[str, Counter] = defaultdict(Counter)
    for index, record in enumerate(expected_records):
        if not isinstance(record, dict) or set(record) != _FINDING_FIELDS:
            return [f"findings[{index}] has an invalid or secret-bearing schema"]
        if not _valid_coordinate_identity(record):
            return [f"findings[{index}] has an invalid full-coordinate identity"]
        identity = (
            record["commit"],
            record["path"],
            record["rule_id"],
            record["start_line"],
            record["start_column"],
            record["end_line"],
            record["end_column"],
        )
        expected[identity] += 1
        expected_by_commit[record["commit"]][identity] += 1
    if any(count != 1 for count in expected.values()):
        return ["evidence manifest contains duplicate full-coordinate identities"]

    def collect(report: object, label: str) -> tuple[Counter, list[str]]:
        if not isinstance(report, list):
            return Counter(), [f"{label} must be a JSON array"]
        observed = Counter()
        malformed = 0
        for finding in report:
            identity = _report_identity(finding)
            if identity is None:
                malformed += 1
            else:
                observed[identity] += 1
        errors = []
        if malformed:
            errors.append(f"{label} contains malformed full-coordinate findings: {malformed}")
        duplicates = sum(count - 1 for count in observed.values() if count > 1)
        if duplicates:
            errors.append(f"{label} contains duplicate full-coordinate findings: {duplicates}")
        return observed, errors

    full_observed, errors = collect(full_report, "full-history report")
    if full_observed != expected:
        missing = sum((expected - full_observed).values())
        extra = sum((full_observed - expected).values())
        errors.append(
            f"full-history report identity mismatch: missing={missing}, unexpected={extra}"
        )

    if not isinstance(replay_reports, list) or not replay_reports:
        return errors + ["independent replay reports must be a non-empty array"]

    replay_observed = Counter()
    replayed_commits: set[str] = set()
    for index, replay in enumerate(replay_reports):
        label = f"replay report {index}"
        if not isinstance(replay, dict) or set(replay) != {"commit", "findings"}:
            errors.append(f"{label} has an invalid replay envelope")
            continue
        replay_commit = replay.get("commit")
        if not isinstance(replay_commit, str) or not _OBJECT_ID.fullmatch(replay_commit):
            errors.append(f"{label} has an invalid replay commit")
            continue
        if replay_commit in replayed_commits:
            errors.append(f"{label} duplicates a replay commit")
            continue
        replayed_commits.add(replay_commit)
        if replay_commit not in expected_by_commit:
            errors.append(f"{label} names an unexpected replay commit")
            continue

        observed, report_errors = collect(replay.get("findings"), label)
        errors.extend(report_errors)
        for identity in observed:
            if identity[0] != replay_commit:
                errors.append(f"{label} finding commit does not match replay commit")
        expected_for_commit = expected_by_commit[replay_commit]
        if observed != expected_for_commit:
            missing = sum((expected_for_commit - observed).values())
            extra = sum((observed - expected_for_commit).values())
            errors.append(
                f"{label} identity mismatch: missing={missing}, unexpected={extra}"
            )
        replay_observed.update(observed)

    missing_replay_commits = len(set(expected_by_commit) - replayed_commits)
    if missing_replay_commits:
        errors.append(f"independent replay is missing commit reports: {missing_replay_commits}")
    if replay_observed != expected:
        errors.append("aggregate independent replay identities do not equal the evidence manifest")
    if full_observed != replay_observed:
        errors.append("full-history and independent replay identities contradict each other")
    return errors


def verify_single_exception_report(report: object, expected_record: object) -> list[str]:
    """Require one isolated historical-exception scan to expose only its target."""
    if not isinstance(expected_record, dict) or set(expected_record) != _FINDING_FIELDS:
        return ["historical exception target has an invalid or secret-bearing schema"]
    if not _valid_coordinate_identity(expected_record):
        return ["historical exception target has an invalid full-coordinate identity"]
    expected = (
        expected_record["commit"],
        expected_record["path"],
        expected_record["rule_id"],
        expected_record["start_line"],
        expected_record["start_column"],
        expected_record["end_line"],
        expected_record["end_column"],
    )
    if not isinstance(report, list):
        return ["single-exception report must be a JSON array"]
    observed = []
    malformed = 0
    for finding in report:
        identity = _report_identity(finding)
        if identity is None:
            malformed += 1
        else:
            observed.append(identity)
    errors = []
    if malformed:
        errors.append(f"single-exception report contains malformed identities: {malformed}")
    if len(observed) != 1:
        errors.append(f"single-exception report must contain exactly one finding: observed={len(observed)}")
    elif observed[0] != expected:
        errors.append("single-exception report contains an unexpected finding identity")
    return errors
