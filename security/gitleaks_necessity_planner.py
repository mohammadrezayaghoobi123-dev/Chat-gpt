"""Deterministic counterfactual planning and minimal-cover evaluation.

This module consumes already-parsed TOML models and redacted-safe Gitleaks
identity fields. It never reads or emits Secret, Match, Line, author, or
commit-message values.
"""

from __future__ import annotations

import copy
import re
from collections.abc import Mapping, Sequence
from typing import Any


_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_RULE_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}\Z")
_MAX_LEGACY_ENTRIES = 15


def _finding_identity(finding: object) -> tuple | None:
    if not isinstance(finding, dict):
        return None
    commit = finding.get("Commit")
    path = finding.get("File")
    rule_id = finding.get("RuleID")
    coordinates = (
        finding.get("StartLine"),
        finding.get("StartColumn"),
        finding.get("EndLine"),
        finding.get("EndColumn"),
    )
    if not isinstance(commit, str) or not _OBJECT_ID.fullmatch(commit):
        return None
    if (
        not isinstance(path, str)
        or not path
        or path.startswith("/")
        or "\\" in path
        or any(ord(character) < 32 or ord(character) == 127 for character in path)
        or any(part in {"", ".", ".."} for part in path.split("/"))
    ):
        return None
    if not isinstance(rule_id, str) or not _RULE_ID.fullmatch(rule_id):
        return None
    if any(type(value) is not int or value < 1 for value in coordinates):
        return None
    start_line, start_column, end_line, end_column = coordinates
    if end_line != start_line or end_column <= start_column:
        return None
    return (commit, path, rule_id, *coordinates)


def _identity_set(report: object, label: str) -> tuple[set[tuple], list[str]]:
    if not isinstance(report, list):
        return set(), [f"{label} must be a JSON array"]
    identities: list[tuple] = []
    malformed = 0
    for finding in report:
        identity = _finding_identity(finding)
        if identity is None:
            malformed += 1
        else:
            identities.append(identity)
    errors: list[str] = []
    if malformed:
        errors.append(f"{label} contains malformed identities: {malformed}")
    duplicates = len(identities) - len(set(identities))
    if duplicates:
        errors.append(f"{label} contains duplicate identities: {duplicates}")
    return set(identities), errors


def build_legacy_scan_matrix(
    config: dict,
    historical_descriptions: set[str],
    fixture_descriptions: set[str],
) -> dict[str, Any]:
    """Build C0 (no legacy entries) and each Ci (C0 plus exactly one legacy entry)."""
    if not isinstance(config, dict):
        raise ValueError("Gitleaks config must be a TOML table")
    allowlists = config.get("allowlists")
    if not isinstance(allowlists, list) or any(not isinstance(item, dict) for item in allowlists):
        raise ValueError("Gitleaks config allowlists must be an array of tables")
    descriptions = [item.get("description") for item in allowlists]
    if any(not isinstance(value, str) or not value for value in descriptions):
        raise ValueError("every allowlist must have a non-empty description")
    if len(descriptions) != len(set(descriptions)):
        raise ValueError("Gitleaks config contains duplicate allowlist descriptions")
    if not isinstance(historical_descriptions, set) or len(historical_descriptions) != 27:
        raise ValueError("exactly 27 historical exception descriptions are required")
    if not isinstance(fixture_descriptions, set) or len(fixture_descriptions) != 2:
        raise ValueError("exactly two synthetic fixture descriptions are required")
    if historical_descriptions & fixture_descriptions:
        raise ValueError("historical and fixture descriptions must be disjoint")
    description_set = set(descriptions)
    if not historical_descriptions.issubset(description_set):
        raise ValueError("one or more historical exception descriptions are missing")
    if not fixture_descriptions.issubset(description_set):
        raise ValueError("one or more synthetic fixture descriptions are missing")
    legacy_descriptions = [
        description for description in descriptions
        if description not in historical_descriptions and description not in fixture_descriptions
    ]
    if not legacy_descriptions:
        raise ValueError("legacy necessity matrix requires at least one legacy allowlist")
    if len(legacy_descriptions) > _MAX_LEGACY_ENTRIES:
        raise ValueError("legacy allowlist population exceeds the reviewed 15-entry subset budget")

    retained_descriptions = historical_descriptions | fixture_descriptions
    c0 = copy.deepcopy(config)
    c0["allowlists"] = [
        copy.deepcopy(entry)
        for entry in allowlists
        if entry["description"] in retained_descriptions
    ]
    if len(c0["allowlists"]) != 29:
        raise ValueError("C0 must retain exactly 27 historical entries and two fixtures")

    single_entry_configs: dict[str, dict] = {}
    entries_by_description = {entry["description"]: entry for entry in allowlists}
    for description in legacy_descriptions:
        variant = copy.deepcopy(c0)
        variant["allowlists"] = copy.deepcopy(c0["allowlists"]) + [
            copy.deepcopy(entries_by_description[description])
        ]
        if len(variant["allowlists"]) != 30:
            raise ValueError("each Ci config must contain exactly 30 allowlists")
        single_entry_configs[description] = variant

    return {
        "c0": c0,
        "single_entry_configs": single_entry_configs,
        "legacy_descriptions": legacy_descriptions,
    }


def evaluate_legacy_matrix(
    c0_report: object,
    ci_reports: object,
    full_report: object,
    *,
    expected_descriptions: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Evaluate isolated legacy allowlist effects and all minimal sufficient covers."""
    errors: list[str] = []
    if not isinstance(ci_reports, Mapping) or not ci_reports:
        return {"decision": "UNKNOWN", "errors": ["single-entry counterfactual reports are missing"]}

    descriptions = list(expected_descriptions) if expected_descriptions is not None else list(ci_reports.keys())
    if (
        any(not isinstance(value, str) or not value for value in descriptions)
        or len(descriptions) != len(set(descriptions))
        or set(ci_reports.keys()) != set(descriptions)
    ):
        return {"decision": "UNKNOWN", "errors": ["single-entry counterfactual report set is incomplete or ambiguous"]}
    if len(descriptions) > _MAX_LEGACY_ENTRIES:
        return {
            "decision": "UNKNOWN",
            "errors": ["legacy evaluation exceeds the reviewed 15-entry subset budget"],
        }

    c0_identities, c0_errors = _identity_set(c0_report, "C0 control report")
    errors.extend(c0_errors)
    if c0_errors:
        return {"decision": "UNKNOWN", "errors": errors}

    full_identities, full_errors = _identity_set(full_report, "Cfull policy report")
    errors.extend(full_errors)
    if full_errors:
        return {"decision": "UNKNOWN", "errors": errors}
    if full_identities:
        return {
            "decision": "CONTRADICTED",
            "errors": ["Cfull current-policy control is not clean"],
        }

    suppression_sets: dict[str, set[tuple]] = {}
    for description in descriptions:
        observed, report_errors = _identity_set(ci_reports[description], f"Ci report {description}")
        errors.extend(report_errors)
        if report_errors:
            continue
        unexpected = observed - c0_identities
        if unexpected:
            errors.append(f"Ci report {description} introduced unexpected findings: {len(unexpected)}")
            continue
        suppression_sets[description] = c0_identities - observed

    if errors:
        decision = "CONTRADICTED" if any("unexpected findings" in error for error in errors) else "UNKNOWN"
        return {"decision": decision, "errors": errors}

    covered = set().union(*suppression_sets.values()) if suppression_sets else set()
    uncovered = c0_identities - covered
    if uncovered:
        return {
            "decision": "CONTRADICTED",
            "errors": [f"legacy single-entry effects leave uncovered C0 findings: {len(uncovered)}"],
        }

    ordered_findings = sorted(c0_identities)
    finding_index = {identity: index for index, identity in enumerate(ordered_findings)}
    full_mask = (1 << len(ordered_findings)) - 1
    entry_masks: list[int] = []
    for description in descriptions:
        mask = 0
        for identity in suppression_sets[description]:
            mask |= 1 << finding_index[identity]
        entry_masks.append(mask)

    subset_count = 1 << len(descriptions)
    coverage = [0] * subset_count
    minimal_masks: list[int] = []
    for mask in sorted(range(subset_count), key=lambda value: (value.bit_count(), value)):
        if mask:
            least_bit = mask & -mask
            entry_index = least_bit.bit_length() - 1
            coverage[mask] = coverage[mask ^ least_bit] | entry_masks[entry_index]
        if coverage[mask] != full_mask:
            continue
        if any((minimal & mask) == minimal for minimal in minimal_masks):
            continue
        minimal_masks.append(mask)

    if not minimal_masks:
        return {"decision": "CONTRADICTED", "errors": ["no minimal sufficient legacy allowlist cover exists"]}

    classifications: dict[str, str] = {}
    for index, description in enumerate(descriptions):
        bit = 1 << index
        if not suppression_sets[description]:
            classification = "INEFFECTIVE"
        else:
            membership_count = sum(bool(mask & bit) for mask in minimal_masks)
            if membership_count == len(minimal_masks):
                classification = "NECESSARY"
            elif membership_count:
                classification = "INTERCHANGEABLE"
            else:
                classification = "REDUNDANT"
        classifications[description] = classification

    entries = [
        {
            "description": description,
            "suppressed_finding_count": len(suppression_sets[description]),
            "classification": classifications[description],
        }
        for description in descriptions
    ]
    all_entries_necessary = all(
        classification == "NECESSARY"
        for classification in classifications.values()
    )
    decision = "PROVEN" if all_entries_necessary else "DISPROVEN"
    decision_reason = (
        "ALL_LEGACY_ENTRIES_NECESSARY"
        if all_entries_necessary
        else "NON_NECESSARY_LEGACY_ENTRIES_PRESENT"
    )
    return {
        "decision": decision,
        "decision_reason": decision_reason,
        "errors": [],
        "c0_finding_count": len(c0_identities),
        "minimal_cover_count": len(minimal_masks),
        "necessary_entries": [item for item in descriptions if classifications[item] == "NECESSARY"],
        "interchangeable_entries": [item for item in descriptions if classifications[item] == "INTERCHANGEABLE"],
        "redundant_entries": [item for item in descriptions if classifications[item] == "REDUNDANT"],
        "ineffective_entries": [item for item in descriptions if classifications[item] == "INEFFECTIVE"],
        "entries": entries,
    }
