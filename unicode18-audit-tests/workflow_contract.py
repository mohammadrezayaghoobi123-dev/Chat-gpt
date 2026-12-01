"""Static, fail-closed contract checks for the live Unicode acquisition workflow.

This is a source-level guard, not a YAML parser or a cryptographic trust anchor.
It detects accidental or unreviewed removal/reordering of the required gate.
"""
from __future__ import annotations


ACQUISITION_WORKFLOW_PATH = ".github/workflows/unicode18-raw-byte-acquisition.yml"
MANIFEST_PATH = "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"
PINNED_RAW_MANIFEST_SHA256 = (
    "3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51"
)
PINNED_STABLE_MANIFEST_SHA256 = (
    "965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c"
)
CHECKOUT_ACTION = (
    "uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683"
)


def _require(source: str, fragment: str, contract: str) -> int:
    position = source.find(fragment)
    if position < 0:
        raise ValueError("workflow contract violated: " + contract)
    return position


def _require_before(
    source: str, earlier: str, later: str, contract: str
) -> None:
    first = _require(source, earlier, contract + " (missing first stage)")
    second = _require(source, later, contract + " (missing second stage)")
    if first >= second:
        raise ValueError("workflow contract order violated: " + contract)


def validate_workflow_contract(
    acquisition_workflow: str, mutation_workflow: str
) -> None:
    """Reject acquisition workflows that weaken or bypass source-lock controls."""
    if not isinstance(acquisition_workflow, str) or not isinstance(
        mutation_workflow, str
    ):
        raise TypeError("workflow sources must be text")

    acquisition_requirements = (
        (CHECKOUT_ACTION, "checkout action must be pinned to an immutable SHA"),
        ("ref: ${{ github.sha }}", "checkout must use the triggering commit SHA"),
        ("persist-credentials: false", "checkout credentials must not persist"),
        ("      contents: read", "acquisition job must have read-only contents access"),
        ("import source_lock", "the approved source-lock verifier must be imported"),
        (MANIFEST_PATH, "the approved manifest path must be fixed"),
        (PINNED_RAW_MANIFEST_SHA256, "raw manifest SHA-256 pin must remain fixed"),
        (PINNED_STABLE_MANIFEST_SHA256, "stable manifest SHA-256 pin must remain fixed"),
        ("raw_manifest = MANIFEST_PATH.read_bytes()", "manifest must be read as raw bytes"),
        ('source_lock.verify_manifest_bytes(', "manifest preflight must use source_lock"),
        ("source_lock.verify_acquisition(", "acquired bytes must pass the source-lock gate"),
        ('report["status"] = "BLOCKED"', "failure status must remain BLOCKED"),
        ('report["status"] = "SUPPORTED"', "success status must be explicit"),
        ('report["source_lock_verification"] = "SUPPORTED_FOR_ARCHIVE_AND_ALL_NINE_FILES"',
         "the source-lock result must be recorded"),
        ("set -euo pipefail", "shell execution must fail on errors"),
        ('      - "integration/master-brain-unification-2026-11-15"',
         "integration branch trigger must be retained"),
        ('      - "remediation/r1-u7-c-source-lock-tests"',
         "isolated test branch trigger must be retained"),
        ('      - ".github/workflows/unicode18-raw-byte-acquisition.yml"',
         "acquisition workflow must trigger its own audit"),
        ('      - "unicode18-audit-tests/source_lock.py"',
         "source-lock verifier changes must trigger live acquisition"),
        ('      - "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"',
         "manifest changes must trigger live acquisition"),
    )
    for fragment, contract in acquisition_requirements:
        _require(acquisition_workflow, fragment, contract)

    _require_before(
        acquisition_workflow,
        "source_lock.verify_manifest_bytes(",
        "archive_bytes, archive_meta = fetch_exact(ARCHIVE_URL",
        "manifest preflight must precede all archive network acquisition",
    )
    _require_before(
        acquisition_workflow,
        'if packaged != direct[path]:',
        "source_lock.verify_acquisition(",
        "direct/ZIP equality must be established before the approved lock gate",
    )
    _require_before(
        acquisition_workflow,
        "source_lock.verify_acquisition(",
        'report["status"] = "SUPPORTED"',
        "the lock gate must precede a SUPPORTED report",
    )
    _require_before(
        acquisition_workflow,
        "source_lock.verify_acquisition(",
        'report["source_lock_verification"] = "SUPPORTED_FOR_ARCHIVE_AND_ALL_NINE_FILES"',
        "the recorded successful lock state must follow verification",
    )

    exception_start = _require(
        acquisition_workflow,
        "              except Exception as exc:",
        "acquisition exception handler must remain present",
    )
    exception_end = _require(
        acquisition_workflow[exception_start:],
        "                  emit_report(report)\n                  raise",
        "failure handler must emit BLOCKED evidence and re-raise",
    )
    failure_handler = acquisition_workflow[
        exception_start : exception_start + exception_end
    ]
    _require(
        failure_handler,
        'report["source_lock_verification"] = "BLOCKED_AT_STAGE:" + stage',
        "failure handler must identify the blocked verification stage",
    )

    mutation_requirements = (
        ('      - "unicode18-audit-tests/**"',
         "mutation workflow must test the complete audit test directory"),
        (f'      - "{MANIFEST_PATH}"',
         "mutation workflow must rerun on manifest changes"),
        (f'      - "{ACQUISITION_WORKFLOW_PATH}"',
         "mutation workflow must rerun on acquisition workflow changes"),
        ("python3 -m unittest discover",
         "mutation workflow must execute unittest discovery"),
        ("-p 'test_*.py' -v",
         "mutation workflow must discover all workflow/source-lock tests"),
    )
    for fragment, contract in mutation_requirements:
        _require(mutation_workflow, fragment, contract)
