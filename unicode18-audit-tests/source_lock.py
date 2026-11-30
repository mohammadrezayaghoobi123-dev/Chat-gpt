"""Fail-closed verification for the approved Unicode 18.0.0 source lock.

This module is deliberately network-free. Acquisition code supplies exact bytes;
this module validates those bytes against a separately pinned manifest.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Mapping

REQUIRED_PATHS = (
    "ReadMe.txt",
    "PropList.txt",
    "DerivedCoreProperties.txt",
    "DerivedAge.txt",
    "extracted/DerivedGeneralCategory.txt",
    "UnicodeData.txt",
    "CaseFolding.txt",
    "DerivedNormalizationProps.txt",
    "NormalizationTest.txt",
)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value, ensure_ascii=True, sort_keys=True, separators=(",", ":")
    ).encode("ascii")


def _stable_projection(document: Mapping[str, Any]) -> dict[str, Any]:
    archive = document["archive"]
    files = document["files"]
    return {
        "unicode_version": document["unicode_version"],
        "source_root": document["source_root"],
        "archive": {
            "url": archive["url"],
            "byte_length": archive["byte_length"],
            "sha256": archive["sha256"],
        },
        "files": [
            {
                "relative_path": item["relative_path"],
                "byte_length": item["byte_length"],
                "sha256": item["sha256"],
                "zip_member_sha256": item["zip_member_sha256"],
                "direct_vs_zip_equal": item["direct_vs_zip_equal"],
                "header_validation": item.get("header_validation", item.get("validation")),
            }
            for item in files
        ],
    }


def canonical_stable_digest(document: Mapping[str, Any]) -> str:
    return sha256(canonical_json_bytes(_stable_projection(document)))


def verify_manifest_bytes(raw: bytes, pinned_stable_sha256: str) -> dict[str, Any]:
    if not isinstance(raw, bytes):
        raise TypeError("manifest must be supplied as exact raw bytes")
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("manifest is not valid UTF-8 JSON") from exc
    if not isinstance(document, dict):
        raise ValueError("manifest root must be an object")
    if document.get("schema_version") != 1:
        raise ValueError("unsupported manifest schema version")
    if document.get("unicode_version") != "18.0.0":
        raise ValueError("unexpected Unicode version")
    computed = canonical_stable_digest(document)
    if computed != pinned_stable_sha256:
        raise ValueError("pinned stable manifest digest mismatch")
    if document.get("stable_manifest_sha256") != pinned_stable_sha256:
        raise ValueError("manifest stable digest field mismatch")
    return document


def _validate_inventory(document: Mapping[str, Any]) -> dict[str, Mapping[str, Any]]:
    files = document.get("files")
    if not isinstance(files, list):
        raise ValueError("manifest files must be an array")
    by_path: dict[str, Mapping[str, Any]] = {}
    for item in files:
        if not isinstance(item, dict):
            raise ValueError("manifest file entry must be an object")
        path = item.get("relative_path")
        if not isinstance(path, str) or not path:
            raise ValueError("manifest path is missing or invalid")
        if path in by_path:
            raise ValueError("duplicate manifest path")
        by_path[path] = item
    if set(by_path) != set(REQUIRED_PATHS):
        raise ValueError("manifest inventory mismatch")
    return by_path


def verify_acquisition(
    manifest: Mapping[str, Any],
    archive_bytes: bytes,
    direct_files: Mapping[str, bytes],
    zip_members: Mapping[str, bytes],
    pinned_stable_sha256: str,
) -> bool:
    if manifest.get("unicode_version") != "18.0.0":
        raise ValueError("unexpected Unicode version")
    computed_stable_sha256 = canonical_stable_digest(manifest)
    if computed_stable_sha256 != pinned_stable_sha256:
        raise ValueError("pinned stable manifest digest mismatch")
    if manifest.get("stable_manifest_sha256") != pinned_stable_sha256:
        raise ValueError("manifest stable digest field mismatch")

    locked = _validate_inventory(manifest)
    required = set(REQUIRED_PATHS)
    if set(direct_files) != required or set(zip_members) != required:
        raise ValueError("acquisition inventory mismatch")

    archive_lock = manifest.get("archive")
    if not isinstance(archive_lock, dict):
        raise ValueError("archive lock is missing")
    if len(archive_bytes) != archive_lock.get("byte_length"):
        raise ValueError("archive byte length mismatch")
    if sha256(archive_bytes) != archive_lock.get("sha256"):
        raise ValueError("archive SHA-256 mismatch")

    for path in REQUIRED_PATHS:
        direct = direct_files[path]
        packaged = zip_members[path]
        if not isinstance(direct, bytes) or not isinstance(packaged, bytes):
            raise TypeError("all acquired file values must be raw bytes")
        if direct != packaged:
            raise ValueError("direct and ZIP bytes disagree: " + path)
        entry = locked[path]
        if len(direct) != entry.get("byte_length"):
            raise ValueError("byte length mismatch: " + path)
        if sha256(direct) != entry.get("sha256"):
            raise ValueError("source-lock SHA-256 mismatch: " + path)
        if len(packaged) != entry.get("zip_member_byte_length"):
            raise ValueError("ZIP member byte length mismatch: " + path)
        if sha256(packaged) != entry.get("zip_member_sha256"):
            raise ValueError("ZIP member SHA-256 mismatch: " + path)
        if entry.get("direct_vs_zip_equal") is not True:
            raise ValueError("manifest does not assert direct/ZIP equality: " + path)
    return True


def verify_report(report: Mapping[str, Any], trusted_sha256: str) -> bool:
    """Check integrity only when the expected digest is trusted out-of-band.

    This does not authenticate the report's author or establish provenance.
    """
    return sha256(canonical_json_bytes(report)) == trusted_sha256
