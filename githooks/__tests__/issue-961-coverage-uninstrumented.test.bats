#!/usr/bin/env bats
# @test REQ-961
# @intent Committing one source file whose name matches no test file was impossible.
#         The gate ran the FULL suite without coverage -- that is #907's deliberate
#         commit-stage policy, and the branch announces it as "coverage judged at
#         push" -- and then the coverage verdict demanded a report the same run had
#         been told never to produce:
#
#             ⚠️  TEST PAIRING WARNING: Source file without corresponding test
#             ✅ PASSED - Full test suite passed (coverage judged at push, #907).
#             ❌ BLOCKED - coverage/coverage-summary.json not found.
#
#         Two siblings of that branch (changed test files, related tests) escape on
#         PARTIAL_TEST_RUN; the "no related tests" branch set nothing, so the only
#         commits affected were exactly the ones with a source file and no matching
#         test. The two workarounds were both unacceptable: touch an unrelated test,
#         or --no-verify.
#
#         The message was wrong in a second, separate way: when the report exists
#         but predates the run, the gate said "not found". Two different diagnoses,
#         two different fixes -- re-measure this tree, versus measure at all.
#
#         Reverse judgement throughout: #570 exists because deleting the report
#         switched the gate off. A run that was NOT marked uninstrumented must still
#         block with no report, and a stale report must still block.
# @covers AC-961-01, AC-961-02, AC-961-03, AC-961-04
bats_require_minimum_version 1.5.0

setup() {
  # #798: the code under test lives in gate-entries/, so PRE_COMMIT is the
  # CONCATENATED chain. Extraction anchored to pre-commit alone yields an empty
  # slice and every case then dies on the anti-vacuity guard instead of behaviour.
  PRE_COMMIT="$BATS_TEST_TMPDIR/gate-chain.sh"
  cat "$BATS_TEST_DIRNAME/../pre-commit" \
      "$BATS_TEST_DIRNAME/../gate-driver.sh" \
      "$BATS_TEST_DIRNAME"/../gate-entries/*.sh 2>/dev/null > "$PRE_COMMIT"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
  cd "$TEST_DIR" || return 1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# The whole Stage 2 coverage case statement, extracted from the real hook. Anchored
# on the initializer and the closing `esac`, and syntax-checked before use: an
# unbalanced cut would eval to nothing and every assertion would measure a no-op.
stage2_block() {
  awk '
    /^  COVERAGE_ENFORCED=false$/ { stage2 = 1; next }
    stage2 && /^  case "\$CURRENT_LANG" in$/ { capture = 1 }
    capture { print }
    capture && /^  esac$/ { exit }
  ' "$PRE_COMMIT"
}

# Run the extracted Stage 2 block for one language.
#
# Caller-controlled facts arrive through the environment, because they are exactly
# the facts Stage 1 would have established:
#   PARTIAL / UNINSTRUMENTED / SKIPPED / RAN  -- the run's own record of itself
#   EVIDENCE  -- whether a coverage artefact is staged evidence (#601)
#   START     -- the gate's start stamp, which decides stale-vs-current
#   $1        -- the language
run_stage2() {
  local lang="$1"
  block=$(stage2_block)
  [ -n "$block" ] || { echo "EXTRACTION-EMPTY"; return 91; }
  printf '%s\n' "$block" > "$TEST_DIR/stage2.sh"
  bash -n "$TEST_DIR/stage2.sh" 2> "$TEST_DIR/blk.err" \
    || { echo "EXTRACTION-UNPARSEABLE: $(cat "$TEST_DIR/blk.err")"; return 92; }
  grep -q 'COVERAGE_ENFORCED' "$TEST_DIR/stage2.sh" \
    || { echo "EXTRACTION-MISSING-BODY"; return 93; }
  (
    set -u
    cd "$TEST_DIR" || exit 90
    CURRENT_LANG="$lang"
    PARTIAL_TEST_RUN="${PARTIAL:-}"
    COVERAGE_UNINSTRUMENTED="${UNINSTRUMENTED:-}"
    TESTS_SKIPPED="${SKIPPED:-}"
    TESTS_RAN_ANY="${RAN:-}"
    STALE_COVERAGE_REPORT=""
    # shellcheck disable=SC1091
    source "$BATS_TEST_DIRNAME/../gate-entries/gate-5-entry.sh"
    GATE_5_COVERAGE_EVIDENCE="${EVIDENCE:-true}"
    GATE_5_START="${START:-}"
    COV_EXIT=0
    COVERAGE_ENFORCED=false
    COVERAGE_THRESHOLD=80
    COVERAGE_PERCENT=""
    # shellcheck disable=SC1091
    source "$BATS_TEST_DIRNAME/../lib/coverage-total.sh"
    parse_lcov_coverage() { echo 0; }
    stage2_rc=0
    source "$TEST_DIR/stage2.sh" || stage2_rc=$?
    [ "$stage2_rc" -ne 0 ] && exit "$stage2_rc"
    echo "VERDICT=COMPLETED"
  )
}

@test "AC-961-04: the Stage 2 extraction parses and carries the TypeScript arm (anti-vacuity)" {
  block=$(stage2_block)
  [ -n "$block" ]
  printf '%s\n' "$block" > "$TEST_DIR/stage2.sh"
  bash -n "$TEST_DIR/stage2.sh"
  grep -q '"typescript")' "$TEST_DIR/stage2.sh"
  # The new arm must be present, or case AC-961-01 would pass for the wrong reason.
  grep -q 'COVERAGE_UNINSTRUMENTED' "$TEST_DIR/stage2.sh"
  grep -q 'STALE_COVERAGE_REPORT' "$TEST_DIR/stage2.sh"
}

@test "AC-961-01: an uninstrumented full run does not demand a coverage report" {
  export UNINSTRUMENTED=true RAN=true
  run run_stage2 "typescript"
  [ "$status" -eq 0 ]
  [[ "$output" == *"VERDICT=COMPLETED"* ]]
  [[ "$output" != *"BLOCKED"* ]]
  # And it says WHY, naming the push stage where the floor really is enforced.
  [[ "$output" == *"without coverage instrumentation"* ]]
  [[ "$output" == *"push"* ]]
}

@test "AC-961-01: the disclosure does not call a full suite a subset" {
  # The sibling branches still use the "subset test run" wording; a full run marked
  # uninstrumented must not borrow it, because it is not a subset.
  export UNINSTRUMENTED=true RAN=true
  run run_stage2 "typescript"
  [[ "$output" != *"subset test run"* ]]
}

@test "AC-961-02: without that marker the same state still BLOCKS (#570 preserved)" {
  # This is the reverse judgement: the exemption must be a stated reason, not the
  # mere absence of a report. Deleting the coverage directory must not be an
  # off-switch, so an unmarked run with tests and no report still fails closed.
  export RAN=true
  run run_stage2 "typescript"
  [ "$status" -ne 0 ]
  [[ "$output" != *"VERDICT=COMPLETED"* ]]
  [[ "$output" == *"BLOCKED"* ]]
}

@test "AC-961-03: a report that predates the run is reported as out of date, not missing" {
  mkdir -p coverage
  printf '%s\n' '{"total":{"lines":{"pct":95}}}' > coverage/coverage-summary.json
  # A start stamp in the future makes the on-disk report stale by construction,
  # without depending on clock resolution or on waiting.
  export EVIDENCE=false START=$(( ($(date +%s) + 600) * 1000 ))
  run run_stage2 "typescript"
  [ "$status" -ne 0 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"OUT OF DATE"* ]]
  # The defect was this exact sentence: the file is on disk and plainly visible.
  [[ "$output" != *"not found"* ]]
}

@test "AC-961-04: the two instrumentation-free full-suite branches both set the marker" {
  # Structural, and deliberately paired with the behavioural cases above: those prove
  # the verdict honours the marker, this one proves Stage 1 sets it in BOTH branches
  # that run an uninstrumented full suite. Fixing only one leaves the other blocking.
  [ "$(grep -c 'COVERAGE_UNINSTRUMENTED=true' "$PRE_COMMIT")" -eq 2 ]
}
