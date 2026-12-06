#!/usr/bin/env python3
"""Exercise Gitleaks commit-count semantics against a synthetic Git repository."""

from __future__ import annotations

import argparse
import gzip
import os
import pathlib
import subprocess
import sys
import tempfile
import zipfile


def run(command: list[str], cwd: pathlib.Path, *, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(command, cwd=cwd, capture_output=True, check=check, timeout=120)


def git(repository: pathlib.Path, *args: str) -> None:
    run(["git", *args], repository)


def create_fixture(repository: pathlib.Path) -> None:
    git(repository, "init", "-q", "-b", "main")
    git(repository, "config", "user.name", "Gitleaks Coverage Test")
    git(repository, "config", "user.email", "gitleaks-coverage@example.invalid")

    (repository / "tracked.txt").write_text("root\n", encoding="utf-8")
    (repository / "remove-me.txt").write_text("remove me\n", encoding="utf-8")
    (repository / "a-delete.txt").write_text("delete me\n", encoding="utf-8")
    (repository / "delete-lines.txt").write_text("line one\nline two\n", encoding="utf-8")
    (repository / "rename-source.txt").write_text("before rename\n", encoding="utf-8")
    git(repository, "add", ".")
    git(repository, "commit", "-qm", "root")
    git(repository, "commit", "--allow-empty", "-qm", "empty commit")

    (repository / "delete-lines.txt").write_text("line one\n", encoding="utf-8")
    git(repository, "commit", "-qam", "deletion-only modification")

    (repository / "remove-me.txt").unlink()
    git(repository, "add", "-u", "remove-me.txt")
    git(repository, "commit", "-qm", "whole-file deletion")

    (repository / "a-delete.txt").unlink()
    (repository / "z-add.txt").write_text("added alongside deletion\n", encoding="utf-8")
    git(repository, "add", "-u", "a-delete.txt")
    git(repository, "add", "z-add.txt")
    git(repository, "commit", "-qm", "mixed deletion and addition")

    (repository / "tracked.txt").write_text("root\nmain change\n", encoding="utf-8")
    git(repository, "commit", "-qam", "text addition")

    os.chmod(repository / "tracked.txt", 0o755)
    git(repository, "add", "tracked.txt")
    git(repository, "commit", "-qm", "mode-only change")

    with zipfile.ZipFile(repository / "binary.zip", "w") as archive:
        archive.writestr("payload.txt", "archive fixture")
    git(repository, "add", "binary.zip")
    git(repository, "commit", "-qm", "binary archive change")

    (repository / "compressed.gz").write_bytes(gzip.compress(b"compressed archive fixture"))
    git(repository, "add", "compressed.gz")
    git(repository, "commit", "-qm", "gzip archive change")
    (repository / "binary.zip").unlink()
    git(repository, "add", "-u", "binary.zip")
    git(repository, "commit", "-qm", "binary archive deletion")

    (repository / "image.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00non-archive binary fixture")
    git(repository, "add", "image.png")
    git(repository, "commit", "-qm", "non-archive binary change")

    git(repository, "mv", "rename-source.txt", "rename-target.txt")
    with (repository / "rename-target.txt").open("a", encoding="utf-8") as handle:
        handle.write("after rename\n")
    git(repository, "add", "rename-target.txt")
    git(repository, "commit", "-qm", "renamed file with addition")

    git(repository, "branch", "feature")
    git(repository, "checkout", "-q", "feature")
    (repository / "feature.txt").write_text("feature\n", encoding="utf-8")
    git(repository, "add", "feature.txt")
    git(repository, "commit", "-qm", "feature change")
    git(repository, "checkout", "-q", "main")
    git(repository, "merge", "--no-ff", "-qm", "merge feature", "feature")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gitleaks-bin", required=True)
    parser.add_argument("--config", type=pathlib.Path, required=True)
    parser.add_argument("--verifier", type=pathlib.Path, default=pathlib.Path("security/verify_gitleaks_commit_coverage.py"))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="gitleaks-count-semantics-") as temporary:
        root = pathlib.Path(temporary)
        repository = root / "repository"
        repository.mkdir()
        create_fixture(repository)
        report = root / "report.json"
        scan_log = root / "gitleaks.log"
        scan = subprocess.run(
            [
                args.gitleaks_bin,
                "git",
                "--config", str(args.config.resolve()),
                "--redact",
                "--exit-code", "2",
                "--report-format", "json",
                "--report-path", str(report),
                "--log-opts=--all --no-merges --no-renames",
                ".",
            ],
            cwd=repository,
            capture_output=True,
            check=False,
            timeout=120,
        )
        scan_log.write_bytes(scan.stdout + scan.stderr)
        if scan.returncode != 0:
            sys.stderr.write(scan_log.read_text(encoding="utf-8", errors="replace"))
            print(f"GITLEAKS_SEMANTICS_FAIL: scanner exit={scan.returncode}", file=sys.stderr)
            return 1
        verified = subprocess.run(
            [
                sys.executable,
                str(args.verifier.resolve()),
                "--repository", str(repository),
                "--scan-log", str(scan_log),
            ],
            cwd=pathlib.Path.cwd(),
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        if verified.returncode != 0:
            sys.stderr.write(verified.stdout)
            sys.stderr.write(verified.stderr)
            return 1
        print("GITLEAKS_SEMANTICS_TEST status=pass")
        print(verified.stdout.strip())
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
