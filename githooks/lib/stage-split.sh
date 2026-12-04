#!/usr/bin/env bash
#
# Stage split for test and coverage judgment (#907).
#
# "Did the tests pass" and "is the coverage floor met" are two questions with
# different budgets. Measured on this repository, one test file:
#
#     vitest run              12.9 s   243 MB RSS
#     vitest run --coverage   26.6 s   474 MB RSS
#
# -- the instrumentation doubles both. On an 8 GB box a full instrumented suite
# exhausted swap and the machine had to be restarted. On a consumer PHP project
# the same file measured 150 ms without a coverage report and 1448 ms with one,
# of which ~79 ms was the tests themselves.
#
# So: pre-commit judges the TESTS (incremental is fine). pre-push runs the FULL
# suite with coverage and enforces the floor.
#
# WHY THE HELPER EXISTS AT ALL. Half of this change is worse than neither half: if
# commit stops measuring coverage and push never starts, the floor is verified
# nowhere while every gate stays green. Both halves live here so a future edit to
# one is visible next to the other, and so the push half can be unit-tested
# without building a project that really has a coverage report.
#
# This file is sourced; it must not execute anything at load time.

# The reason recorded at commit time when coverage was deliberately not judged.
#
# It must name the stage that WILL judge it. "Not checked" without "checked
# later, by pre-push" reads like a gap; with it, it reads as a decision. #903 made
# SKIP mean "not judged" -- this reuses that state and does NOT turn it back into
# a PASS, which would re-open #903.
XP_GATE_COMMIT_COVERAGE_REASON="coverage_deferred_to_push: the commit stage judges tests only; the coverage floor is enforced by pre-push"

# Mark the commit stage's coverage gap on a gate's status/detail pair.
#
# Variables are set INDIRECTLY (the caller passes names) so this works with any
# gate's naming scheme without a second copy per gate.
#
# Escalates rather than assigns: a gate that already recorded BLOCK keeps it.
#
#   $1 status variable name, e.g. GATE_5_STATUS
#   $2 detail variable name, e.g. GATE_5_DETAIL
xp_gate_stage_mark_commit_coverage_gap() {
  local _status_var="${1:?status variable name required}"
  local _detail_var="${2:?detail variable name required}"
  xp_gate_status_escalate "$_status_var" "SKIP"
  xp_gate_detail_append "$_detail_var" "$XP_GATE_COMMIT_COVERAGE_REASON"
}

# The push-stage verdict for a measured coverage percentage.
#
# Fails CLOSED on an unmeasurable number (#570). An empty or non-numeric value
# means the measurement did not happen, and "did not happen" must never reach the
# comparison -- `[ "" -lt 80 ]` is a syntax error that old code read as "not
# below", which is how a missing report became a pass.
#
#   $1 exit-code variable name  -> 0 pass, 1 block
#   $2 status variable name     -> PASS or BLOCK (the vocabulary gate-status.sh
#                                  accepts; "FAIL" is not a status there)
#   $3 measured percentage (may be empty)
#   $4 floor
xp_gate_coverage_gate_verdict() {
  local _rc_var="${1:?rc variable required}"
  local _status_var="${2:?status variable required}"
  local _pct="${3:-}"
  local _floor="${4:-80}"
  case "$_pct" in
    ''|*[!0-9.]*)
      printf -v "$_rc_var" '%s' 1
      printf -v "$_status_var" '%s' BLOCK
      return 0
      ;;
  esac
  xp_gate_status_escalate "$_status_var" "PASS"
  # Integer comparison after a decimal strip: the floor is an integer and a
  # fractional point does not change whether the floor was met.
  local _int=${_pct%%.*}
  if [ "$_int" -lt "$_floor" ]; then
    printf -v "$_rc_var" '%s' 1
    xp_gate_status_escalate "$_status_var" "BLOCK"
  else
    printf -v "$_rc_var" '%s' 0
  fi
  return 0
}

# Whether the push stage should skip the full suite.
#
#   $1 "true" when the push is documentation-only
#   $2 skip variable name   -> true/false
#   $3 reason variable name -> why
xp_gate_push_suite_selection() {
  local _doc_only="${1:-false}"
  local _skip_var="${2:?skip variable name required}"
  local _why_var="${3:?reason variable name required}"
  if [ "$_doc_only" = "true" ]; then
    printf -v "$_skip_var" '%s' true
    printf -v "$_why_var" '%s' "docs_only_push"
    return 0
  fi
  printf -v "$_skip_var" '%s' false
  printf -v "$_why_var" '%s' ""
  return 0
}

# Run the FULL suite with coverage and print the measured percentage.
#
# Prints nothing and returns 1 when the suite failed or produced no number: the
# caller must treat both as "not measured", never as "fine".
#
# This is the push-stage entry point; pre-push calls it by this exact name
# (AC-907-04 asserts the call site exists, because a helper nobody calls is how
# the coverage floor would silently stop being enforced).
xp_gate_run_full_suite_with_coverage() {
  local _root="${1:-.}"
  local _out _rc
  # The repository's own runner first: a consumer with a `test:coverage` script
  # owns its own flags (xdist workers, memory ceilings), and overriding them from
  # here is how `pytest -n auto` exhausted the issue reporter's swap.
  if [ -f "$_root/package.json" ] && grep -q '"test:coverage"' "$_root/package.json" 2>/dev/null; then
    _out=$(cd "$_root" && npm run --silent test:coverage 2>&1)
    _rc=$?
  elif [ -x "$_root/node_modules/.bin/vitest" ]; then
    _out=$(cd "$_root" && ./node_modules/.bin/vitest run --coverage 2>&1)
    _rc=$?
  else
    printf '%s\n' ""
    return 1
  fi
  [ "$_rc" -eq 0 ] || { printf '%s\n' ""; return 1; }

  # Read the MACHINE-READABLE summary before scraping the human table.
  #
  # The first version of this helper parsed the printed table only. Measured
  # against a real run that wrote the JSON but printed no table (a runner wrapper,
  # a custom reporter, `--silent`): the helper returned an empty string, which the
  # verdict correctly treated as fail-closed and BLOCKED the push -- safe, but
  # with the reason "coverage % is below the floor", which names a measurement
  # that never happened. The JSON is the contract; the table is presentation.
  local _json
  for _json in "$_root/coverage/coverage-summary.json" "$_root/coverage/coverage-final.json"; do
    if [ -f "$_json" ]; then
      local _pct
      _pct=$(node -e '
        try {
          const s = require(process.argv[1])
          const total = s.total || s
          const lines = total.lines && total.lines.pct
          const stmts = total.statements && total.statements.pct
          const v = Number(lines !== undefined ? lines : stmts)
          if (Number.isFinite(v)) console.log(v)
        } catch { /* unreadable summary: fall through to the table */ }
      ' "$_json" 2>/dev/null)
      if [ -n "$_pct" ]; then
        printf '%s\n' "$_pct"
        return 0
      fi
    fi
  done

  # Fall back to the printed table for runners that report only there.
  printf '%s\n' "$_out" | awk '
    /All files|^ *Total/ { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+(\.[0-9]+)?$/) { print $i; exit } }
  '
  return 0
}
