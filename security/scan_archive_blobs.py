#!/usr/bin/env python3
"""Fail-closed secret scan for archive payloads in Git blobs reachable from refs.

Archive members are streamed from Git's object database, expanded in memory
under strict resource limits, staged under generated filenames, and scanned
with Gitleaks' default rules. Repository allowlists and gitleaks:allow comments
are intentionally not applied because the directory scanner cannot bind them
to an archive member's historical commit and path.
"""
from __future__ import annotations

import argparse
import bz2
import io
import lzma
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
import zlib

_OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
_MAX_OBJECT_LIST_BYTES = 128 * 1024 * 1024
_MAX_OBJECTS = 1_000_000
_MAX_ARCHIVE_BLOB_BYTES = 64 * 1024 * 1024
_MAX_MEMBER_BYTES = 16 * 1024 * 1024
_MAX_MEMBERS_PER_ARCHIVE = 10_000
_MAX_TOTAL_MEMBERS = 100_000
_MAX_NESTING_DEPTH = 4
_MAX_ARCHIVE_EXPANSION_BYTES = 128 * 1024 * 1024
_MAX_TOTAL_EXPANSION_BYTES = 512 * 1024 * 1024
_MAX_COMPRESSION_RATIO = 200
_MAX_LEAF_FILES = 100_000
_MAX_RUNTIME_SECONDS = 240
_GIT_TIMEOUT_SECONDS = 180
_ZIP_SIGNATURES = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")


class ArchiveScanError(RuntimeError):
    pass


def _environment() -> dict[str, str]:
    env = os.environ.copy()
    for key in tuple(env):
        if key.startswith("GIT_"):
            env.pop(key, None)
    env.update({
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_PAGER": "cat",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    })
    return env


def _git(repository: Path, args: list[str], input_data: bytes | None = None) -> bytes:
    try:
        result = subprocess.run(
            ["git", "-C", str(repository), *args],
            input=input_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_environment(),
            timeout=_GIT_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ArchiveScanError("git_object_enumeration_failed") from exc
    if result.returncode != 0:
        raise ArchiveScanError("git_object_enumeration_failed")
    if len(result.stdout) > _MAX_OBJECT_LIST_BYTES:
        raise ArchiveScanError("git_object_inventory_limit_exceeded")
    return result.stdout


def _snapshot(repository: Path) -> tuple[bytes, list[str]]:
    refs = _git(repository, ["for-each-ref", "--format=%(refname) %(objectname)"])
    raw_ids = _git(repository, ["rev-list", "--objects", "--all", "--no-object-names"])
    try:
        object_ids = raw_ids.decode("ascii").splitlines()
    except UnicodeError as exc:
        raise ArchiveScanError("git_object_inventory_invalid") from exc
    if not object_ids or len(object_ids) > _MAX_OBJECTS:
        raise ArchiveScanError("git_object_inventory_empty_or_over_limit")
    if any(_OBJECT_ID.fullmatch(item) is None for item in object_ids):
        raise ArchiveScanError("git_object_inventory_invalid")
    return refs, list(dict.fromkeys(object_ids))


def _reachable_blob_ids(repository: Path, object_ids: list[str]) -> list[str]:
    request = ("\n".join(object_ids) + "\n").encode("ascii")
    metadata = _git(
        repository,
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        request,
    )
    try:
        records = metadata.decode("ascii").splitlines()
    except UnicodeError as exc:
        raise ArchiveScanError("git_blob_metadata_invalid") from exc
    if len(records) != len(object_ids):
        raise ArchiveScanError("git_blob_metadata_count_mismatch")
    blobs: list[str] = []
    for expected_oid, record in zip(object_ids, records):
        fields = record.split(" ")
        if len(fields) != 3 or fields[0] != expected_oid or not fields[2].isdecimal():
            raise ArchiveScanError("git_blob_metadata_invalid")
        if fields[1] == "blob":
            blobs.append(expected_oid)
        elif fields[1] not in {"commit", "tree", "tag"}:
            raise ArchiveScanError("git_blob_metadata_type_invalid")
    return blobs


def _read_exact(stream, size: int) -> bytes:
    chunks = []
    remaining = size
    while remaining:
        chunk = stream.read(min(1024 * 1024, remaining))
        if not chunk:
            raise ArchiveScanError("git_blob_stream_truncated")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _discard_exact(stream, size: int) -> None:
    remaining = size
    while remaining:
        chunk = stream.read(min(1024 * 1024, remaining))
        if not chunk:
            raise ArchiveScanError("git_blob_stream_truncated")
        remaining -= len(chunk)


def _is_raw_tar_header(prefix: bytes) -> bool:
    if len(prefix) < 512:
        return False
    try:
        tarfile.TarInfo.frombuf(prefix[:512], encoding="utf-8", errors="surrogateescape")
        return True
    except (tarfile.TarError, ValueError, UnicodeError):
        return False


def _archive_kind(prefix: bytes) -> str | None:
    if prefix.startswith(_ZIP_SIGNATURES):
        return "zip"
    if (
        prefix.startswith(b"\x1f\x8b")
        or prefix.startswith(b"BZh")
        or prefix.startswith(b"\xfd7zXZ\x00")
    ):
        return "compressed"
    if (
        prefix.startswith(b"Rar!\x1a\x07")
        or prefix.startswith(b"7z\xbc\xaf\x27\x1c")
        or prefix.startswith(b"MSCF")
        or prefix.startswith(b"!<arch>\n")
        or prefix.startswith((b"070701", b"070702", b"070707"))
        or prefix.startswith(b"\x28\xb5\x2f\xfd")
    ):
        return "unsupported"
    if _is_raw_tar_header(prefix):
        return "tar"
    return None


def _decompress_bounded(payload: bytes) -> bytes:
    limit = _MAX_ARCHIVE_EXPANSION_BYTES + 1
    try:
        if payload.startswith(b"\x1f\x8b"):
            decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
            expanded = decoder.decompress(payload, limit)
            if decoder.unconsumed_tail or not decoder.eof or decoder.unused_data:
                raise ArchiveScanError("compressed_stream_truncated_oversized_or_concatenated")
        elif payload.startswith(b"BZh"):
            decoder = bz2.BZ2Decompressor()
            expanded = decoder.decompress(payload, max_length=limit)
            if not decoder.eof or decoder.unused_data:
                raise ArchiveScanError("compressed_stream_truncated_oversized_or_concatenated")
        elif payload.startswith(b"\xfd7zXZ\x00"):
            decoder = lzma.LZMADecompressor()
            expanded = decoder.decompress(payload, max_length=limit)
            if not decoder.eof or decoder.unused_data:
                raise ArchiveScanError("compressed_stream_truncated_oversized_or_concatenated")
        else:
            raise ArchiveScanError("compressed_stream_signature_unsupported")
    except ArchiveScanError:
        raise
    except (OSError, EOFError, lzma.LZMAError, ValueError, zlib.error) as exc:
        raise ArchiveScanError("compressed_stream_invalid") from exc
    if len(expanded) > _MAX_ARCHIVE_EXPANSION_BYTES:
        raise ArchiveScanError("archive_expansion_limit_exceeded")
    if len(expanded) > max(1, len(payload)) * _MAX_COMPRESSION_RATIO:
        raise ArchiveScanError("archive_compression_ratio_limit_exceeded")
    return expanded


def _validate_member_name(name: str) -> None:
    if (
        not isinstance(name, str)
        or not name
        or "\x00" in name
        or "\\" in name
        or name.startswith("/")
        or re.match(r"^[A-Za-z]:", name) is not None
        or any(part == ".." for part in name.split("/"))
    ):
        raise ArchiveScanError("archive_member_path_unsafe")


def _account_expansion(state: dict[str, int], amount: int) -> None:
    state["expanded_bytes"] += amount
    if state["expanded_bytes"] > _MAX_TOTAL_EXPANSION_BYTES:
        raise ArchiveScanError("total_archive_expansion_limit_exceeded")


def _stage_leaf(payload: bytes, workspace: Path, state: dict[str, int]) -> None:
    if not payload:
        return
    state["leaf_files"] += 1
    if state["leaf_files"] > _MAX_LEAF_FILES:
        raise ArchiveScanError("archive_leaf_file_count_limit_exceeded")
    destination = workspace / f"archive-member-{state['leaf_files']:08d}.txt"
    with destination.open("xb") as handle:
        handle.write(payload)


def _read_zip_member(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    if info.flag_bits & 0x1:
        raise ArchiveScanError("encrypted_archive_member_unsupported")
    mode = (info.external_attr >> 16) & 0xFFFF
    file_type = stat.S_IFMT(mode)
    if stat.S_ISLNK(mode) or file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
        raise ArchiveScanError("archive_special_member_unsupported")
    if info.is_dir():
        return b""
    if info.file_size < 0 or info.file_size > _MAX_MEMBER_BYTES:
        raise ArchiveScanError("archive_member_size_limit_exceeded")
    if info.compress_size == 0 and info.file_size > 0:
        raise ArchiveScanError("archive_compression_ratio_invalid")
    if info.compress_size > 0 and info.file_size / info.compress_size > _MAX_COMPRESSION_RATIO:
        raise ArchiveScanError("archive_compression_ratio_limit_exceeded")
    with archive.open(info, "r") as member:
        payload = member.read(_MAX_MEMBER_BYTES + 1)
    if len(payload) != info.file_size:
        raise ArchiveScanError("archive_member_size_mismatch")
    return payload


def _read_tar_member(archive: tarfile.TarFile, member: tarfile.TarInfo) -> bytes:
    if member.isdir():
        return b""
    if member.issym() or member.islnk() or member.isdev() or member.isfifo():
        raise ArchiveScanError("archive_special_member_unsupported")
    if not member.isfile():
        raise ArchiveScanError("archive_member_type_unsupported")
    if member.size < 0 or member.size > _MAX_MEMBER_BYTES:
        raise ArchiveScanError("archive_member_size_limit_exceeded")
    stream = archive.extractfile(member)
    if stream is None:
        raise ArchiveScanError("archive_member_read_failed")
    with stream:
        payload = stream.read(_MAX_MEMBER_BYTES + 1)
    if len(payload) != member.size:
        raise ArchiveScanError("archive_member_size_mismatch")
    return payload


def _scan_archive_payload(
    payload: bytes,
    depth: int,
    workspace: Path,
    state: dict[str, int],
) -> int:
    kind = _archive_kind(payload[:512])
    if kind is None:
        _stage_leaf(payload, workspace, state)
        return 0
    if kind == "unsupported":
        raise ArchiveScanError("recognized_archive_format_unsupported")
    if depth >= _MAX_NESTING_DEPTH:
        raise ArchiveScanError("archive_nesting_depth_limit_exceeded")
    if len(payload) > _MAX_ARCHIVE_BLOB_BYTES:
        raise ArchiveScanError("archive_blob_size_limit_exceeded")
    state["archives"] += 1

    if kind == "compressed":
        expanded = _decompress_bounded(payload)
        _account_expansion(state, len(expanded))
        nested_expansion = _scan_archive_payload(expanded, depth + 1, workspace, state)
        total = len(expanded) + nested_expansion
        if total > _MAX_ARCHIVE_EXPANSION_BYTES:
            raise ArchiveScanError("archive_expansion_limit_exceeded")
        return total

    local_expansion = 0
    if kind == "zip":
        try:
            with zipfile.ZipFile(io.BytesIO(payload), "r") as archive:
                infos = archive.infolist()
                if len(infos) > _MAX_MEMBERS_PER_ARCHIVE:
                    raise ArchiveScanError("archive_member_count_limit_exceeded")
                for info in infos:
                    _validate_member_name(info.filename)
                    if info.is_dir():
                        continue
                    state["members"] += 1
                    if state["members"] > _MAX_TOTAL_MEMBERS:
                        raise ArchiveScanError("archive_total_member_count_limit_exceeded")
                    member_payload = _read_zip_member(archive, info)
                    _account_expansion(state, len(member_payload))
                    local_expansion += len(member_payload)
                    local_expansion += _scan_archive_payload(
                        member_payload, depth + 1, workspace, state
                    )
        except ArchiveScanError:
            raise
        except (
            OSError, EOFError, NotImplementedError, RuntimeError,
            zipfile.BadZipFile, ValueError,
        ) as exc:
            raise ArchiveScanError("zip_archive_invalid_or_unsupported") from exc
    else:
        try:
            with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
                count = 0
                for member in archive:
                    count += 1
                    if count > _MAX_MEMBERS_PER_ARCHIVE:
                        raise ArchiveScanError("archive_member_count_limit_exceeded")
                    _validate_member_name(member.name)
                    if member.isdir():
                        continue
                    state["members"] += 1
                    if state["members"] > _MAX_TOTAL_MEMBERS:
                        raise ArchiveScanError("archive_total_member_count_limit_exceeded")
                    member_payload = _read_tar_member(archive, member)
                    _account_expansion(state, len(member_payload))
                    local_expansion += len(member_payload)
                    local_expansion += _scan_archive_payload(
                        member_payload, depth + 1, workspace, state
                    )
        except ArchiveScanError:
            raise
        except (OSError, EOFError, tarfile.TarError, ValueError) as exc:
            raise ArchiveScanError("tar_archive_invalid_or_unsupported") from exc

    if local_expansion > _MAX_ARCHIVE_EXPANSION_BYTES:
        raise ArchiveScanError("archive_expansion_limit_exceeded")
    if local_expansion > len(payload) * _MAX_COMPRESSION_RATIO:
        raise ArchiveScanError("archive_compression_ratio_limit_exceeded")
    return local_expansion


def _scan_reachable_blobs(
    repository: Path,
    blob_ids: list[str],
    workspace: Path,
) -> dict[str, int]:
    state = {"archives": 0, "members": 0, "leaf_files": 0, "expanded_bytes": 0}
    started = time.monotonic()
    with tempfile.TemporaryFile(mode="w+b") as request:
        request.write(("\n".join(blob_ids) + "\n").encode("ascii"))
        request.seek(0)
        try:
            process = subprocess.Popen(
                ["git", "-C", str(repository), "cat-file", "--batch"],
                stdin=request,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                env=_environment(),
            )
        except OSError as exc:
            raise ArchiveScanError("git_blob_stream_start_failed") from exc
        assert process.stdout is not None
        try:
            for expected_oid in blob_ids:
                if time.monotonic() - started > _MAX_RUNTIME_SECONDS:
                    raise ArchiveScanError("archive_scan_runtime_limit_exceeded")
                header = process.stdout.readline(256)
                fields = header.rstrip(b"\n").split(b" ")
                if (
                    len(fields) != 3
                    or fields[0].decode("ascii", "ignore") != expected_oid
                    or fields[1] != b"blob"
                ):
                    raise ArchiveScanError("git_blob_stream_header_invalid")
                try:
                    size = int(fields[2])
                except ValueError as exc:
                    raise ArchiveScanError("git_blob_stream_size_invalid") from exc
                if size < 0:
                    raise ArchiveScanError("git_blob_stream_size_invalid")
                prefix = _read_exact(process.stdout, min(size, 512))
                kind = _archive_kind(prefix)
                if kind is None:
                    _discard_exact(process.stdout, size - len(prefix))
                else:
                    if size > _MAX_ARCHIVE_BLOB_BYTES:
                        raise ArchiveScanError("archive_blob_size_limit_exceeded")
                    payload = prefix + _read_exact(process.stdout, size - len(prefix))
                    _scan_archive_payload(payload, 0, workspace, state)
                if process.stdout.read(1) != b"\n":
                    raise ArchiveScanError("git_blob_stream_separator_invalid")
            if process.stdout.read():
                raise ArchiveScanError("git_blob_stream_unexpected_trailing_data")
            if process.wait(timeout=_GIT_TIMEOUT_SECONDS) != 0:
                raise ArchiveScanError("git_blob_stream_failed")
        except (OSError, subprocess.TimeoutExpired) as exc:
            process.kill()
            process.wait()
            raise ArchiveScanError("git_blob_stream_failed_or_timed_out") from exc
        except Exception:
            process.kill()
            process.wait()
            raise
    return state


def _run_gitleaks(gitleaks_bin: str, workspace: Path, temporary: Path) -> int:
    if not any(workspace.iterdir()):
        return 0
    config = temporary / "archive-gitleaks.toml"
    ignore_file = temporary / ".gitleaksignore"
    report = temporary / "archive-findings-redacted.json"
    ignore_file.write_text("", encoding="utf-8")
    config.write_text(
        'title = "Archive member scan - default rules only"\n'
        '[extend]\n'
        'useDefault = true\n',
        encoding="utf-8",
    )
    command = [
        gitleaks_bin, "dir",
        "--config", str(config),
        "--gitleaks-ignore-path", str(ignore_file),
        "--ignore-gitleaks-allow",
        "--max-archive-depth", "0",
        "--redact",
        "--no-banner",
        "--no-color",
        "--exit-code", "2",
        "--report-format", "json",
        "--report-path", str(report),
        str(workspace),
    ]
    try:
        result = subprocess.run(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=_MAX_RUNTIME_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ArchiveScanError("gitleaks_archive_scan_failed_or_timed_out") from exc
    if result.returncode not in (0, 2):
        raise ArchiveScanError("gitleaks_archive_scan_operational_failure")
    try:
        import json
        findings = json.loads(report.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        raise ArchiveScanError("gitleaks_archive_report_invalid") from exc
    if not isinstance(findings, list):
        raise ArchiveScanError("gitleaks_archive_report_invalid")
    if (result.returncode == 0 and findings) or (result.returncode == 2 and not findings):
        raise ArchiveScanError("gitleaks_archive_report_exit_mismatch")
    return len(findings)


def scan_repository(repository: str | os.PathLike[str], gitleaks_bin: str) -> dict[str, int]:
    repo = Path(repository).resolve()
    if not repo.is_dir():
        raise ValueError("repository_must_be_an_existing_directory")
    if not gitleaks_bin or not Path(gitleaks_bin).is_file():
        raise ArchiveScanError("pinned_gitleaks_binary_unavailable")

    refs_before, object_ids = _snapshot(repo)
    blob_ids = _reachable_blob_ids(repo, object_ids)
    with tempfile.TemporaryDirectory(prefix="git-archive-secret-scan-") as temporary:
        root = Path(temporary)
        workspace = root / "members"
        workspace.mkdir()
        summary = _scan_reachable_blobs(repo, blob_ids, workspace)
        refs_after, objects_after = _snapshot(repo)
        if refs_before != refs_after or object_ids != objects_after:
            raise ArchiveScanError("git_ref_or_object_snapshot_changed_during_scan")
        summary["finding_count"] = _run_gitleaks(gitleaks_bin, workspace, root)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Scan archive contents in all Git blobs reachable from repository refs."
    )
    parser.add_argument("--repo", default=".")
    parser.add_argument("--gitleaks-bin", default=os.environ.get("GITLEAKS_BIN", "gitleaks"))
    args = parser.parse_args()
    try:
        summary = scan_repository(args.repo, args.gitleaks_bin)
    except (ArchiveScanError, OSError, ValueError) as exc:
        reason = str(exc) if isinstance(exc, ArchiveScanError) else "non_runtime_error"
        print(f"ARCHIVE_SCAN_INVALID reason={reason}", file=sys.stderr)
        return 1
    if summary["finding_count"]:
        print(
            "ARCHIVE_SECRET_SCAN_FINDINGS "
            f"archives={summary['archives']} members={summary['members']} "
            f"findings={summary['finding_count']}"
        )
        return 2
    print(
        "ARCHIVE_SCAN_COMPLETE "
        f"archives={summary['archives']} members={summary['members']} "
        f"leaf_files={summary['leaf_files']} expanded_bytes={summary['expanded_bytes']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
