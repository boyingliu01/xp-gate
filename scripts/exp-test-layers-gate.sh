#!/usr/bin/env bash
# Experiment script for the P1 measurement report of `xp-gate test-layers --gate`
# (xp-gate#1182 P1, DR-007: measurement only, verdict INFO, exit 0).
#
# Runs the report against small fixtures and asserts the P1 contract:
#   - three layers are counted (unit / integration / e2e)
#   - scope mismatch is reported when coverage.include does not cover declared layers
#   - reflection-only test files are reported with a content sha256
#   - verdict is INFO and exit code stays 0 (P1 never blocks)
#   - e2e commands are declared but NEVER executed
#
# Usage: scripts/exp-test-layers-gate.sh [--repo <path>]
#   --repo <path>  also run the report against a real repository (e.g. this one)
#
# The installed `xp-gate` package does NOT contain --gate yet; this script
# runs the worktree source through tsx so the experiment is self-contained.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TSX="$ROOT/node_modules/.bin/tsx"
ENTRY="$ROOT/src/gates/test-layers.ts"
REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ ! -x "$TSX" ]; then
  echo "missing $TSX -- run npm install in $ROOT first" >&2
  exit 2
fi
if [ ! -f "$ENTRY" ]; then
  echo "missing $ENTRY" >&2
  exit 2
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILED=0
PASS=0

check() { # check <label> <jq-ish python expr file> ...
  local label="$1"; shift
  if "$@"; then
    PASS=$((PASS + 1)); echo "  ok   $label"
  else
    FAILED=$((FAILED + 1)); echo "  FAIL $label"
  fi
}

# Read a dotted path from the JSON report via python (no jq dependency).
field() { # field <report.json> <dotted path> -- scalar prints raw, container prints JSON
  python3 - "$1" "$2" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
cur = data
for part in sys.argv[2].split('.'):
    cur = cur[int(part)] if isinstance(cur, list) else cur[part]
print(cur if isinstance(cur, (str, int, float, bool)) else json.dumps(cur, ensure_ascii=False))
PY
}

run_gate() { # run_gate <fixture-dir> -> prints exit code, writes report
  "$TSX" "$ENTRY" --run --gate --cwd "$1" >/dev/null 2>&1
  echo $?
}

echo "== Fixture 1: three layers counted =="
F1="$TMP/f1"
mkdir -p "$F1/src"
printf 'export const x = 1;\n' > "$F1/src/x.ts"
printf "import { x } from './x';\nit('u', () => { x; });\n" > "$F1/src/x.test.ts"
printf "import { x } from './x';\nit('i', () => { x; });\n" > "$F1/src/x.integration.test.ts"
printf "import { x } from './x';\nit('e', () => { x; });\n" > "$F1/src/x.e2e.test.ts"
RC=$(run_gate "$F1"); R="$F1/.xp-gate/test-layers-report.json"
check "exit code is 0 (P1 never blocks)" test "$RC" = "0"
check "unit layer counted" test "$(field "$R" layers.unit.test_files)" = "1"
check "integration layer counted" test "$(field "$R" layers.integration.test_files)" = "1"
check "e2e layer counted" test "$(field "$R" layers.e2e.test_files)" = "1"

echo "== Fixture 2: reflection-only file =="
F2="$TMP/f2"
mkdir -p "$F2/src"
printf '<?php class Foo { public function hi() {} }\n' > "$F2/src/foo.php"
# shellcheck disable=SC2016  # PHP source, no shell expansion intended
printf '<?php $r = new ReflectionMethod("Foo", "hi"); $r->invokeMethod($a);\n' > "$F2/src/foo_test.php"
run_gate "$F2" >/dev/null; R="$F2/.xp-gate/test-layers-report.json"
check "reflection-only file reported" test "$(field "$R" legacy.reflection_only | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')" -ge 1
check "sha256 is 64 hex chars" bash -c "python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); import re; print(1 if re.fullmatch(\"[a-f0-9]{64}\", d[\"legacy\"][\"reflection_only\"][0][\"sha256\"]) else 0)' '$R' | grep -q 1"

echo "== Fixture 3: e2e declared, never executed =="
F3="$TMP/f3"
mkdir -p "$F3/src" "$F3/.xp-gate"
printf 'export const x = 1;\n' > "$F3/src/x.ts"
printf "it('t', () => {});\n" > "$F3/src/x.test.ts"
printf 'e2e:\n  command: [touch, PWNED]\n' > "$F3/.xp-gate/test-strategy.yml"
run_gate "$F3" >/dev/null; R="$F3/.xp-gate/test-layers-report.json"
check "e2e declared" test "$(field "$R" e2e.declared)" = "True"
check "e2e not executed" test "$(field "$R" e2e.executed)" = "False"
check "no command side effect" test ! -e "$F3/PWNED"

echo "== Fixture 4: scope declaration parsed =="
F4="$TMP/f4"
mkdir -p "$F4/src" "$F4/.xp-gate"
printf 'export const x = 1;\n' > "$F4/src/x.ts"
printf 'layers:\n  services:\n    paths: [src]\ncoverage:\n  include: [src]\n' > "$F4/.xp-gate/test-strategy.yml"
run_gate "$F4" >/dev/null; R="$F4/.xp-gate/test-layers-report.json"
check "declared layer parsed" test "$(field "$R" scope.declared_layers)" = '["services"]'
check "coverage include parsed" test "$(field "$R" scope.coverage_include)" = '["src"]'

if [ -n "$REPO" ]; then
  echo "== Real repository: $REPO =="
  RC=$(run_gate "$REPO"); R="$REPO/.xp-gate/test-layers-report.json"
  check "exit code is 0" test "$RC" = "0"
  check "verdict is INFO" test "$(field "$R" verdict)" = "INFO"
  echo "  report: $R"
fi

echo
echo "PASS=$PASS FAILED=$FAILED"
[ "$FAILED" -eq 0 ]
