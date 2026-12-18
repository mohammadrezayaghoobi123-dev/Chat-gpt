#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

GITLEAKS_BIN="${GITLEAKS_BIN:-/tmp/gitleaks-8.30.1/gitleaks}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
VALIDATOR_SCRIPT="${VALIDATOR_SCRIPT:-security/validate_gitleaks_allowlists.py}"
TEMP_ROOT="${TMPDIR:-${RUNNER_TEMP:-/tmp}}"
workspace="$(mktemp -d "${TEMP_ROOT%/}/gitleaks-history.XXXXXXXX")"
full_report="$workspace/full-history-redacted.json"
necessity_config="$workspace/necessity-reduced.toml"
necessity_report="$workspace/necessity-redacted.json"
trap 'rm -rf "$workspace"' EXIT

if "$GITLEAKS_BIN" git --config .gitleaks.toml --redact --exit-code 2 \
  --report-format json --report-path "$full_report" --log-opts="--all" .; then
  baseline_status=0
else
  baseline_status=$?
fi

# Baseline findings and operational errors are both hard stops.
if [ "$baseline_status" -ne 0 ]; then
  echo "Full-history baseline scan must be clean; observed exit code $baseline_status" >&2
  exit "$baseline_status"
fi
if [ ! -s "$full_report" ]; then
  echo "Full-history baseline report is missing or empty" >&2
  exit 1
fi
"$PYTHON_BIN" "$VALIDATOR_SCRIPT" --baseline-report "$full_report"

# Diagnostic phase: remove only the 31 independently pinned line exceptions.
# This scan deliberately does not claim necessity PASS until a reviewed,
# repository-pinned full-coordinate manifest exists and is compared below.
"$PYTHON_BIN" "$VALIDATOR_SCRIPT" --necessity-config "$necessity_config"
if [ ! -s "$necessity_config" ]; then
  echo "Reduced necessity configuration is missing or empty" >&2
  exit 1
fi

if "$GITLEAKS_BIN" git --config "$necessity_config" --redact --exit-code 2 \
  --report-format json --report-path "$necessity_report" --log-opts="--all" .; then
  necessity_status=0
else
  necessity_status=$?
fi

if [ "$necessity_status" -ne 2 ]; then
  echo "Necessity diagnostic expected Gitleaks finding exit code 2; observed $necessity_status" >&2
  exit 1
fi
if [ ! -s "$necessity_report" ]; then
  echo "Necessity diagnostic report is missing or empty" >&2
  exit 1
fi

# Print only the seven canonical identity fields. Never print Secret, Match,
# Line, author, email, or commit message. This is diagnostic evidence only.
"$PYTHON_BIN" - "$necessity_report" <<'PY'
import json
import pathlib
import re
import sys

path = pathlib.Path(sys.argv[1])
try:
    with path.open("r", encoding="utf-8") as handle:
        findings = json.load(handle)
except (OSError, UnicodeDecodeError, json.JSONDecodeError):
    print("NECESSITY_DIAGNOSTIC unavailable=invalid_report", file=sys.stderr)
    raise SystemExit(1)

if not isinstance(findings, list) or not findings:
    print("NECESSITY_DIAGNOSTIC unavailable=empty_or_non_array_report", file=sys.stderr)
    raise SystemExit(1)

fields = ("Commit", "File", "RuleID", "StartLine", "StartColumn", "EndLine", "EndColumn")
safe = []
for item in findings:
    if not isinstance(item, dict):
        print("NECESSITY_DIAGNOSTIC malformed=non_object", file=sys.stderr)
        raise SystemExit(1)
    record = {key: item.get(key) for key in fields}
    commit, file_path, rule, start_line, start_col, end_line, end_col = (record[key] for key in fields)
    valid_path = (
        isinstance(file_path, str) and 0 < len(file_path) <= 512
        and not file_path.startswith("/") and "\\" not in file_path
        and all(part not in {"", ".", ".."} for part in file_path.split("/"))
        and not any(ord(ch) < 32 or ord(ch) == 127 for ch in file_path)
    )
    if (
        not isinstance(commit, str) or re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit) is None
        or not valid_path
        or not isinstance(rule, str) or re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", rule) is None
        or any(type(value) is not int or value < 1 for value in (start_line, start_col, end_line, end_col))
        or end_line < start_line
        or (end_line == start_line and end_col <= start_col)
    ):
        print("NECESSITY_DIAGNOSTIC malformed=coordinate_record", file=sys.stderr)
        raise SystemExit(1)
    safe.append(record)

for record in safe:
    print("NECESSITY_COORDINATE " + json.dumps(record, sort_keys=True, separators=(",", ":")))
print(f"NECESSITY_DIAGNOSTIC findings={len(safe)} identity_fields_only=true manifest_verification=NOT_RUN")
PY

echo "full-history baseline: PASS"
echo "NECESSITY_NOT_RUN: UNKNOWN — diagnostic coordinates emitted; independent manifest review and exact comparison are still required."
