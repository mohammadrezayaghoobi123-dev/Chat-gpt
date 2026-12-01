"""Fail-closed consumer verification for one exact Unicode 18 manifest attestation.

The policy file is intentionally not self-authenticating. Callers must provide its
SHA-256 through a separate, out-of-band channel before this module will use it.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable, Mapping

POLICY_ID = "UNICODE18-MANIFEST-CONSUMER-TRUST-V1"
REPOSITORY = "mohammadrezayaghoobi123-dev/Chat-gpt"
MANIFEST_PATH = "docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json"
SOURCE_REF = "refs/heads/remediation/r1-u7-c-source-lock-tests"
SOURCE_COMMIT = "dc84fe1b66621e90e91359d0a9cdb6ed88a1f657"
SIGNER_WORKFLOW = REPOSITORY + "/.github/workflows/unicode18-source-lock-attestation.yml"
PREDICATE_TYPE = "https://slsa.dev/provenance/v1"
STABLE_MANIFEST_SHA256 = "965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c"
HEX_64 = re.compile(r"^[0-9a-f]{64}$")
VERSION_PATTERN = re.compile(r"\bgh version (\d+)\.(\d+)\.(\d+)\b")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key: " + key)
        result[key] = value
    return result


def _decode_json(raw: bytes | str, description: str) -> Any:
    try:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8")
        return json.loads(raw, object_pairs_hook=_unique_object)
    except UnicodeDecodeError as exc:
        raise ValueError(description + " is not valid UTF-8") from exc
    except json.JSONDecodeError as exc:
        raise ValueError(description + " is not valid JSON") from exc


def _require_exact_keys(value: Any, keys: set[str], description: str) -> None:
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError(description + " has an unexpected schema")


def _valid_sha256(value: Any, description: str) -> str:
    if not isinstance(value, str) or not HEX_64.fullmatch(value):
        raise ValueError(description + " must be a lowercase SHA-256 hex digest")
    return value


def _validate_policy(policy: Any) -> dict[str, Any]:
    _require_exact_keys(
        policy,
        {
            "schema_version",
            "policy_id",
            "subject",
            "source",
            "signer",
            "predicate_type",
            "stable_manifest_sha256",
            "attestation_record",
            "trust_assessment",
        },
        "policy",
    )
    if type(policy["schema_version"]) is not int or policy["schema_version"] != 1 or policy["policy_id"] != POLICY_ID:
        raise ValueError("unsupported consumer policy identity or schema version")

    subject = policy["subject"]
    _require_exact_keys(subject, {"path", "sha256"}, "subject")
    if subject["path"] != MANIFEST_PATH:
        raise ValueError("unexpected subject path")
    _valid_sha256(subject["sha256"], "subject SHA-256")

    source = policy["source"]
    _require_exact_keys(source, {"repository", "ref", "commit"}, "source")
    if source["repository"] != REPOSITORY:
        raise ValueError("unexpected source repository")
    if source["ref"] != SOURCE_REF:
        raise ValueError("unexpected source ref")
    if source["commit"] != SOURCE_COMMIT:
        raise ValueError("source commit does not match the attested commit")

    signer = policy["signer"]
    _require_exact_keys(signer, {"workflow", "minimum_gh_cli_version"}, "signer")
    if signer["workflow"] != SIGNER_WORKFLOW:
        raise ValueError("unexpected signer workflow")
    if not isinstance(signer["minimum_gh_cli_version"], str) or not re.fullmatch(
        r"\d+\.\d+\.\d+", signer["minimum_gh_cli_version"]
    ):
        raise ValueError("minimum GitHub CLI version is invalid")

    if policy["predicate_type"] != PREDICATE_TYPE:
        raise ValueError("unexpected attestation predicate type")
    if policy["stable_manifest_sha256"] != STABLE_MANIFEST_SHA256:
        raise ValueError("stable manifest digest mismatch")

    record = policy["attestation_record"]
    _require_exact_keys(record, {"github_attestation_id", "rekor_log_index"}, "attestation record")
    if record["github_attestation_id"] != "74518484" or record["rekor_log_index"] != 4199971439:
        raise ValueError("unexpected attestation transparency record")

    assessment = policy["trust_assessment"]
    _require_exact_keys(
        assessment,
        {
            "exact_manifest_subject",
            "exact_source_provenance",
            "independent_repository_trust_root",
            "consumer_acceptance",
            "automatic_acceptance",
        },
        "trust assessment",
    )
    if assessment != {
        "exact_manifest_subject": "SUPPORTED",
        "exact_source_provenance": "SUPPORTED_FOR_PINNED_COMMIT",
        "independent_repository_trust_root": "PARTIAL",
        "consumer_acceptance": "REQUIRES_EXTERNAL_POLICY_PIN",
        "automatic_acceptance": False,
    }:
        raise ValueError("trust assessment must remain fail-closed and externally pinned")
    return policy


def _read_pinned_policy(
    policy_path: str | Path, expected_sha256: str | None
) -> tuple[dict[str, Any], str]:
    """Read and authenticate one exact policy byte sequence."""
    if not isinstance(expected_sha256, str) or not HEX_64.fullmatch(expected_sha256):
        raise ValueError("an out-of-band policy SHA-256 pin is required")
    path = Path(policy_path)
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise ValueError("consumer policy could not be read") from exc
    actual = hashlib.sha256(raw).hexdigest()
    if actual != expected_sha256:
        raise ValueError("policy SHA-256 mismatch against out-of-band pin")
    policy = _decode_json(raw, "consumer policy")
    return _validate_policy(policy), actual


def load_pinned_policy(policy_path: str | Path, expected_sha256: str | None) -> dict[str, Any]:
    """Load a policy only after the caller supplies its trusted external digest."""
    policy, _ = _read_pinned_policy(policy_path, expected_sha256)
    return policy


def build_verify_command(
    policy: Mapping[str, Any], artifact_path: str | Path, gh: str = "gh"
) -> list[str]:
    """Build an argv vector; never invoke a shell or interpolate shell syntax."""
    return [
        gh,
        "attestation",
        "verify",
        str(artifact_path),
        "--repo",
        str(policy["source"]["repository"]),
        "--signer-workflow",
        str(policy["signer"]["workflow"]),
        "--source-ref",
        str(policy["source"]["ref"]),
        "--source-digest",
        str(policy["source"]["commit"]),
        "--predicate-type",
        str(policy["predicate_type"]),
        "--format",
        "json",
    ]


def _verification_output_diagnostic(document: Any) -> dict[str, Any]:
    """Return bounded, non-secret shape data to diagnose strict parser mismatches."""
    diagnostic: dict[str, Any] = {"top_level_type": type(document).__name__}
    if not isinstance(document, list):
        return diagnostic
    diagnostic["attestation_count"] = len(document)
    entries = []
    for item in document[:5]:
        if not isinstance(item, dict):
            entries.append({"item_type": type(item).__name__})
            continue
        entry: dict[str, Any] = {"item_keys": sorted(item.keys())}
        result = item.get("verificationResult")
        if isinstance(result, dict):
            entry["verification_result_keys"] = sorted(result.keys())
            statement = result.get("statement")
            if isinstance(statement, dict):
                subjects = statement.get("subject")
                entry["predicate_type"] = statement.get("predicateType")
                entry["subjects"] = [
                    {
                        "name": subject.get("name"),
                        "digest_keys": sorted(subject.get("digest", {}).keys())
                        if isinstance(subject.get("digest"), dict) else [],
                        "sha256": subject.get("digest", {}).get("sha256")
                        if isinstance(subject.get("digest"), dict) else None,
                    }
                    for subject in subjects[:5]
                    if isinstance(subject, dict)
                ] if isinstance(subjects, list) else {"type": type(subjects).__name__}
            signature = result.get("signature")
            certificate = signature.get("certificate") if isinstance(signature, dict) else None
            entry["certificate_keys"] = sorted(certificate.keys()) if isinstance(certificate, dict) else []
            timestamps = result.get("verifiedTimestamps")
            entry["verified_timestamp_count"] = len(timestamps) if isinstance(timestamps, list) else None
            entry["verified_timestamp_types"] = [
                timestamp.get("type") for timestamp in timestamps[:5] if isinstance(timestamp, dict)
            ] if isinstance(timestamps, list) else []
            entry["verified_timestamp_keys"] = sorted(timestamps[0].keys()) if isinstance(timestamps, list) and timestamps and isinstance(timestamps[0], dict) else []
        attestation = item.get("attestation")
        bundle = attestation.get("bundle") if isinstance(attestation, dict) else None
        material = bundle.get("verificationMaterial") if isinstance(bundle, dict) else None
        entries = material.get("tlogEntries") if isinstance(material, dict) else None
        entry["bundle_tlog_log_indices"] = [
            tlog_entry.get("logIndex") for tlog_entry in entries[:5] if isinstance(tlog_entry, dict)
        ] if isinstance(entries, list) else []
        entries.append(entry)
    diagnostic["entries"] = entries
    return diagnostic


def _matches_log_index(value: Any, expected: int) -> bool:
    """Compare protobuf JSON int64 values without accepting booleans or floats."""
    if type(value) is int:
        return value == expected
    return isinstance(value, str) and value.isascii() and value.isdigit() and int(value) == expected


def validate_verification_output(output: str | bytes, policy: Mapping[str, Any]) -> dict[str, Any]:
    """Require the exact subject, signer-filtered verification, and pinned Rekor log entry."""
    document = _decode_json(output, "GitHub CLI verification output")
    if not isinstance(document, list) or not document:
        raise ValueError("no verification results returned by GitHub CLI")

    expected_path = policy["subject"]["path"]
    expected_digest = policy["subject"]["sha256"]
    expected_predicate = policy["predicate_type"]
    expected_log_index = policy["attestation_record"]["rekor_log_index"]
    verified = 0
    verified_tlog_timestamps = 0

    for item in document:
        if not isinstance(item, dict):
            continue
        result = item.get("verificationResult")
        if not isinstance(result, dict):
            continue
        statement = result.get("statement")
        if not isinstance(statement, dict) or statement.get("predicateType") != expected_predicate:
            continue
        subjects = statement.get("subject")
        if not isinstance(subjects, list):
            continue
        subject_matches = any(
            isinstance(subject, dict)
            and subject.get("name") in {expected_path, Path(expected_path).name}
            and isinstance(subject.get("digest"), dict)
            and subject["digest"].get("sha256") == expected_digest
            for subject in subjects
        )
        if not subject_matches:
            continue

        signature = result.get("signature")
        certificate = signature.get("certificate") if isinstance(signature, dict) else None
        if not isinstance(certificate, dict) or not certificate:
            raise ValueError("verified attestation is missing certificate identity")

        timestamps = result.get("verifiedTimestamps")
        if not isinstance(timestamps, list) or not timestamps:
            raise ValueError("verified attestation is missing a verified transparency timestamp")
        if not all(isinstance(timestamp, dict) and timestamp for timestamp in timestamps):
            raise ValueError("verified transparency timestamp record is malformed")
        tlog_timestamps = [
            timestamp for timestamp in timestamps
            if timestamp.get("type") == "Tlog"
        ]
        if not tlog_timestamps:
            raise ValueError("verified attestation has no verified transparency-log timestamp")

        attestation = item.get("attestation")
        bundle = attestation.get("bundle") if isinstance(attestation, dict) else None
        if not isinstance(bundle, dict):
            raise ValueError("verified attestation is missing its signed bundle")
        verification_material = bundle.get("verificationMaterial")
        if not isinstance(verification_material, dict):
            raise ValueError("verified attestation is missing bundle verification material")
        tlog_entries = verification_material.get("tlogEntries")
        if not isinstance(tlog_entries, list) or not tlog_entries:
            raise ValueError("verified attestation bundle contains no transparency-log entries")
        if not any(
            isinstance(entry, dict)
            and _matches_log_index(entry.get("logIndex"), expected_log_index)
            for entry in tlog_entries
        ):
            raise ValueError("verified attestation bundle does not contain the pinned Rekor log index")

        verified_tlog_timestamps += len(tlog_timestamps)
        verified += 1

    if verified == 0:
        diagnostic = json.dumps(_verification_output_diagnostic(document), sort_keys=True)
        raise ValueError("no verified attestation matches the pinned subject, predicate, and Rekor entry; output_shape=" + diagnostic)
    return {
        "status": "SUPPORTED",
        "verified_attestations": verified,
        "subject_path": expected_path,
        "subject_sha256": expected_digest,
        "source_repository": policy["source"]["repository"],
        "source_ref": policy["source"]["ref"],
        "source_commit": policy["source"]["commit"],
        "signer_workflow": policy["signer"]["workflow"],
        "predicate_type": expected_predicate,
        "rekor_log_index": expected_log_index,
        "verified_tlog_timestamps": verified_tlog_timestamps,
        "transparency_timestamp_required": True,
    }


def _version_tuple(output: str) -> tuple[int, int, int]:
    match = VERSION_PATTERN.search(output)
    if not match:
        raise RuntimeError("could not determine GitHub CLI version")
    return tuple(int(part) for part in match.groups())


def verify_consumer_attestation(
    policy_path: str | Path,
    expected_policy_sha256: str | None,
    repository_root: str | Path,
    gh: str = "gh",
    runner: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Verify policy pin, exact artifact bytes, CLI version, and online attestation."""
    run = subprocess.run if runner is None else runner
    policy, policy_sha256 = _read_pinned_policy(policy_path, expected_policy_sha256)
    root = Path(repository_root).resolve()
    artifact_path = root / policy["subject"]["path"]
    try:
        artifact_bytes = artifact_path.read_bytes()
    except OSError as exc:
        raise ValueError("pinned manifest artifact could not be read") from exc
    actual_artifact_sha256 = hashlib.sha256(artifact_bytes).hexdigest()
    if actual_artifact_sha256 != policy["subject"]["sha256"]:
        raise ValueError("artifact SHA-256 mismatch against pinned subject")

    try:
        version_result = run(
            [gh, "version"], capture_output=True, text=True, check=False, timeout=10
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError("GitHub CLI version check could not run") from exc
    if version_result.returncode != 0:
        raise RuntimeError("GitHub CLI version check failed")
    actual_version = _version_tuple(version_result.stdout or "")
    minimum_version = tuple(
        int(part) for part in policy["signer"]["minimum_gh_cli_version"].split(".")
    )
    if actual_version < minimum_version:
        raise RuntimeError("GitHub CLI version is below policy minimum")

    # Verify a private snapshot of the exact bytes that passed the local digest check.
    # The source-tree path is checked again after the subprocess to catch concurrent edits.
    with tempfile.TemporaryDirectory(prefix="unicode18-attestation-") as temp_dir:
        snapshot_path = Path(temp_dir) / Path(policy["subject"]["path"]).name
        snapshot_path.write_bytes(artifact_bytes)
        command = build_verify_command(policy, snapshot_path, gh=gh)
        try:
            verification_result = run(
                command, capture_output=True, text=True, check=False, timeout=120
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise RuntimeError("GitHub attestation verification could not run") from exc
        if verification_result.returncode != 0:
            raise RuntimeError(
                "gh attestation verify failed (exit " + str(verification_result.returncode) + ")"
            )
        result = validate_verification_output(verification_result.stdout or "", policy)

        snapshot_digest = hashlib.sha256(snapshot_path.read_bytes()).hexdigest()
        if snapshot_digest != policy["subject"]["sha256"]:
            raise ValueError("verification snapshot changed during verification")

    try:
        current_policy_sha256 = hashlib.sha256(Path(policy_path).read_bytes()).hexdigest()
    except OSError as exc:
        raise ValueError("consumer policy changed during verification") from exc
    if current_policy_sha256 != policy_sha256:
        raise ValueError("consumer policy changed during verification")

    try:
        current_artifact_sha256 = hashlib.sha256(artifact_path.read_bytes()).hexdigest()
    except OSError as exc:
        raise ValueError("artifact changed during verification") from exc
    if current_artifact_sha256 != policy["subject"]["sha256"]:
        raise ValueError("artifact changed during verification")

    result["policy_sha256"] = policy_sha256
    result["verified_artifact_snapshot"] = True
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fail-closed verification of the pinned Unicode 18 manifest attestation."
    )
    parser.add_argument(
        "--policy",
        default="docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json",
        help="path to the consumer policy JSON",
    )
    parser.add_argument(
        "--expected-policy-sha256",
        default=os.environ.get("UNICODE18_TRUST_POLICY_SHA256"),
        help="required policy SHA-256 obtained through an out-of-band trusted channel",
    )
    parser.add_argument("--repository-root", default=".")
    parser.add_argument("--gh", default="gh")
    args = parser.parse_args(argv)
    try:
        result = verify_consumer_attestation(
            args.policy,
            args.expected_policy_sha256,
            args.repository_root,
            gh=args.gh,
        )
    except (OSError, ValueError, RuntimeError) as exc:
        print("CONSUMER_ATTESTATION=BLOCKED")
        print("REASON=" + str(exc), file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True, indent=2))
    print("CONSUMER_ATTESTATION=SUPPORTED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
