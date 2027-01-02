#!/usr/bin/env bats
#
# @test REQ-903 a subset test run must not record PASS for a coverage floor it never checked
# @intent Measured on xp-gate 0.41.52 against a real project (`repo-profile`,
#         2026-12-04). G-TEST/G-COVERAGE printed
#
#             G-TEST/G-COVERAGE: Tests + Coverage   PASS (coverage: 15%, subset run -- global floor not checked)
#
#         and the journal recorded
#
#             {"status": "PASS", "reason": "partial_test_run_coverage_not_applicable",
#              "actual": {"coverage": "27", "applies_to": "subset"}}
#
#         -- PASS beside `applies_to: subset`. The line said the floor was not
#         checked and the verdict said the gate passed anyway.
#
#         This is the #554 / #800 / #830 family: "not checked" recorded as
#         "passed". What makes THIS recurrence worth its own suite is where the
#         rule already lived: `gate-5-entry.sh` carries a comment stating
#         "a branch that records its own verdict must not be re-decided by the
#         block epilogue", and `gate-status.sh` defines the ordering
#         BLOCK > WARN > SKIP > PASS with `xp_gate_status_escalate` to apply it.
#         The rule was written, the API was built, and G-TEST/G-COVERAGE called it ZERO
#         times. A reader of the library would conclude this was solved.
#
#         The fix is one line: escalate to SKIP instead of only appending prose.
#
# @covers AC-903-01 a subset run's verdict is SKIP, not PASS
# @covers AC-903-02 the reason still explains WHY (it is not just a downgrade)
# @covers AC-903-03 a gate that already recorded something stricter is not lowered
# @covers AC-903-04 a full run is unaffected
# @covers AC-903-05 a second sub-check's reason is APPENDED, not discarded
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-5-entry.sh"
  LIB="$REPO/githooks/lib/gate-status.sh"
  # The block under test also calls xp_gate_stage_mark_commit_coverage_gap,
  # which lives in stage-split.sh. With only gate-status.sh sourced the block
  # died at "command not found" and the test read that as "the downgrade carries
  # no reason" -- a missing library reported as a verdict defect.
  STAGE_LIB="$REPO/githooks/lib/stage-split.sh"
}

# Reproduce the block under test in isolation. The whole gate cannot be run here
# (it shells out to vitest, jacoco and five other toolchains), and the defect is
# in a decision this block makes from two inputs: PARTIAL_TEST_RUN and the
# already-recorded status. Extracting those lines from the REAL file -- rather
# than restating them -- is what keeps the test from passing on a copy that
# drifted from the gate.
run_partial_block() {
  local status="$1" detail="$2"
  bash -c '
    set -u
    . "$1"           # gate-status.sh: xp_gate_status_escalate / xp_gate_detail_append
    . "$4"           # stage-split.sh: xp_gate_stage_mark_commit_coverage_gap
    GATE_5_STATUS="$2"
    GATE_5_DETAIL="$3"
    PARTIAL_TEST_RUN=true
    GATE_5_COVERAGE_APPLIES_TO=""
    # The exact lines from githooks/gate-entries/gate-5-entry.sh.
    '"$(sed -n '/^if \[ "${PARTIAL_TEST_RUN:-false}" = "true" \]; then$/,/^fi$/p' "$ENTRY")"'
    printf "status=%s\ndetail=%s\napplies_to=%s\n" "$GATE_5_STATUS" "$GATE_5_DETAIL" "$GATE_5_COVERAGE_APPLIES_TO"
  ' _ "$LIB" "$status" "$detail" "$STAGE_LIB"
}

@test "AC-903-01: a subset run whose coverage floor was never checked is SKIP, not PASS" {
  run run_partial_block "PASS" ""

  [ "$status" -eq 0 ] || { echo "block failed:"; printf '%s\n' "$output"; false; }
  [[ "$output" == *"status=SKIP"* ]] || {
    echo "a subset run recorded PASS for a coverage floor it never compared against:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"applies_to=subset"* ]] || {
    echo "the coverage was not marked as subset-scoped:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-903-02: the reason still explains WHY the verdict is SKIP" {
  # A bare downgrade would satisfy AC-903-01 while hiding the cause; the journal
  # reason is what `xp-gate audit` and the debt trackers read.
  run run_partial_block "PASS" ""

  # #907 split the two stages: the commit stage now judges TESTS only and hands
  # the coverage floor to pre-push, so the journal reason became
  # `coverage_deferred_to_push` (githooks/lib/stage-split.sh, XP_GATE_COMMIT_COVERAGE_REASON).
  # This case still asserted the pre-#907 token, so it reported "the downgrade
  # carries no reason" while the detail plainly read
  #   coverage_deferred_to_push: the commit stage judges tests only, ...
  # The assertion is about "a reason exists and it explains why", so it now names
  # the token the code actually uses.
  [[ "$output" == *"coverage_deferred_to_push"* ]] || {
    echo "the downgrade carries no reason, so the journal cannot say why:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-903-03: a stricter verdict already recorded by the branch is not lowered" {
  # `xp_gate_status_escalate` only ever raises. A branch that already said BLOCK
  # (a real coverage failure) must not be softened by the partial-run arm.
  run run_partial_block "BLOCK" "coverage 12% below 80%"

  [[ "$output" == *"status=BLOCK"* ]] || {
    echo "the partial-run arm lowered a stricter verdict:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-903-04: a run that was NOT partial keeps the project scope" {
  # Anti-vacuity: marking every run as subset-scoped would make
  # AC-903-01 pass for the wrong reason and hide real coverage failures.
  run bash -c '
    set -u
    . "$1"
    GATE_5_STATUS="PASS"; GATE_5_DETAIL=""; PARTIAL_TEST_RUN=false
    '"$(sed -n '/^if \[ "${PARTIAL_TEST_RUN:-false}" = "true" \]; then$/,/^fi$/p' "$ENTRY")"'
    printf "status=%s applies_to=%s\n" "$GATE_5_STATUS" "$GATE_5_COVERAGE_APPLIES_TO"
  ' _ "$LIB"

  [ "$status" -eq 0 ]
  [[ "$output" == *"status=PASS"* ]] || { echo "a full run was downgraded:"; printf '%s\n' "$output"; false; }
  [[ "$output" == *"applies_to=project"* ]] || { echo "a full run lost its project scope:"; printf '%s\n' "$output"; false; }
}

@test "AC-903-05: a second declining sub-check appends its reason instead of being dropped" {
  # G-TEST alignment keeps its own verdict and folds it into the detail. Its guard used to
  # be "only when the detail is empty", so once the partial-run arm wrote a
  # reason, 5c's SKIP became unobservable -- two sub-checks declining to measure
  # recorded as one. Both must survive.
  run bash -c '
    set -u
    . "$1"
    GATE_5_DETAIL="partial_test_run_coverage_not_applicable"
    GATE_5C_STATUS="SKIP"
    GATE_5C_REASON="tool_missing"
    '"$(sed -n "/^# APPEND, do not overwrite/,/^fi$/p" "$ENTRY")"'
    printf "%s\n" "$GATE_5_DETAIL"
  ' _ "$LIB"

  [ "$status" -eq 0 ] || { echo "block failed:"; printf '%s\n' "$output"; false; }
  [[ "$output" == *"partial_test_run_coverage_not_applicable"* ]] || {
    echo "the earlier reason was overwritten:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"alignment_skipped:tool_missing"* ]] || {
    echo "the second sub-check's reason was dropped, so it is unobservable:"
    printf '%s\n' "$output"
    false
  }
}
