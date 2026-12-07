#!/usr/bin/env bash
set -euo pipefail

GITLEAKS_BIN="${GITLEAKS_BIN:-/tmp/gitleaks-8.30.1/gitleaks}"
if [[ ! -x "$GITLEAKS_BIN" ]]; then
  echo "FAIL: Gitleaks binary not found at $GITLEAKS_BIN" >&2
  exit 2
fi
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT
SECRET="$(python3 -c 'import base64; print(base64.b64decode("MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=").decode())')"

run_case() {
  local name="$1" file_path="$2" commit_scope="$3" secret_value="$4" expected="$5"
  local dir="$ROOT/$name"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" config user.name "Gitleaks Behavioral Test"
  git -C "$dir" config user.email "gitleaks-test@example.invalid"
  mkdir -p "$dir/$(dirname "$file_path")"
  printf 'api_key = "%s"\n' "$secret_value" > "$dir/$file_path"
  git -C "$dir" add "$file_path"
  git -C "$dir" commit -qm "add controlled secret fixture"
  local actual_commit
  actual_commit="$(git -C "$dir" rev-parse HEAD)"
  local allow_commit="$actual_commit"
  if [[ "$commit_scope" == "wrong" ]]; then
    allow_commit="0000000000000000000000000000000000000000"
  fi
  cat > "$dir/gitleaks.toml" <<EOF
title = "Gitleaks behavioral test"
minVersion = "8.30.1"
[extend]
useDefault = true
[[allowlists]]
description = "Exact behavioral test exception"
targetRules = ["generic-api-key"]
condition = "AND"
commits = ["$allow_commit"]
paths = ['''^allowed/fixture\.txt$''']
regexTarget = "secret"
regexes = ['''^$SECRET$''']
EOF
  local report="$dir/report.json"
  local status=0
  "$GITLEAKS_BIN" git --config "$dir/gitleaks.toml" --redact \
    --report-format json --report-path "$report" --exit-code 2 "$dir" >/dev/null 2>&1 || status=$?
  if [[ "$expected" == "clean" ]]; then
    if [[ "$status" -ne 0 ]]; then
      echo "FAIL: $name expected clean result, exit=$status" >&2
      cat "$report" >&2 || true
      return 1
    fi
    echo "PASS: $name exact allowlist suppresses only the intended finding"
  else
    if [[ "$status" -eq 0 || ! -s "$report" ]]; then
      echo "FAIL: $name expected a detected finding, exit=$status" >&2
      cat "$report" >&2 || true
      return 1
    fi
    if ! python3 - "$report" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    findings = json.load(handle)
raise SystemExit(0 if isinstance(findings, list) and findings else 1)
PY
    then
      echo "FAIL: $name did not produce a valid non-empty finding report" >&2
      return 1
    fi
    echo "PASS: $name out-of-scope finding remains detectable"
  fi
}
run_case "exact-allowed" "allowed/fixture.txt" "exact" "$SECRET" "clean"
run_case "wrong-path" "outside/fixture.txt" "exact" "$SECRET" "finding"
run_case "wrong-commit" "allowed/fixture.txt" "wrong" "$SECRET" "finding"
WRONG_VALUE="$(python3 -c 'import base64; print(base64.b64decode("YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODk=").decode())')"
run_case "wrong-value" "allowed/fixture.txt" "exact" "$WRONG_VALUE" "finding"
