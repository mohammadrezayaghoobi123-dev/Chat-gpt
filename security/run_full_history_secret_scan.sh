#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

GITLEAKS_BIN="${GITLEAKS_BIN:-/tmp/gitleaks-8.30.1/gitleaks}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
VALIDATOR_SCRIPT="${VALIDATOR_SCRIPT:-security/validate_gitleaks_allowlists.py}"
TEMP_ROOT="${TMPDIR:-${RUNNER_TEMP:-/tmp}}"
workspace="$(mktemp -d "${TEMP_ROOT%/}/gitleaks-history.XXXXXXXX")"
full_report="$workspace/full-history-redacted.json"
gitleaks_log="$workspace/full-history-gitleaks.log"
# Exact historical line exceptions establish only baseline cleanliness.
# They are not a necessity proof; the separate 16-scan legacy matrix and
# independent full-coordinate oracle remain unimplemented.
trap 'rm -rf "$workspace"' EXIT

set +e
"$GITLEAKS_BIN" git --config .gitleaks.toml --redact --exit-code 2 \
  --report-format json --report-path "$full_report" --log-opts="--all" . 2>&1 | tee "$gitleaks_log"
pipeline_status=("${PIPESTATUS[@]}")
set -e
baseline_status="${pipeline_status[0]:-1}"
tee_status="${pipeline_status[1]:-1}"
if [ "$tee_status" -ne 0 ]; then
  echo "Full-history Gitleaks log capture failed" >&2
  exit 1
fi

# Baseline findings and operational errors are both hard stops.
# Emit only redacted-safe source coordinates so an operator can adjudicate the
# finding without ever printing Secret, Match, Line, author, or commit message.
if [ "$baseline_status" -ne 0 ]; then
  if [ -s "$full_report" ]; then
    python3 - "$full_report" <<'PY'
import json
import pathlib
import re
import sys

report_path = pathlib.Path(sys.argv[1])
try:
    with report_path.open("r", encoding="utf-8") as handle:
        report = json.load(handle)
except (OSError, UnicodeDecodeError, json.JSONDecodeError):
    print("GITLEAKS_BASELINE_DIAGNOSTICS unavailable=invalid_or_unreadable_report", file=sys.stderr)
    report = None

if isinstance(report, list):
    emitted = 0
    malformed = 0
    for finding in report:
        if not isinstance(finding, dict):
            malformed += 1
            continue
        commit = finding.get("Commit")
        path = finding.get("File")
        rule = finding.get("RuleID")
        coords = (
            finding.get("StartLine"),
            finding.get("StartColumn"),
            finding.get("EndLine"),
            finding.get("EndColumn"),
        )
        valid_path = (
            isinstance(path, str)
            and 0 < len(path) <= 512
            and not path.startswith("/")
            and "\\" not in path
            and all(part not in {"", ".", ".."} for part in path.split("/"))
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in path)
        )
        if (
            not isinstance(commit, str)
            or re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit) is None
            or not valid_path
            or not isinstance(rule, str)
            or re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", rule) is None
            or any(type(value) is not int or value < 1 for value in coords)
            or coords[2] < coords[0]
            or (coords[2] == coords[0] and coords[3] <= coords[1])
        ):
            malformed += 1
            continue
        emitted += 1
        if emitted <= 100:
            print(
                "GITLEAKS_BASELINE_FINDING "
                f"commit={commit} path={path} rule={rule} "
                f"start={coords[0]}:{coords[1]} end={coords[2]}:{coords[3]}",
                file=sys.stderr,
            )
    print(
        f"GITLEAKS_BASELINE_DIAGNOSTICS findings={len(report)} "
        f"identities_emitted={min(emitted, 100)} malformed={malformed} "
        f"truncated={max(emitted - 100, 0)}",
        file=sys.stderr,
    )
else:
    print("GITLEAKS_BASELINE_DIAGNOSTICS unavailable=report_not_array", file=sys.stderr)
PY
  fi
  echo "Full-history baseline scan must be clean; observed exit code $baseline_status" >&2
  exit "$baseline_status"
fi

if [ ! -s "$full_report" ]; then
  echo "Full-history baseline report is missing or empty" >&2
  exit 1
fi
"$PYTHON_BIN" "$VALIDATOR_SCRIPT" --baseline-report "$full_report"
gitleaks_scanned="$(grep -Eo '[0-9]+ commits scanned\\.' "$gitleaks_log" | awk '{print $1}' || true)"
if [[ ! "$gitleaks_scanned" =~ ^[0-9]+$ ]]; then
  echo "Full-history Gitleaks commit count is missing or ambiguous" >&2
  exit 1
fi
"$PYTHON_BIN" security/commit_tree_coverage_audit.py --gitleaks-count "$gitleaks_scanned"

echo "full-history baseline: PASS"
echo "NECESSITY_NOT_RUN: UNKNOWN — independent full-coordinate oracle and the reviewed 16-scan legacy allowlist matrix are not implemented. No allowlist necessity PASS is claimed."
