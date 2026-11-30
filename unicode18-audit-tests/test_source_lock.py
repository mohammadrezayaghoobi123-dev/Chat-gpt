import copy
import hashlib
import json
import unittest

from source_lock import (
    canonical_stable_digest,
    verify_acquisition,
    verify_manifest_bytes,
    verify_report,
)

FILES = {
    "ReadMe.txt": b"release 18.0.0\n",
    "PropList.txt": b"prop-list-v1\n",
    "DerivedCoreProperties.txt": b"derived-core-v1\n",
    "DerivedAge.txt": b"derived-age-v1\n",
    "extracted/DerivedGeneralCategory.txt": b"category-v1\n",
    "UnicodeData.txt": b"unicode-data-v1\n",
    "CaseFolding.txt": b"case-folding-v1\n",
    "DerivedNormalizationProps.txt": b"normalization-v1\n",
    "NormalizationTest.txt": b"normalization-test-v1\n",
}
REQUIRED = tuple(FILES)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def make_manifest(files=None):
    files = FILES if files is None else files
    archive = b"synthetic-uCD-archive"
    entries = [
        {
            "relative_path": path,
            "byte_length": len(data),
            "sha256": sha(data),
            "zip_member_byte_length": len(data),
            "zip_member_sha256": sha(data),
            "direct_vs_zip_equal": True,
            "header_validation": "synthetic fixture",
        }
        for path, data in files.items()
    ]
    doc = {
        "schema_version": 1,
        "unicode_version": "18.0.0",
        "source_root": "https://www.unicode.org/Public/18.0.0/ucd/",
        "archive": {
            "relative_path": "UCD.zip",
            "url": "https://www.unicode.org/Public/18.0.0/ucd/UCD.zip",
            "byte_length": len(archive),
            "sha256": sha(archive),
        },
        "files": entries,
        "stable_manifest_sha256": None,
    }
    doc["stable_manifest_sha256"] = canonical_stable_digest(doc)
    return doc, archive


class SourceLockTests(unittest.TestCase):
    def setUp(self):
        self.manifest, self.archive = make_manifest()
        self.raw_manifest = json.dumps(
            self.manifest, sort_keys=True, separators=(",", ":")
        ).encode()
        self.raw_manifest_sha256 = sha(self.raw_manifest)
        self.direct = dict(FILES)
        self.zip_members = dict(FILES)

    def verify(self, manifest=None, direct=None, zip_members=None, archive=None):
        raw_manifest = self.raw_manifest
        if manifest is not None:
            raw_manifest = json.dumps(
                manifest, sort_keys=True, separators=(",", ":")
            ).encode()
        return verify_acquisition(
            raw_manifest,
            self.raw_manifest_sha256,
            self.manifest["stable_manifest_sha256"],
            self.archive if archive is None else archive,
            self.direct if direct is None else direct,
            self.zip_members if zip_members is None else zip_members,
        )

    def test_p0_accepts_exact_locked_bytes(self):
        self.assertTrue(self.verify())

    def test_m1_rejects_same_length_single_byte_mutation(self):
        direct = dict(self.direct)
        zipped = dict(self.zip_members)
        path = REQUIRED[0]
        changed = b"X" + direct[path][1:]
        self.assertEqual(len(changed), len(direct[path]))
        direct[path] = changed
        zipped[path] = changed
        with self.assertRaisesRegex(ValueError, "source-lock SHA-256 mismatch"):
            self.verify(direct=direct, zip_members=zipped)

    def test_m2_rejects_truncation_even_when_both_paths_agree(self):
        direct = dict(self.direct)
        zipped = dict(self.zip_members)
        path = REQUIRED[1]
        direct[path] = direct[path][:-1]
        zipped[path] = zipped[path][:-1]
        with self.assertRaisesRegex(ValueError, "byte length mismatch"):
            self.verify(direct=direct, zip_members=zipped)

    def test_m3_rejects_manifest_byte_change_against_external_pin(self):
        changed = copy.deepcopy(self.manifest)
        changed["files"][0]["sha256"] = "0" * 64
        raw = json.dumps(changed, sort_keys=True, separators=(",", ":")).encode()
        original_raw = json.dumps(self.manifest, sort_keys=True, separators=(",", ":")).encode()
        with self.assertRaisesRegex(ValueError, "pinned raw manifest SHA-256 mismatch"):
            verify_manifest_bytes(
                raw, sha(original_raw), self.manifest["stable_manifest_sha256"]
            )

    def test_m4_rejects_missing_inventory_entry(self):
        direct = dict(self.direct)
        zipped = dict(self.zip_members)
        direct.pop(REQUIRED[-1])
        zipped.pop(REQUIRED[-1])
        with self.assertRaisesRegex(ValueError, "inventory mismatch"):
            self.verify(direct=direct, zip_members=zipped)

    def test_m5_rejects_manifest_file_order_change(self):
        changed = copy.deepcopy(self.manifest)
        changed["files"].reverse()
        # The raw manifest pin is recomputed to isolate the stable semantic lock.
        raw = json.dumps(changed, sort_keys=True, separators=(",", ":")).encode()
        parsed = json.loads(raw.decode("utf-8"))
        self.assertNotEqual(
            canonical_stable_digest(parsed),
            self.manifest["stable_manifest_sha256"],
        )
        original_raw = json.dumps(self.manifest, sort_keys=True, separators=(",", ":")).encode()
        with self.assertRaisesRegex(ValueError, "pinned raw manifest SHA-256 mismatch"):
            verify_manifest_bytes(
                raw, sha(original_raw), self.manifest["stable_manifest_sha256"]
            )

    def test_m6_rejects_matching_direct_and_zip_substitution(self):
        direct = dict(self.direct)
        zipped = dict(self.zip_members)
        path = REQUIRED[2]
        substitute = b"X" * len(direct[path])
        direct[path] = substitute
        zipped[path] = substitute
        self.assertEqual(direct[path], zipped[path])
        with self.assertRaisesRegex(ValueError, "source-lock SHA-256 mismatch"):
            self.verify(direct=direct, zip_members=zipped)

    def test_m7_detects_report_tampering_against_external_digest(self):
        report = {"status": "SUPPORTED", "files_verified": 9}
        trusted_digest = sha(json.dumps(report, sort_keys=True, separators=(",", ":")).encode())
        self.assertTrue(verify_report(report, trusted_digest))
        altered = dict(report, status="BLOCKED")
        self.assertFalse(verify_report(altered, trusted_digest))


if __name__ == "__main__":
    unittest.main(verbosity=2)
