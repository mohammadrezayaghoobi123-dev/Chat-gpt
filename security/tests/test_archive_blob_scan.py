import io
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCANNER = ROOT / "security" / "scan_archive_blobs.py"
GITLEAKS_BIN = os.environ.get("GITLEAKS_BIN", "/tmp/gitleaks-8.30.1/gitleaks")
SAMPLE_ARCHIVE_VALUE = "".join(map(chr, (65, 75, 73, 65, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80)))


def run(command, *, cwd=None, expected=0):
    result = subprocess.run(
        command, cwd=cwd, text=True, capture_output=True, check=False,
    )
    if result.returncode != expected:
        raise AssertionError(
            f"command returned {result.returncode}, expected {expected}: {command!r}\n"
            f"stdout={result.stdout!r}\nstderr={result.stderr!r}"
        )
    return result


class ArchiveBlobScanIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not pathlib.Path(GITLEAKS_BIN).is_file():
            raise AssertionError(f"pinned Gitleaks binary is required: {GITLEAKS_BIN}")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="archive-blob-scan-")
        self.root = pathlib.Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        run(["git", "init", "-b", "main"], cwd=self.repo)
        run(["git", "config", "user.name", "Archive Scan Test"], cwd=self.repo)
        run(["git", "config", "user.email", "archive-scan@example.invalid"], cwd=self.repo)
        (self.repo / "README.md").write_text("archive scanner fixture\n", encoding="utf-8")
        self.commit("root")

    def tearDown(self):
        self.temp.cleanup()

    def commit(self, message):
        run(["git", "add", "-A"], cwd=self.repo)
        run(["git", "commit", "-m", message], cwd=self.repo)

    def scan(self):
        return subprocess.run(
            [
                sys.executable, str(SCANNER), "--repo", str(self.repo),
                "--gitleaks-bin", GITLEAKS_BIN,
            ],
            text=True, capture_output=True, check=False,
        )

    def zip_bytes(self, name, content, compression=zipfile.ZIP_DEFLATED):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", compression=compression) as archive:
            archive.writestr(name, content)
        return buffer.getvalue()

    def tar_bytes(self, name, content, mode="w:"):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode=mode) as archive:
            payload = content.encode("utf-8") if isinstance(content, str) else content
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        return buffer.getvalue()

    def test_scans_zip_and_tar_gzip_without_filename_extensions(self):
        (self.repo / "opaque-one.bin").write_bytes(self.zip_bytes("inside.txt", "ordinary text"))
        (self.repo / "opaque-two.data").write_bytes(self.tar_bytes("inside.txt", "ordinary tar text", "w:gz"))
        self.commit("opaque archives")
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_COMPLETE", result.stdout)
        self.assertNotIn(SAMPLE_ARCHIVE_VALUE, result.stdout + result.stderr)

    def test_detects_secret_in_historical_zip_blob_and_redacts_output(self):
        (self.repo / "payload.dat").write_bytes(
            self.zip_bytes("credentials.txt", f"aws_access_key_id = {SAMPLE_ARCHIVE_VALUE}")
        )
        self.commit("add archive with synthetic secret")
        (self.repo / "payload.dat").unlink()
        self.commit("remove archive from current tree")
        result = self.scan()
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SECRET_SCAN_FINDINGS", result.stdout + result.stderr)
        self.assertNotIn(SAMPLE_ARCHIVE_VALUE, result.stdout + result.stderr)

    def test_detects_secret_in_nested_zip_inside_tar_gzip(self):
        nested = self.zip_bytes("nested.txt", f"aws_access_key_id = {SAMPLE_ARCHIVE_VALUE}")
        (self.repo / "nested.tar.gz").write_bytes(self.tar_bytes("nested.zip", nested, "w:gz"))
        self.commit("nested archive with synthetic secret")
        result = self.scan()
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SECRET_SCAN_FINDINGS", result.stdout + result.stderr)
        self.assertNotIn(SAMPLE_ARCHIVE_VALUE, result.stdout + result.stderr)

    def test_rejects_zip_path_traversal(self):
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, "w") as archive:
            archive.writestr("../escape.txt", "ordinary text")
        (self.repo / "traversal.zip").write_bytes(payload.getvalue())
        self.commit("traversal archive")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)
        self.assertFalse((self.root / "escape.txt").exists())

    def test_rejects_corrupt_zip_signature_fail_closed(self):
        (self.repo / "corrupt.bin").write_bytes(b"PK\x03\x04truncated")
        self.commit("corrupt archive signature")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)

    def test_rejects_encrypted_zip_members(self):
        payload = bytearray(self.zip_bytes("encrypted.txt", "ordinary text", zipfile.ZIP_STORED))
        local = payload.find(b"PK\x03\x04")
        central = payload.find(b"PK\x01\x02")
        self.assertGreaterEqual(local, 0)
        self.assertGreaterEqual(central, 0)
        payload[local + 6] |= 0x01
        payload[central + 8] |= 0x01
        (self.repo / "encrypted.zip").write_bytes(payload)
        self.commit("encrypted archive")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)

    def test_rejects_tar_symlink_members(self):
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w:gz") as archive:
            link = tarfile.TarInfo("unsafe-link")
            link.type = tarfile.SYMTYPE
            link.linkname = "../outside"
            archive.addfile(link)
        (self.repo / "symlink.tar.gz").write_bytes(payload.getvalue())
        self.commit("tar symlink archive")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)

    def test_rejects_archive_expansion_ratio_beyond_limit(self):
        (self.repo / "bomb.zip").write_bytes(
            self.zip_bytes("large.txt", b"0" * (2 * 1024 * 1024))
        )
        self.commit("high expansion archive")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)

    def test_rejects_recognized_unsupported_archive_format(self):
        (self.repo / "opaque.bin").write_bytes(b"7z\xbc\xaf\x27\x1c" + b"\x00" * 32)
        self.commit("unsupported archive signature")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("ARCHIVE_SCAN_INVALID", result.stderr)


if __name__ == "__main__":
    unittest.main()
