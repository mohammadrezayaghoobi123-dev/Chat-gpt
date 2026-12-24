from __future__ import annotations

import argparse
import copy
import json
import tempfile
import os
import math
import pathlib
import re
import subprocess
import sys
import tomllib

EXPECTED_FIXTURES = {
    "Synthetic ephemeral HMAC test-key fixture from one historical identity test commit; restricted to that exact commit, file, and generic-api-key rule.": (
        "d5ffafb6df" "54e26189d8" "494548f769" "3fdcfdf108",
        "cloud-engineering-connector/test/orchestrator-worker-identity.test.js",
    ),
    "Synthetic ephemeral HMAC test-key fixture from one historical outbox publisher test commit; restricted to that exact commit, file, and generic-api-key rule.": (
        "a5c36d1c2e" "7461e38578" "a688133c79" "7f541b4b46",
        "cloud-engineering-connector/test/orchestrator-outbox-publisher.test.js",
    ),
}
FIXTURE_LINE = re.compile(r'const key = "([0-9a-f]{64})";')
EXPECTED_LINE_EXCEPTIONS = {
    "Historical Owner command idempotency fixture line 397 (167b6764).": ("167b676479" "f855a92d63" "b2aca575b8" "798128c143", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
    "Historical Owner command idempotency fixture line 516 (a5f3a65d).": ("a5f3a65dbe" "8e41d09c5d" "23131beca4" "eb73342fb2", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
    "Historical Owner command idempotency fixture line 516 (93214555).": ("93214555f5" "aa752a670c" "1c7c9a6d5f" "7b58f41cdf", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
    "Historical Owner command idempotency fixture line 397 (5a750037).": ("5a750037bc" "1bec098184" "b7890f66b4" "07582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 397),
    "Historical Owner command idempotency fixture line 516 (5a750037).": ("5a750037bc" "1bec098184" "b7890f66b4" "07582b94d8", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
    "Historical Owner command idempotency fixture line 516 (b12a3e06).": ("b12a3e068c" "8cba44039c" "f478f17481" "4fc1d8f6b5", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 516),
    "Synthetic Router previous-marker key in historical rotation test line 1805 (ab525a63).": ("ab525a6394" "8822e195cc" "74f63c3a6b" "4340f705db", "tools/9router-review/review.test.mjs", 1805),
    "Public ICU signing metadata line 32 (3082b80f).": ("3082b80fba" "f71685827b" "a63de882c3" "d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 32),
    "Public ICU signing metadata line 70 (3082b80f).": ("3082b80fba" "f71685827b" "a63de882c3" "d93083b96f", "docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md", 70),
    "Historical Owner command idempotency fixture line 1904 (0222e99d).": ("0222e99d94" "1ded0910ae" "4252f66b9d" "fb1dd39025", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1904),
    "Historical Owner command idempotency fixture line 1260 (75ca4409).": ("75ca440948" "7e887279b4" "5b66563c34" "6015ce2342", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1260),
    "Synthetic API_KEY placeholder comment line 1402 (04d76f8f).": ("04d76f8fd7" "34eaf4053c" "86461e1204" "caf18d9c9c", "cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js", 1402),
    "Computed scheduler idempotency identifier line 277 (2729a325).": ("2729a32599" "1c989cbab1" "82967135aa" "76f864ac29", "cloud-engineering-connector/worker.js", 277),
    "Public Staging OAuth KV namespace ID in historical contract test line 147 (1523614e).": ("1523614ee8" "9cf99fc31a" "6731b57eee" "d6fbf25bc2", "cloud-engineering-connector/test/staging-release-contract.test.js", 147),
    "Public Staging OAuth KV namespace ID in historical release contract line 192 (e06a5cc6).": ("e06a5cc6de" "17c3538916" "b687939899" "aa3e0b7915", "cloud-engineering-connector/staging-release-contract.js", 192),
    "Synthetic Scheduler crash-loop idempotency fixture line 546 (49fac6b5).": ("49fac6b519" "fcc69f4825" "d6a4c7cc2b" "8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 546),
    "Synthetic Scheduler crash-loop idempotency fixture line 567 (49fac6b5).": ("49fac6b519" "fcc69f4825" "d6a4c7cc2b" "8b6c3c0771", "cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js", 567),
    "Synthetic Gitleaks test marker line 11 (61b8d4cb).": ("61b8d4cbab" "25414695f5" "1fc1569b9e" "7f2155f003", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
    "Synthetic Gitleaks test marker line 11 (3c54bb9e).": ("3c54bb9e2c" "7e211c70df" "aa1597ad73" "72e73186c1", "security/tests/test_gitleaks_allowlist_behavior.sh", 11),
    "Public Git commit identifier in revalidation evidence line 112 (3694e1ad).": ("3694e1ada1" "f02acead5e" "ba2e334315" "3489c00f60", "docs/project-state/LIVE_REVALIDATION_2026-12-07.md", 112),
    "Synthetic Scheduler idempotency test inventory line 259 (b5715086).": ("b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 259),
    "Synthetic Scheduler idempotency test inventory line 260 (b5715086).": ("b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 260),
    "Synthetic Scheduler forged-intake test inventory line 261 (b5715086).": ("b571508615" "f552787108" "3100ec08c6" "8d764e88fe", "security/tests/test_gitleaks_allowlist_integrity.py", 261),
    "Synthetic Scheduler idempotency test value line 118 (da274eb8).": ("da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 118),
    "Synthetic Scheduler fetch idempotency test value line 160 (da274eb8).": ("da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 160),
    "Synthetic Scheduler forged-intake idempotency test value line 181 (da274eb8).": ("da274eb8ed" "472c543465" "205384df05" "72f37f6c0f", "cloud-engineering-connector/test/platform-admission-scheduler.test.js", 181),
    "Non-secret claim-key selector code line 222 (95910c4e).": ("95910c4e8f" "ce4906359e" "da25935734" "64c79f88ea", "cloud-engineering-connector/identity/tenant-directory-signer-assertion.js", 222),
    "Public Git commit identifier in OIDC execution ledger line 155 (1614dc26).": ("1614dc2685" "1bcf393853" "09d4883f99" "0a44d75fcd", "docs/security/2026-12-18-worker-access-oidc-integration-execution-ledger.md", 155),
    "Pinned generic-api-key rule digest assertion line 315 (a0eacc02).": ("a0eacc0256" "82d4f5dc17" "4a8f1344e3" "bb67974d23", "security/tests/test_full_history_scan_orchestration.py", 315),
    "Pinned generic-api-key rule digest assertion line 315 (fb79e2eb).": ("fb79e2eb4c" "a471356b41" "a4e605149b" "c906b7d47f", "security/tests/test_full_history_scan_orchestration.py", 315),
    "Historical generic-api-key rule pattern assertion line 315 (8d00c96d).": ("8d00c96d08" "17be5aa643" "7be9cf10cc" "05c7314575", "security/tests/test_full_history_scan_orchestration.py", 315),
    "Pinned generic-api-key rule digest constant line 458 (6cb32e78).": ("6cb32e784e" "ad2c2e7604" "093a8490e4" "d2cede46c0", "security/validate_gitleaks_allowlists.py", 458),
    "Pinned Gitleaks rule digest in independent source oracle line 28 (a72a50f7).": ("a72a50f796" "99b2cfc2a0" "597e1e987c" "b544a7d1f4", "security/run_gitleaks_line_necessity.py", 28),
    "Historical synthetic admission idempotency key line 94 (5cffd43).": ("5cffd43fab795a1e4462d5a57afb3237374fedeb", "cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js", 94),
}
EXPECTED_ALLOWLIST_COUNT = 50
RETIRED_REDUNDANT_ALLOWLISTS = {
    "Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only.": {
        "targetRules": ["generic-api-key"],
        "condition": "AND",
        "commits": ["916436f86dc076916bc5588a61b92e710a6680f9"],
        "paths": [r"^cloud-engineering-connector/cloudflare-test/orchestrator-ledger\.test\.js$"],
        "regexTarget": "line",
        "regexes": [r'''apiKey\s*:\s*["']must-not-persist["']'''],
    },
}
RETIRED_REDUNDANT_LEGACY_REGEXES = {
    "Synthetic idempotency test values, restricted to exact literals in one historical test file and commit.": {
        "targetRules": ["generic-api-key"],
        "condition": "AND",
        "commits": ["af1d557bd1de6b38856e931272130774130caca4"],
        "paths": [r"^cloud-engineering-connector/test/worker\\.test\\.js$"],
        "regexTarget": "line",
        "source_path": "cloud-engineering-connector/test/worker.test.js",
        "source_lines": [33, 90, 167, 194, 813, 887, 916, 947],
        "regexes": [
            r'''idempotency_key\\s*:\\s*["']worker-test-key-["']''',
            r'''idempotency_key\\s*:\\s*["']case-normalization-key-0001["']''',
            r'''idempotency_key\\s*:\\s*["']worker-recovery-0001["']''',
            r'''idempotency_key\\s*:\\s*["']branch-recovery-422-key-001["']''',
            r'''idempotency_key\\s*:\\s*["']fixed-commit-date-test-0001["']''',
            r'''idempotency_key\\s*:\\s*["']unknown-commit-replay-0001["']''',
            r'''idempotency_key\\s*:\\s*["']unknown-tree-replay-0001["']''',
            r'''idempotency_key\\s*:\\s*["']unknown-treewritten-replay-01["']''',
        ],
    },
    "Synthetic Queue-consumer event and idempotency identifiers in one historical unit-test commit; exact commit, file, and literals only.": {
        "targetRules": ["generic-api-key"],
        "condition": "AND",
        "commits": ["6dd3ef5270b89a8b76efaecf0f5c519d4dfe8eae"],
        "paths": [r"^cloud-engineering-connector/test/worker\\.test\\.js$"],
        "regexTarget": "line",
        "source_path": "cloud-engineering-connector/test/worker.test.js",
        "source_lines": [1497],
        "regexes": [
            r'''eventId\\s*:\\s*["']evt-consumer-00000001["']''',
        ],
    },
}
TRUSTED_BASELINE_COMMIT = "919b19ca3d" "3887352cde" "f06b03c668" "ead04fbce7"


def _invalid_regex(pattern: str) -> bool:
    try:
        re.compile(pattern)
    except re.error:
        return True
    return False


def _source_fixture_line(repo_root: pathlib.Path, commit: str, path: str) -> str | None:
    result = subprocess.run(
        ["git", "show", f"{commit}:{path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    matches = [line for line in result.stdout.splitlines() if FIXTURE_LINE.fullmatch(line)]
    return matches[0] if len(matches) == 1 else None



def _source_line_at(repo_root: pathlib.Path, commit: str, path: str, line_number: int) -> str | None:
    result = subprocess.run(
        ["git", "show", f"{commit}:{path}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    lines = result.stdout.splitlines()
    if line_number < 1 or line_number > len(lines):
        return None
    return lines[line_number - 1]


def _escape_re2_literal(value: str) -> str:
    meta = set(r"\.^$|?*+()[]{}")
    return "".join("\\" + char if char in meta else char for char in value)
def validate_config(config: dict, repo_root: pathlib.Path) -> list[str]:
    errors: list[str] = []
    allowlists = config.get("allowlists", [])
    if not isinstance(allowlists, list) or len(allowlists) != EXPECTED_ALLOWLIST_COUNT:
        errors.append("allowlist count changed; new exceptions require explicit review")
        return errors

    baseline_result = subprocess.run(
        ["git", "show", f"{TRUSTED_BASELINE_COMMIT}:.gitleaks.toml"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if baseline_result.returncode != 0:
        errors.append("trusted immutable Gitleaks baseline commit is unavailable")
        return errors
    try:
        baseline_config = tomllib.loads(baseline_result.stdout)
    except tomllib.TOMLDecodeError:
        errors.append("trusted origin/main Gitleaks baseline is invalid TOML")
        return errors
    baseline_allowlists = baseline_config.get("allowlists", [])
    baseline_legacy = [
        entry for entry in baseline_allowlists
        if entry.get("description") not in EXPECTED_FIXTURES
    ]
    retired_descriptions = set(RETIRED_REDUNDANT_ALLOWLISTS)
    current_descriptions = [entry.get("description") for entry in allowlists]
    if retired_descriptions & set(current_descriptions):
        errors.append("a reviewed redundant allowlist is still active")
        return errors
    for description, expected_entry in RETIRED_REDUNDANT_ALLOWLISTS.items():
        matches = [entry for entry in baseline_legacy if entry.get("description") == description]
        if len(matches) != 1:
            errors.append("retired allowlist is not uniquely present in the immutable baseline")
            return errors
        actual = {key: value for key, value in matches[0].items() if key != "description"}
        if actual != expected_entry:
            errors.append("retired allowlist baseline scope differs from the reviewed retirement record")
            return errors
    for description, retirement in RETIRED_REDUNDANT_LEGACY_REGEXES.items():
        matches = [entry for entry in baseline_legacy if entry.get("description") == description]
        if len(matches) != 1:
            errors.append("retired regex entry is not uniquely present in the immutable baseline")
            return errors
        baseline_entry = matches[0]
        expected_scope = {
            key: value for key, value in retirement.items()
            if key not in {"regexes", "source_path", "source_lines"}
        }
        actual_scope = {key: baseline_entry.get(key) for key in expected_scope}
        retired_patterns = retirement.get("regexes")
        source_lines = retirement.get("source_lines")
        source_path = retirement.get("source_path")
        if (
            actual_scope != expected_scope
            or not isinstance(retired_patterns, list)
            or not retired_patterns
            or len(retired_patterns) != len(set(retired_patterns))
            or not isinstance(source_lines, list)
            or len(source_lines) != len(retired_patterns)
            or not isinstance(source_path, str)
            or len(baseline_entry.get("regexes", [])) <= len(retired_patterns)
            or any(pattern not in baseline_entry.get("regexes", []) for pattern in retired_patterns)
            or re.fullmatch(expected_scope["paths"][0], source_path) is None
        ):
            errors.append("retired regex record differs from its immutable baseline scope or predicate inventory")
            return errors
        for pattern, line_number in zip(retired_patterns, source_lines):
            source_line = _source_line_at(repo_root, retirement["commits"][0], source_path, line_number)
            if source_line is None or re.search(pattern, source_line) is None:
                errors.append("retired regex is not bound to its exact historical source line")
                return errors

    current_legacy = [
        entry for entry in allowlists
        if entry.get("description") not in EXPECTED_FIXTURES
        and entry.get("description") not in EXPECTED_LINE_EXCEPTIONS
        and entry.get("description") not in retired_descriptions
    ]
    expected_current_legacy = copy.deepcopy([
        entry for entry in baseline_legacy
        if entry.get("description") not in retired_descriptions
    ])
    for entry in expected_current_legacy:
        retirement = RETIRED_REDUNDANT_LEGACY_REGEXES.get(entry.get("description"))
        if retirement:
            retired_patterns = set(retirement["regexes"])
            entry["regexes"] = [
                pattern for pattern in entry.get("regexes", [])
                if pattern not in retired_patterns
            ]
            if not entry["regexes"]:
                errors.append("regex retirement would leave an active legacy allowlist without a predicate")
                return errors
    if len(baseline_legacy) != 15 or len(current_legacy) != 14 or current_legacy != expected_current_legacy:
        errors.append("legacy main allowlists changed beyond the exact reviewed allowlist and predicate retirements")
        return errors

    descriptions = [entry.get("description") for entry in allowlists]
    if len(set(descriptions)) != len(descriptions):
        errors.append("allowlist descriptions must be unique")
        return errors

    for index, entry in enumerate(allowlists, start=1):
        prefix = f"allowlist {index}"
        if not isinstance(entry.get("targetRules"), list) or not entry["targetRules"] or any(not isinstance(rule, str) or not rule for rule in entry["targetRules"]):
            errors.append(f"{prefix}: targetRules must be non-empty")
        if entry.get("condition") != "AND":
            errors.append(f"{prefix}: condition must remain AND")
        commits = entry.get("commits")
        if not isinstance(commits, list) or not commits or any(
            not isinstance(commit, str) or re.fullmatch(r"[0-9a-f]{40}", commit) is None
            for commit in commits
        ):
            errors.append(f"{prefix}: commits must be pinned full Git SHAs")
        paths = entry.get("paths")
        if not isinstance(paths, list) or not paths or any(
            not isinstance(path, str) or not path.startswith("^") or not path.endswith("$")
            for path in paths
        ):
            errors.append(f"{prefix}: paths must be non-empty and anchored")
        elif any(_invalid_regex(path) for path in paths):
            errors.append(f"{prefix}: path regex is invalid")
        if entry.get("regexTarget") not in {"line", "secret"}:
            errors.append(f"{prefix}: regexTarget must be line or secret")
        regexes = entry.get("regexes")
        if not isinstance(regexes, list) or not regexes or any(
            not isinstance(pattern, str) or not pattern
            for pattern in regexes
        ):
            errors.append(f"{prefix}: regexes must be non-empty strings")
        elif any(_invalid_regex(pattern) for pattern in regexes):
            errors.append(f"{prefix}: regex pattern is invalid")

    matching_entries = [
        entry for entry in allowlists
        if entry.get("description") in EXPECTED_FIXTURES
    ]
    entries = {entry.get("description"): entry for entry in matching_entries}
    if len(matching_entries) != len(EXPECTED_FIXTURES) or set(entries) != set(EXPECTED_FIXTURES):
        return ["expected exactly two pinned synthetic HMAC fixture allowlists"]

    for description, (expected_commit, expected_path) in EXPECTED_FIXTURES.items():
        entry = entries[description]
        label = description
        if entry.get("targetRules") != ["generic-api-key"]:
            errors.append(f"{label}: targetRules must remain exactly generic-api-key")
        if entry.get("condition") != "AND":
            errors.append(f"{label}: condition must remain AND")
        if entry.get("commits") != [expected_commit]:
            errors.append(f"{label}: commit scope changed")
        escaped_path = expected_path.replace(".", r"\.")
        if entry.get("paths") != [f"^{escaped_path}$"]:
            errors.append(f"{label}: path scope changed or is not anchored")
        if entry.get("regexTarget") != "secret":
            errors.append(f"{label}: regexTarget must be secret")

        regexes = entry.get("regexes")
        if not isinstance(regexes, list) or len(regexes) != 1 or not isinstance(regexes[0], str):
            errors.append(f"{label}: exactly one literal-scoped regex is required")
            continue
        try:
            pattern = re.compile(regexes[0])
        except re.error:
            errors.append(f"{label}: regex is invalid")
            continue

        line = _source_fixture_line(repo_root, expected_commit, expected_path)
        if line is None:
            errors.append(f"{label}: pinned historical source fixture could not be verified")
            continue
        match = FIXTURE_LINE.fullmatch(line)
        assert match is not None
        try:
            marker = bytes.fromhex(match.group(1)).decode("ascii")
        except (ValueError, UnicodeDecodeError):
            marker = ""
        if marker != "0123456789abcdef" * 2:
            errors.append(f"{label}: historical fixture does not match the approved synthetic marker")
        expected_pattern = f"^{marker}$"
        if regexes[0] != expected_pattern:
            errors.append(f"{label}: regex must match only the exact decoded historical fixture secret")
        if not pattern.fullmatch(marker):
            errors.append(f"{label}: regex does not match the exact decoded Gitleaks fixture secret")
        replacement = "0" if marker[0] != "0" else "1"
        mutated_marker = replacement + marker[1:]
        if pattern.fullmatch(mutated_marker):
            errors.append(f"{label}: regex also matches a mutated decoded fixture and is not literal-scoped")
    line_entries = [
        entry for entry in allowlists
        if entry.get("description") in EXPECTED_LINE_EXCEPTIONS
    ]
    line_by_description = {entry.get("description"): entry for entry in line_entries}
    if len(line_entries) != len(EXPECTED_LINE_EXCEPTIONS) or set(line_by_description) != set(EXPECTED_LINE_EXCEPTIONS):
        errors.append(f"expected exactly {len(EXPECTED_LINE_EXCEPTIONS)} atomic historical line exceptions")
        return errors

    for description, (expected_commit, expected_path, line_number) in EXPECTED_LINE_EXCEPTIONS.items():
        entry = line_by_description[description]
        if entry.get("targetRules") != ["generic-api-key"]:
            errors.append(f"{description}: targetRules must remain exactly generic-api-key")
        if entry.get("condition") != "AND":
            errors.append(f"{description}: condition must remain AND")
        if entry.get("commits") != [expected_commit]:
            errors.append(f"{description}: exactly one pinned commit is required")
        escaped_path = expected_path.replace(".", r"\.")
        if entry.get("paths") != [f"^{escaped_path}$"]:
            errors.append(f"{description}: exact anchored path scope changed")
        if entry.get("regexTarget") != "line":
            errors.append(f"{description}: regexTarget must be line")
        regexes = entry.get("regexes")
        if not isinstance(regexes, list) or len(regexes) != 1 or not isinstance(regexes[0], str):
            errors.append(f"{description}: exactly one line regex is required")
            continue
        source_line = _source_line_at(repo_root, expected_commit, expected_path, line_number)
        if source_line is None:
            errors.append(f"{description}: pinned historical source line could not be verified")
            continue
        expected_pattern = r"^\s*" + _escape_re2_literal(source_line.lstrip()) + "$"
        if regexes[0] != expected_pattern:
            errors.append(f"{description}: regex must equal the exact pinned source line")
        try:
            pattern = re.compile(regexes[0])
        except re.error:
            errors.append(f"{description}: regex is invalid")
            continue
        if not pattern.fullmatch(source_line) or not pattern.fullmatch("\n" + source_line):
            errors.append(f"{description}: regex does not match the pinned source line")
        if pattern.fullmatch(source_line + "x"):
            errors.append(f"{description}: regex accepts a mutated source line")

    return errors


def diagnose_report(report: list[dict], config: dict) -> list[str]:
    diagnostics: list[str] = []
    entries = {
        entry.get("description"): entry
        for entry in config.get("allowlists", [])
        if entry.get("description") in EXPECTED_FIXTURES
    }
    for description, (expected_commit, expected_path) in EXPECTED_FIXTURES.items():
        entry = entries.get(description)
        label = description
        if entry is None:
            diagnostics.append(f"DIAGNOSTIC: {label}: allowlist=missing")
            continue
        source_text = subprocess.run(
            ["git", "show", f"{expected_commit}:{expected_path}"],
            cwd=pathlib.Path.cwd(),
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        source_lines = source_text.splitlines()
        source_locations = [
            index for index, source_line in enumerate(source_lines, start=1)
            if FIXTURE_LINE.fullmatch(source_line)
        ]
        if len(source_locations) != 1:
            diagnostics.append(f"DIAGNOSTIC: {label}: source_fixture=missing_or_ambiguous")
            continue
        expected_line = source_locations[0]
        candidates = [
            finding for finding in report
            if finding.get("Commit") == expected_commit
            and finding.get("File") == expected_path
            and finding.get("RuleID") == "generic-api-key"
            and finding.get("StartLine") == expected_line
        ]
        if not candidates:
            diagnostics.append(f"DIAGNOSTIC: {label}: finding=absent")
            continue
        for finding in candidates:
            rule_match = finding.get("RuleID") in entry.get("targetRules", [])
            commit_match = finding.get("Commit") in entry.get("commits", [])
            path_match = any(
                re.search(pattern, finding.get("File", "")) is not None
                for pattern in entry.get("paths", [])
            )
            target_field = {
                "line": "Line",
                "match": "Match",
            }.get(entry.get("regexTarget"), "Secret")
            target = finding.get(target_field) or ""
            source_line = _source_fixture_line(pathlib.Path.cwd(), expected_commit, expected_path) or ""
            source_match = FIXTURE_LINE.fullmatch(source_line)
            source_key = source_match.group(1) if source_match else ""
            finding_secret = finding.get("Secret") or ""
            finding_match = finding.get("Match") or ""
            try:
                decoded_marker = bytes.fromhex(source_key).decode("ascii")
            except (ValueError, UnicodeDecodeError):
                decoded_marker = ""
            secret_matches_decoded = finding_secret == decoded_marker
            match_matches_decoded = finding_match == f'key = "{decoded_marker}"'
            redacted = target == "REDACTED" or "REDACTED" in finding_match
            regex_match = None if redacted else any(
                re.search(pattern, target) is not None
                for pattern in entry.get("regexes", [])
            )
            if redacted:
                allowed = None
            elif entry.get("condition") == "AND":
                allowed = rule_match and commit_match and path_match and bool(regex_match)
            else:
                allowed = False
            regex_label = "redacted" if redacted else str(regex_match)
            allowed_label = "unverifiable" if allowed is None else str(allowed)
            diagnostics.append(
                f"DIAGNOSTIC: {label}: rule={rule_match} commit={commit_match} "
                f"path={path_match} regex={regex_label} allowed={allowed_label} "
                f"secret_length={len(finding_secret)} match_length={len(finding_match)} "
                f"line_length={len(finding.get('Line') or '')} "
                f"secret_decoded={secret_matches_decoded} match_decoded={match_matches_decoded}"
            )
    return diagnostics




def build_necessity_config(config: dict) -> dict:
    """Remove only the pinned historical line exceptions for necessity testing."""
    if not isinstance(config, dict):
        raise ValueError("necessity config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("necessity config allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if len(descriptions) != len(set(descriptions)):
        raise ValueError("necessity config contains duplicate allowlist descriptions")
    expected = set(EXPECTED_LINE_EXCEPTIONS)
    observed = {description for description in descriptions if description in expected}
    if observed != expected:
        raise ValueError(f"necessity config must contain all {len(expected)} exact pinned line exceptions")
    reduced = json.loads(json.dumps(config))
    reduced_allowlists = reduced["allowlists"]
    reduced["allowlists"] = [
        item for item in reduced_allowlists
        if item.get("description") not in expected
    ]
    if len(reduced_allowlists) - len(reduced["allowlists"]) != len(expected):
        raise ValueError(f"necessity config must remove exactly {len(expected)} pinned line exceptions")
    if len(reduced["allowlists"]) != 16:
        raise ValueError("necessity config must retain 14 baseline entries, 2 synthetic fixtures, and no retired entry")
    return reduced



def build_single_exception_necessity_config(config: dict, description: str) -> dict:
    """Remove exactly one reviewed line exception while preserving every other policy."""
    if description not in EXPECTED_LINE_EXCEPTIONS:
        raise ValueError("necessity exception is not in the reviewed pinned inventory")
    if not isinstance(config, dict):
        raise ValueError("necessity config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("necessity config allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if len(descriptions) != len(set(descriptions)):
        raise ValueError("necessity config contains duplicate allowlist descriptions")
    if len(allowlists) != EXPECTED_ALLOWLIST_COUNT:
        raise ValueError("necessity config inventory count changed")
    observed = {item for item in descriptions if item in EXPECTED_LINE_EXCEPTIONS}
    if observed != set(EXPECTED_LINE_EXCEPTIONS):
        raise ValueError("necessity config must contain every reviewed line exception")
    if descriptions.count(description) != 1:
        raise ValueError("necessity exception must occur exactly once")
    reduced = copy.deepcopy(config)
    reduced["allowlists"] = [
        item for item in reduced["allowlists"]
        if item.get("description") != description
    ]
    if len(reduced["allowlists"]) != EXPECTED_ALLOWLIST_COUNT - 1:
        raise ValueError("single-exception config must remove exactly one policy entry")
    return reduced


def verify_single_exception_necessity_report(
    report: object, *, commit: str, path: str, line_number: int
) -> list[str]:
    """Require one causal finding at the independently pinned commit/path/line."""
    if not isinstance(report, list):
        return ["causal necessity report must be a JSON array"]
    if len(report) != 1:
        return [f"causal necessity scan must expose exactly one finding; observed {len(report)}"]
    identity = canonical_finding_identity(report[0])
    if identity is None:
        return ["causal necessity finding has malformed full coordinates"]
    observed_commit, observed_path, rule, observed_line, _start_col, _end_line, _end_col = identity
    if (
        observed_commit != commit
        or observed_path != path
        or rule != "generic-api-key"
        or observed_line != line_number
    ):
        return ["causal necessity finding does not match the pinned commit/path/rule/line"]
    return []


def build_single_legacy_allowlist_necessity_config(config: dict, description: str) -> dict:
    """Remove exactly one trusted legacy allowlist, preserving all other policy entries."""
    if not isinstance(config, dict):
        raise ValueError("legacy necessity config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("legacy necessity allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if len(descriptions) != len(set(descriptions)):
        raise ValueError("legacy necessity config contains duplicate descriptions")
    if len(allowlists) != EXPECTED_ALLOWLIST_COUNT:
        raise ValueError("legacy necessity policy inventory count changed")
    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy = [item for item in allowlists if item.get("description") not in excluded]
    if len(legacy) != 14:
        raise ValueError("legacy necessity inventory must contain exactly the 14 active trusted baseline entries")
    if description not in {item.get("description") for item in legacy}:
        raise ValueError("requested entry is not one of the trusted legacy allowlists")
    reduced = copy.deepcopy(config)
    reduced["allowlists"] = [
        item for item in reduced["allowlists"]
        if item.get("description") != description
    ]
    if len(reduced["allowlists"]) != EXPECTED_ALLOWLIST_COUNT - 1:
        raise ValueError("legacy necessity config must remove exactly one allowlist")
    return reduced


def build_isolated_legacy_regex_necessity_config(
    config: dict, description: str, regex_index: int | None
) -> dict:
    """Isolate one trusted legacy entry and remove one predicate without cross-entry masking."""
    if not isinstance(config, dict):
        raise ValueError("legacy regex necessity config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("legacy regex necessity allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if len(descriptions) != len(set(descriptions)) or len(allowlists) != EXPECTED_ALLOWLIST_COUNT:
        raise ValueError("legacy regex necessity policy inventory is not exact")
    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy = [item for item in allowlists if item.get("description") not in excluded]
    if len(legacy) != 14:
        raise ValueError("legacy regex necessity inventory must contain exactly 14 active entries")
    target = next((item for item in legacy if item.get("description") == description), None)
    if target is None:
        raise ValueError("requested entry is not one of the trusted legacy allowlists")
    regexes = target.get("regexes")
    if not isinstance(regexes, list) or not regexes or any(not isinstance(item, str) or not item for item in regexes):
        raise ValueError("trusted legacy entry has no valid regex predicate inventory")
    reduced = copy.deepcopy(config)
    if regex_index is None:
        reduced["allowlists"] = []
        return reduced
    if type(regex_index) is not int or not 0 <= regex_index < len(regexes):
        raise ValueError("requested legacy regex index is outside the pinned predicate inventory")
    if len(regexes) <= 1:
        raise ValueError("cannot remove the final regex while retaining commit/path allowlist scope")
    isolated = copy.deepcopy(target)
    isolated["regexes"] = [
        pattern for index, pattern in enumerate(regexes) if index != regex_index
    ]
    reduced["allowlists"] = [isolated]
    return reduced


def build_single_legacy_regex_necessity_config(
    config: dict, description: str, regex_index: int
) -> dict:
    """Remove exactly one predicate from one trusted legacy entry, preserving every other policy scope."""
    if not isinstance(config, dict):
        raise ValueError("legacy regex necessity config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("legacy regex necessity allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if len(descriptions) != len(set(descriptions)) or len(allowlists) != EXPECTED_ALLOWLIST_COUNT:
        raise ValueError("legacy regex necessity policy inventory is not exact")
    excluded = set(EXPECTED_FIXTURES) | set(EXPECTED_LINE_EXCEPTIONS)
    legacy = [item for item in allowlists if item.get("description") not in excluded]
    if len(legacy) != 14:
        raise ValueError("legacy regex necessity inventory must contain exactly 14 active entries")
    target = next((item for item in legacy if item.get("description") == description), None)
    if target is None:
        raise ValueError("requested entry is not one of the trusted legacy allowlists")
    regexes = target.get("regexes")
    if not isinstance(regexes, list) or not regexes or any(not isinstance(item, str) or not item for item in regexes):
        raise ValueError("trusted legacy entry has no valid regex predicate inventory")
    if type(regex_index) is not int or not 0 <= regex_index < len(regexes):
        raise ValueError("requested legacy regex index is outside the pinned predicate inventory")
    if len(regexes) <= 1:
        raise ValueError("cannot remove the final regex while retaining commit/path allowlist scope")
    reduced = copy.deepcopy(config)
    selected = next(item for item in reduced["allowlists"] if item.get("description") == description)
    selected["regexes"] = [
        pattern for index, pattern in enumerate(regexes) if index != regex_index
    ]
    for field in ("commits", "paths", "targetRules", "condition", "regexTarget"):
        if selected.get(field) != target.get(field):
            raise ValueError("legacy regex necessity isolation changed a trusted scope")
    if (
        len(reduced["allowlists"]) != EXPECTED_ALLOWLIST_COUNT
        or selected["regexes"] != [
            pattern for index, pattern in enumerate(regexes) if index != regex_index
        ]
        or len(selected["regexes"]) != len(regexes) - 1
    ):
        raise ValueError("legacy regex necessity isolation retained an invalid policy shape")
    return reduced


def verify_legacy_allowlist_necessity_report(
    report: object, *, commit: str, entry: object,
    repo_root: pathlib.Path | None = None,
) -> list[str]:
    """Require findings to match the removed entry's commit, path, rule, and literal source predicate."""
    if not isinstance(entry, dict):
        return ["legacy necessity policy entry is malformed"]
    commits = entry.get("commits")
    paths = entry.get("paths")
    rules = entry.get("targetRules")
    if (
        not isinstance(commits, list) or commit not in commits
        or not isinstance(paths, list) or not paths
        or not isinstance(rules, list) or not rules
    ):
        return ["legacy necessity scope is malformed or does not include the scanned commit"]
    if not isinstance(report, list) or not report:
        return ["legacy necessity scan did not expose a finding for the removed entry"]
    regex_target = entry.get("regexTarget")
    regexes = entry.get("regexes")
    if repo_root is not None:
        if regex_target != "line" or not isinstance(regexes, list) or not regexes:
            return ["legacy necessity requires a non-empty line-scoped regex predicate"]
        if any(not isinstance(pattern, str) or not pattern for pattern in regexes):
            return ["legacy necessity regex predicate is malformed"]
        try:
            for pattern in regexes:
                re.compile(pattern)
        except re.error:
            return ["legacy necessity regex predicate is invalid"]

    from collections import Counter
    observed: Counter = Counter()
    source_cache: dict[tuple[str, str], list[str]] = {}
    for finding in report:
        identity = canonical_finding_identity(finding)
        if identity is None:
            return ["legacy necessity report contains malformed full-coordinate findings"]
        found_commit, found_path, found_rule, start_line, _start_col, end_line, _end_col = identity
        if found_commit != commit:
            return ["legacy necessity report contains a finding from another commit"]
        if found_rule not in rules:
            return ["legacy necessity report contains a finding outside the entry's rule scope"]
        if (
            found_path.startswith("/")
            or "\\" in found_path
            or any(part in {"", ".", ".."} for part in found_path.split("/"))
            or any(ord(char) < 32 or ord(char) == 127 for char in found_path)
        ):
            return ["legacy necessity report contains an unsafe repository path"]
        try:
            path_matches = any(re.fullmatch(pattern, found_path) for pattern in paths)
        except (TypeError, re.error):
            return ["legacy necessity entry contains an invalid path expression"]
        if not path_matches:
            return ["legacy necessity report contains a finding outside the entry's path scope"]
        if repo_root is not None:
            if regex_target != "line" or end_line != start_line:
                return ["legacy necessity finding is not confined to one source line"]
            source_key = (found_commit, found_path)
            if source_key not in source_cache:
                source = subprocess.run(
                    ["git", "show", f"{found_commit}:{found_path}"],
                    cwd=repo_root,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if source.returncode != 0:
                    return ["legacy necessity source object could not be read"]
                source_cache[source_key] = source.stdout.splitlines()
            source_lines = source_cache[source_key]
            if start_line < 1 or start_line > len(source_lines):
                return ["legacy necessity finding line is outside the pinned source object"]
            source_line = source_lines[start_line - 1]
            try:
                predicate_matches = any(re.search(pattern, source_line) for pattern in regexes)
            except re.error:
                return ["legacy necessity regex predicate is invalid"]
            if not predicate_matches:
                return ["legacy necessity finding does not match the removed entry's exact source-line predicate"]
        observed[identity] += 1
    if any(count != 1 for count in observed.values()):
        return ["legacy necessity report contains duplicate full-coordinate findings"]
    return []


def verify_baseline_report(report: object) -> list[str]:
    """Require a valid, empty Gitleaks JSON array before downstream diagnostics."""
    if not isinstance(report, list):
        return ["baseline report must be a JSON array"]
    if report:
        return [f"baseline scan must be clean; report contains {len(report)} finding records"]
    return []


def canonical_finding_identity(finding: object) -> tuple[str, str, str, int, int, int, int] | None:
    """Return the full, redacted-safe Gitleaks Finding identity.

    Identity is (Commit, File, RuleID, StartLine, StartColumn, EndLine, EndColumn).
    Gitleaks JSON Finding exposes all four source coordinates; omitting any of
    them can conflate distinct matches in the same file and line.
    """
    if not isinstance(finding, dict):
        return None

    commit = finding.get("Commit")
    path = finding.get("File")
    rule = finding.get("RuleID")
    coordinates = (
        finding.get("StartLine"),
        finding.get("StartColumn"),
        finding.get("EndLine"),
        finding.get("EndColumn"),
    )
    if (
        not isinstance(commit, str)
        or re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit) is None
        or not isinstance(path, str)
        or not path
        or path.startswith("/")
        or "\\x00" in path
        or not isinstance(rule, str)
        or not rule
    ):
        return None
    if any(type(value) is not int or value < 1 for value in coordinates):
        return None

    start_line, start_column, end_line, end_column = coordinates
    if end_line < start_line:
        return None
    if end_line == start_line and end_column <= start_column:
        return None

    return (
        commit,
        path,
        rule,
        start_line,
        start_column,
        end_line,
        end_column,
    )


def verify_necessity_report(report: object, expected_findings: object) -> list[str]:
    """Compare redacted findings with an independently reviewed full-coordinate manifest.

    The expected manifest is an array of Gitleaks-shaped records containing only
    the seven canonical identity fields. Secret, Match, Line, author, and message
    fields are neither required nor emitted. The manifest must bind exactly one
    full-coordinate identity to each pinned historical line exception.
    """
    from collections import Counter

    if not isinstance(expected_findings, list):
        return ["necessity manifest must be a JSON array of full-coordinate findings"]
    if len(expected_findings) != len(EXPECTED_LINE_EXCEPTIONS):
        return [
            "necessity manifest must contain exactly "
            f"{len(EXPECTED_LINE_EXCEPTIONS)} full-coordinate findings"
        ]

    expected = Counter()
    expected_source_keys = Counter()
    expected_errors = 0
    manifest_fields = {
        "Commit", "File", "RuleID", "StartLine",
        "StartColumn", "EndLine", "EndColumn",
    }
    for finding in expected_findings:
        if not isinstance(finding, dict) or set(finding) != manifest_fields:
            expected_errors += 1
            continue
        identity = canonical_finding_identity(finding)
        if identity is None:
            expected_errors += 1
            continue
        commit, path, rule, start_line, _start_column, _end_line, _end_column = identity
        expected[(identity)] += 1
        expected_source_keys[(commit, path, start_line, rule)] += 1

    pinned_source_keys = Counter(
        (commit, path, line_number, "generic-api-key")
        for commit, path, line_number in EXPECTED_LINE_EXCEPTIONS.values()
    )
    errors: list[str] = []
    if expected_errors:
        errors.append(f"necessity manifest contains malformed full-coordinate records: {expected_errors}")
    if any(count != 1 for count in expected.values()):
        errors.append("necessity manifest contains duplicate full-coordinate identities")
    if expected_source_keys != pinned_source_keys:
        errors.append(f"necessity manifest does not bind exactly to the {len(EXPECTED_LINE_EXCEPTIONS)} pinned commit/path/line/rule records")
    if errors:
        return errors

    if not isinstance(report, list):
        return ["necessity report must be a JSON array"]

    observed = Counter()
    malformed = 0
    for finding in report:
        identity = canonical_finding_identity(finding)
        if identity is None:
            malformed += 1
            continue
        observed[identity] += 1

    if malformed:
        errors.append(f"necessity report contains malformed full-coordinate records: {malformed}")
    missing = sum((expected - observed).values())
    extra = sum((observed - expected).values())
    duplicate = sum(count - 1 for count in observed.values() if count > 1)
    if duplicate:
        errors.append(f"necessity report contains duplicate full-coordinate findings: {duplicate}")
    if missing:
        errors.append(f"necessity report is missing expected full-coordinate findings: {missing}")
    if extra:
        errors.append(f"necessity report contains unexpected full-coordinate findings: {extra}")
    if sum(observed.values()) + malformed != len(EXPECTED_LINE_EXCEPTIONS):
        errors.append(
            "necessity report must contain exactly "
            f"{len(EXPECTED_LINE_EXCEPTIONS)} records, observed {sum(observed.values()) + malformed}"
        )
    return errors


def build_remerge_config(config: dict, merge_sha: str) -> tuple[dict, int]:
    """Bind commit-scoped allowlists to one externally verified merge SHA.

    Gitleaks' --diff-merges=remerge report omits Commit. This transformation is
    safe only when the caller scans exactly one merge SHA per invocation: remove
    the commit predicate only from allowlists that explicitly name that SHA,
    while preserving rule, path, line-regex, and all other predicates.
    """
    if not isinstance(merge_sha, str) or re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", merge_sha) is None:
        raise ValueError("merge_sha must be a lowercase SHA-1 or SHA-256 object ID")
    if not isinstance(config, dict):
        raise ValueError("config must be a mapping")

    transformed = copy.deepcopy(config)
    allowlists = transformed.get("allowlists")
    if not isinstance(allowlists, list):
        raise ValueError("config allowlists must be a list")

    adjusted = 0
    for entry in allowlists:
        if not isinstance(entry, dict):
            raise ValueError("every allowlist entry must be a mapping")
        commits = entry.get("commits")
        if isinstance(commits, list) and merge_sha in commits:
            # The scanner's git revision range is exactly <merge_sha>^!.
            # Therefore removing this one predicate cannot broaden the scan to
            # any other commit; all remaining predicates stay unchanged.
            del entry["commits"]
            adjusted += 1
    return transformed, adjusted


_GITLEAKS_TOP_LEVEL_FIELDS = {
    "title", "description", "extend", "rules", "allowlist", "allowlists", "minVersion",
}
_GITLEAKS_EXTEND_FIELDS = {"path", "url", "useDefault", "disabledRules"}
_GITLEAKS_RULE_FIELDS = {
    "id", "description", "path", "regex", "secretGroup", "entropy",
    "keywords", "tags", "allowlist", "allowlists", "required", "skipReport",
}
_GITLEAKS_RULE_ALLOWLIST_FIELDS = {
    "description", "condition", "commits", "paths", "regexTarget", "regexes", "stopWords",
}
_GITLEAKS_GLOBAL_ALLOWLIST_FIELDS = _GITLEAKS_RULE_ALLOWLIST_FIELDS | {"targetRules"}
_GITLEAKS_REQUIRED_FIELDS = {"id", "withinLines", "withinColumns"}


def _validate_toml_table(
    value: object,
    *,
    label: str,
    allowed_fields: set[str],
) -> dict:
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a TOML table")
    unknown = set(value) - allowed_fields
    if unknown:
        raise ValueError(f"{label} contains unsupported field(s): {', '.join(sorted(unknown))}")
    return value


def _validate_string_field(table: dict, key: str, label: str) -> None:
    if key in table and not isinstance(table[key], str):
        raise ValueError(f"{label}.{key} must be a string")


def _validate_string_array_field(table: dict, key: str, label: str) -> None:
    if key in table:
        value = table[key]
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            raise ValueError(f"{label}.{key} must be an array of strings")


def _validate_rule_allowlist(value: object, *, label: str) -> None:
    table = _validate_toml_table(
        value, label=label, allowed_fields=_GITLEAKS_RULE_ALLOWLIST_FIELDS
    )
    for key in ("description", "condition", "regexTarget"):
        _validate_string_field(table, key, label)
    if "condition" in table and table["condition"].upper() not in {"", "AND", "&&", "OR", "||"}:
        raise ValueError(f"{label}.condition is not supported by Gitleaks v8.30.1")
    if "regexTarget" in table and table["regexTarget"] not in {"", "secret", "match", "line"}:
        raise ValueError(f"{label}.regexTarget is not supported by Gitleaks v8.30.1")
    for key in ("commits", "paths", "regexes", "stopWords"):
        _validate_string_array_field(table, key, label)


def _validate_global_allowlist(value: object, *, label: str) -> None:
    table = _validate_toml_table(
        value, label=label, allowed_fields=_GITLEAKS_GLOBAL_ALLOWLIST_FIELDS
    )
    for key in ("description", "condition", "regexTarget"):
        _validate_string_field(table, key, label)
    if "condition" in table and table["condition"].upper() not in {"", "AND", "&&", "OR", "||"}:
        raise ValueError(f"{label}.condition is not supported by Gitleaks v8.30.1")
    if "regexTarget" in table and table["regexTarget"] not in {"", "secret", "match", "line"}:
        raise ValueError(f"{label}.regexTarget is not supported by Gitleaks v8.30.1")
    for key in ("targetRules", "commits", "paths", "regexes", "stopWords"):
        _validate_string_array_field(table, key, label)


def _validate_gitleaks_toml_model(config: object) -> dict:
    """Reject schema drift before serializing; never silently drop TOML fields."""
    root = _validate_toml_table(
        config, label="Gitleaks configuration", allowed_fields=_GITLEAKS_TOP_LEVEL_FIELDS
    )
    for key in ("title", "description", "minVersion"):
        _validate_string_field(root, key, "Gitleaks configuration")

    if "allowlist" in root and "allowlists" in root:
        raise ValueError("deprecated allowlist cannot be combined with allowlists")
    if "extend" in root:
        extend = _validate_toml_table(
            root["extend"], label="extend", allowed_fields=_GITLEAKS_EXTEND_FIELDS
        )
        if extend.get("useDefault") is True and extend.get("path"):
            raise ValueError("extend.path and extend.useDefault cannot be set together")
        for key in ("path", "url"):
            _validate_string_field(extend, key, "extend")
        if "useDefault" in extend and not isinstance(extend["useDefault"], bool):
            raise ValueError("extend.useDefault must be a boolean")
        _validate_string_array_field(extend, "disabledRules", "extend")

    if "rules" in root:
        rules = root["rules"]
        if not isinstance(rules, list):
            raise ValueError("rules must be an array of tables")
        for index, value in enumerate(rules, start=1):
            label = f"rules[{index}]"
            rule = _validate_toml_table(
                value, label=label, allowed_fields=_GITLEAKS_RULE_FIELDS
            )
            for key in ("id", "description", "path", "regex"):
                _validate_string_field(rule, key, label)
            for key in ("keywords", "tags"):
                _validate_string_array_field(rule, key, label)
            if "secretGroup" in rule and (
                type(rule["secretGroup"]) is not int or rule["secretGroup"] < 0
            ):
                raise ValueError(f"{label}.secretGroup must be a non-negative integer")
            if "entropy" in rule and (
                isinstance(rule["entropy"], bool)
                or not isinstance(rule["entropy"], (int, float))
                or not math.isfinite(float(rule["entropy"]))
            ):
                raise ValueError(f"{label}.entropy must be a finite number")
            if "skipReport" in rule and not isinstance(rule["skipReport"], bool):
                raise ValueError(f"{label}.skipReport must be a boolean")
            if "allowlist" in rule and "allowlists" in rule:
                raise ValueError(
                    f"{label}.allowlist cannot be combined with {label}.allowlists"
                )
            if "allowlist" in rule:
                _validate_rule_allowlist(rule["allowlist"], label=f"{label}.allowlist")
            if "allowlists" in rule:
                nested = rule["allowlists"]
                if not isinstance(nested, list):
                    raise ValueError(f"{label}.allowlists must be an array of tables")
                for nested_index, item in enumerate(nested, start=1):
                    _validate_rule_allowlist(
                        item, label=f"{label}.allowlists[{nested_index}]"
                    )
            if "required" in rule:
                required = rule["required"]
                if not isinstance(required, list):
                    raise ValueError(f"{label}.required must be an array of tables")
                for required_index, item in enumerate(required, start=1):
                    required_label = f"{label}.required[{required_index}]"
                    required_table = _validate_toml_table(
                        item, label=required_label, allowed_fields=_GITLEAKS_REQUIRED_FIELDS
                    )
                    _validate_string_field(required_table, "id", required_label)
                    for numeric_key in ("withinLines", "withinColumns"):
                        if numeric_key in required_table and (
                            type(required_table[numeric_key]) is not int
                            or required_table[numeric_key] < 0
                        ):
                            raise ValueError(
                                f"{required_label}.{numeric_key} must be a non-negative integer"
                            )

    if "allowlist" in root:
        _validate_global_allowlist(root["allowlist"], label="allowlist")
    if "allowlists" in root:
        allowlists = root["allowlists"]
        if not isinstance(allowlists, list):
            raise ValueError("allowlists must be an array of tables")
        for index, item in enumerate(allowlists, start=1):
            _validate_global_allowlist(item, label=f"allowlists[{index}]")
    return root


def _toml_key(value: object) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError("TOML keys must be non-empty strings")
    return json.dumps(value, ensure_ascii=False)


def _toml_inline_value(value: object) -> str:
    """Encode TOML values recursively; JSON object syntax is not TOML inline-table syntax."""
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) is int:
        return str(value)
    if type(value) is float:
        if not math.isfinite(value):
            raise ValueError("TOML floating-point values must be finite")
        return repr(value)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_inline_value(item) for item in value) + "]"
    if isinstance(value, dict):
        entries = [
            f"{_toml_key(key)} = {_toml_inline_value(item)}"
            for key, item in value.items()
        ]
        return "{ " + ", ".join(entries) + " }" if entries else "{}"
    raise ValueError(f"unsupported TOML value type: {type(value).__name__}")


def _append_inline_table(lines: list[str], key: str, value: dict) -> None:
    lines.extend(["", f"[{key}]"])
    for field, item in value.items():
        lines.append(f"{_toml_key(field)} = {_toml_inline_value(item)}")


def _append_array_of_tables(lines: list[str], key: str, value: list[dict]) -> None:
    if not value:
        lines.append(f"{key} = []")
        return
    for table in value:
        lines.extend(["", f"[[{key}]]"])
        for field, item in table.items():
            lines.append(f"{_toml_key(field)} = {_toml_inline_value(item)}")


def _first_toml_difference(left: object, right: object, path: str = "$") -> str | None:
    """Return a structural path only; never include potentially sensitive values."""
    if left == right:
        return None
    if isinstance(left, dict) and isinstance(right, dict):
        left_keys = set(left)
        right_keys = set(right)
        missing = sorted(left_keys - right_keys)
        extra = sorted(right_keys - left_keys)
        if missing:
            return f"{path}.{missing[0]} (missing after parse)"
        if extra:
            return f"{path}.{extra[0]} (unexpected after parse)"
        for key in sorted(left_keys):
            difference = _first_toml_difference(left[key], right[key], f"{path}.{key}")
            if difference:
                return difference
        return path
    if isinstance(left, list) and isinstance(right, list):
        if len(left) != len(right):
            return f"{path} (array length {len(left)} != {len(right)})"
        for index, (left_item, right_item) in enumerate(zip(left, right)):
            difference = _first_toml_difference(left_item, right_item, f"{path}[{index}]")
            if difference:
                return difference
        return path
    return f"{path} (type {type(left).__name__} != {type(right).__name__})"


def write_toml_config(config: dict, destination: pathlib.Path) -> None:
    """Serialize a supported Gitleaks v8.30.1 config without lossy field filtering.

    The output is reparsed and compared with the complete input model before an
    atomic replacement. Unknown fields or unsupported types fail before the
    destination is modified.
    """
    root = _validate_gitleaks_toml_model(config)
    lines: list[str] = []
    for key in ("title", "description", "minVersion"):
        if key in root:
            lines.append(f"{key} = {_toml_inline_value(root[key])}")

    # Root-level empty arrays must be emitted before the first TOML table.
    # Otherwise an empty root allowlists array written after [extend] is parsed
    # as extend.allowlists, changing the scope of the configuration.
    for key in ("rules", "allowlists"):
        if key in root and not root[key]:
            lines.append(f"{key} = []")

    if "extend" in root:
        _append_inline_table(lines, "extend", root["extend"])
    if "allowlist" in root:
        _append_inline_table(lines, "allowlist", root["allowlist"])
    if "rules" in root and root["rules"]:
        _append_array_of_tables(lines, "rules", root["rules"])
    if "allowlists" in root and root["allowlists"]:
        _append_array_of_tables(lines, "allowlists", root["allowlists"])

    serialized = "\n".join(lines) + ("\n" if lines else "")
    try:
        reparsed = tomllib.loads(serialized)
    except tomllib.TOMLDecodeError as exc:
        raise ValueError("serialized Gitleaks TOML is not parseable") from exc
    if reparsed != root:
        difference = _first_toml_difference(root, reparsed) or "$"
        raise ValueError(
            "serialized Gitleaks TOML does not round-trip without semantic loss at " + difference
        )

    target = pathlib.Path(destination)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent)
    )
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            descriptor = -1
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, target)
    except Exception:
        if descriptor >= 0:
            os.close(descriptor)
        raise
    finally:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass

def main() -> int:
    parser = argparse.ArgumentParser(description="Validate pinned Gitleaks allowlist integrity.")
    parser.add_argument("--config", default=".gitleaks.toml")
    parser.add_argument("--report", default=None, help="Optional redacted Gitleaks JSON report for predicate diagnostics.")
    parser.add_argument("--baseline-report", default=None, help="Require a valid empty redacted baseline report before downstream diagnostics.")
    parser.add_argument("--necessity-config", default=None, help="Write a diagnostic config with the pinned line exceptions removed.")
    parser.add_argument("--necessity-report", default=None, help="Verify the redacted report against the exact pinned finding tuples.")
    parser.add_argument("--necessity-manifest", default=None, help="Independent JSON array of redacted-safe full-coordinate Finding identities; required with --necessity-report.")
    args = parser.parse_args()
    config_path = pathlib.Path(args.config).resolve()
    try:
        with config_path.open("rb") as handle:
            config = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        print(f"Configuration load failed: {type(exc).__name__}")
        return 2
    errors = validate_config(config, pathlib.Path.cwd())
    if errors:
        for error in errors:
            print(f"FAIL: {error}")
        return 1
    print("PASS: both synthetic HMAC allowlists are pinned to verified exact source lines.")
    if args.baseline_report:
        try:
            with pathlib.Path(args.baseline_report).open("r", encoding="utf-8") as handle:
                baseline_report = json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"Baseline report load failed: {type(exc).__name__}")
            return 2
        baseline_errors = verify_baseline_report(baseline_report)
        if baseline_errors:
            for error in baseline_errors:
                print(f"FAIL: {error}")
            return 1
        print("PASS: redacted baseline report is a valid empty JSON array.")
    if args.necessity_config:
        try:
            reduced = build_necessity_config(config)
            write_toml_config(reduced, pathlib.Path(args.necessity_config))
        except (OSError, ValueError) as exc:
            print(f"Necessity config generation failed: {type(exc).__name__}")
            return 2
        print(f"PASS: diagnostic config preserves 14 active baseline entries and 2 fixtures; removes exactly {len(EXPECTED_LINE_EXCEPTIONS)} pinned exceptions.")
    if args.necessity_report or args.necessity_manifest:
        if not args.necessity_report or not args.necessity_manifest:
            print("Necessity verification requires both --necessity-report and --necessity-manifest.")
            return 2
        try:
            with pathlib.Path(args.necessity_report).open("r", encoding="utf-8") as handle:
                necessity_report = json.load(handle)
            with pathlib.Path(args.necessity_manifest).open("r", encoding="utf-8") as handle:
                necessity_manifest = json.load(handle)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            print(f"Necessity evidence load failed: {type(exc).__name__}")
            return 2
        necessity_errors = verify_necessity_report(necessity_report, necessity_manifest)
        if necessity_errors:
            for error in necessity_errors:
                print(f"FAIL: {error}")
            return 1
        print("PASS: redacted necessity report matches the independent full-coordinate manifest.")
    if args.report:
        try:
            with pathlib.Path(args.report).open("r", encoding="utf-8") as handle:
                report = json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"Report load failed: {type(exc).__name__}")
            return 2
        for diagnostic in diagnose_report(report, config):
            print(diagnostic)
    return 0


if __name__ == "__main__":
    sys.exit(main())
