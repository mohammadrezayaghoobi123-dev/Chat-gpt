#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

GITLEAKS_BIN="${GITLEAKS_BIN:-/tmp/gitleaks-8.30.1/gitleaks}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
VALIDATOR_SCRIPT="${VALIDATOR_SCRIPT:-security/validate_gitleaks_allowlists.py}"
COMMIT_INVENTORY_SCRIPT="${COMMIT_INVENTORY_SCRIPT:-security/count_git_addition_commits.py}"
TEMP_ROOT="${TMPDIR:-${RUNNER_TEMP:-/tmp}}"
workspace="$(mktemp -d "${TEMP_ROOT%/}/gitleaks-history.XXXXXXXX")"
full_report="$workspace/full-history-redacted.json"
baseline_log="$workspace/gitleaks-baseline.log"
# The previous one-scan/13-line diagnostic is not the reviewed 16-scan
# legacy allowlist matrix and must not be reported as a necessity proof.
trap 'rm -rf "$workspace"' EXIT

# Archive traversal is deliberately disabled for this pinned scan. The
# independent commit inventory mirrors this exact max-archive-depth=0 scope.
if "$GITLEAKS_BIN" git --config .gitleaks.toml --max-archive-depth 0 --redact --exit-code 2 \
  --report-format json --report-path "$full_report" --log-opts="--all" . >"$baseline_log" 2>&1; then
  baseline_status=0
else
  baseline_status=$?
fi

# Gitleaks v8.30.1 is explicitly run with --max-archive-depth 0. Archive
# contents are therefore outside this scan's scope. It can also report "no
# leaks found" and exit 0 after its internal git-log stream aborts before
# scanning any commits. Never trust exit 0 alone:
# require exactly one positive scan-count record. Keep the raw diagnostic stream
# inside the private temporary workspace and never echo or upload it.
if [ "$baseline_status" -eq 0 ]; then
  coverage_inventory="$workspace/git-addition-inventory.json"
  "$PYTHON_BIN" "$COMMIT_INVENTORY_SCRIPT" --output "$coverage_inventory"
  "$PYTHON_BIN" - "$baseline_log" "$coverage_inventory" <<'PY'
import json
import pathlib
import re
import sys

try:
    lines = pathlib.Path(sys.argv[1]).read_text(
        encoding="utf-8", errors="replace"
    ).splitlines()
    inventory = json.loads(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8"))
except (OSError, UnicodeDecodeError, json.JSONDecodeError):
    print("GITLEAKS_SCAN_COVERAGE_INVALID", file=sys.stderr)
    raise SystemExit(1)

counts = []
ansi_escape = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
for line in lines:
    normalized = ansi_escape.sub("", line)
    match = re.search(r"\bINF\s+([0-9]+)\s+commits scanned\.\s*$", normalized, re.IGNORECASE)
    if match is not None:
        counts.append(int(match.group(1)))

expected = inventory.get("eligible_text_diff_commit_count") if isinstance(inventory, dict) else None
if (
    len(counts) != 1
    or counts[0] <= 0
    or type(expected) is not int
    or expected <= 0
):
    print("GITLEAKS_SCAN_COVERAGE_INVALID", file=sys.stderr)
    raise SystemExit(1)

if counts[0] != expected:
    print(
        f"GITLEAKS_SCAN_COVERAGE_MISMATCH expected={expected} observed={counts[0]}",
        file=sys.stderr,
    )
    raise SystemExit(1)

print(f"GITLEAKS_SCAN_COVERAGE_PARITY commits={expected}")
PY
fi

# Baseline findings and operational errors are both hard stops.
# Emit only redacted-safe source coordinates so an operator can adjudicate the
# finding without ever printing Secret, Match, Line, author, or commit message.
if [ "$baseline_status" -ne 0 ]; then
  if [ -s "$full_report" ]; then
    python3 - "$full_report" "${GITLEAKS_DIAGNOSTICS_PATH:-}" <<'PY'
import json
import pathlib
import re
import sys

report_path = pathlib.Path(sys.argv[1])
diagnostics_path = sys.argv[2] if len(sys.argv) > 2 else ""
diagnostics = {
    "schemaVersion": 1,
    "status": "unavailable",
    "findingCount": None,
    "identities": [],
    "malformedCount": None,
    "truncatedCount": None,
}
try:
    with report_path.open("r", encoding="utf-8") as handle:
        report = json.load(handle)
except (OSError, UnicodeDecodeError, json.JSONDecodeError):
    print("GITLEAKS_BASELINE_DIAGNOSTICS unavailable=invalid_or_unreadable_report", file=sys.stderr)
    report = None

if isinstance(report, list):
    emitted = 0
    malformed = 0
    identities = []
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
            identities.append({
                "commit": commit,
                "path": path,
                "rule": rule,
                "startLine": coords[0],
                "startColumn": coords[1],
                "endLine": coords[2],
                "endColumn": coords[3],
            })
            print(
                "GITLEAKS_BASELINE_FINDING "
                f"commit={commit} path={path} rule={rule} "
                f"start={coords[0]}:{coords[1]} end={coords[2]}:{coords[3]}",
                file=sys.stderr,
            )
    diagnostics = {
        "schemaVersion": 1,
        "status": "parsed",
        "findingCount": len(report),
        "identities": identities,
        "malformedCount": malformed,
        "truncatedCount": max(emitted - 100, 0),
    }
    print(
        f"GITLEAKS_BASELINE_DIAGNOSTICS findings={len(report)} "
        f"identities_emitted={min(emitted, 100)} malformed={malformed} "
        f"truncated={max(emitted - 100, 0)}",
        file=sys.stderr,
    )
else:
    print("GITLEAKS_BASELINE_DIAGNOSTICS unavailable=report_not_array", file=sys.stderr)

if diagnostics_path:
    destination = pathlib.Path(diagnostics_path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(diagnostics, sort_keys=True, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    destination.chmod(0o600)
PY
  fi
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    python3 - "${GITLEAKS_DIAGNOSTICS_PATH:-}" "$baseline_status" "$GITHUB_OUTPUT" <<'PY'
import json
import pathlib
import sys

diagnostics_path = sys.argv[1]
exit_code = int(sys.argv[2])
output_path = pathlib.Path(sys.argv[3])
diagnostics = {}
if diagnostics_path:
    try:
        diagnostics = json.loads(pathlib.Path(diagnostics_path).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        diagnostics = {}

status = diagnostics.get("status")
if status not in {"parsed", "unavailable"}:
    status = "unavailable"

def safe_count(key):
    value = diagnostics.get(key)
    return value if type(value) is int and value >= 0 else -1

finding_count = safe_count("findingCount")
malformed_count = safe_count("malformedCount")
truncated_count = safe_count("truncatedCount")
with output_path.open("a", encoding="utf-8") as handle:
    handle.write(f"baseline_exit_code={exit_code}\n")
    handle.write(f"diagnostic_status={status}\n")
    handle.write(f"finding_count={finding_count}\n")
    handle.write(f"malformed_count={malformed_count}\n")
    handle.write(f"truncated_count={truncated_count}\n")
print(
    "GITLEAKS_BASELINE_SUMMARY "
    f"exit={exit_code} status={status} findings={finding_count} "
    f"malformed={malformed_count} truncated={truncated_count}",
    file=sys.stderr,
)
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

echo "full-history baseline: PASS"
echo "NECESSITY_NOT_RUN: UNKNOWN — independent full-coordinate oracle and the reviewed 16-scan legacy allowlist matrix are not implemented. No allowlist necessity PASS is claimed."
