#!/usr/bin/env bats
# @test REQ-665
# @intent G-TEST/G-COVERAGE's persisted quality report contradicted itself under a subset test
#         run: `"actual": {"coverage": "29"}` sat next to
#         `"thresholds": {"lines": 82}` with `"status": "PASS"` and
#         `"reason": ""`. The VERDICT was right -- #473/#399 deliberately exempt a
#         subset run from the global floor -- but the RECORD does not say so, and a
#         record is all `xp-gate audit` / the tech-debt trackers (#636, #638) ever
#         see.
#
#         A reader cannot tell two opposite situations apart:
#           (a) coverage really was 29% and the gate let it through  -- severe
#           (b) a subset run, whose global floor is exempted by design -- normal
#         Both render identically. The exemption has to travel to the report layer;
#         the fix is to publish it as a reason and to say which population the
#         number describes.
# @covers AC-670-06, AC-670-06, AC-670-07

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO_ROOT/githooks/gate-entries/gate-5-entry.sh"
  # The exemption reason itself lives beside the helper that appends it, not in
  # the entry point: #907 moved the text into
  # stage-split.sh's XP_GATE_COMMIT_COVERAGE_REASON.
  STAGE_LIB="$REPO_ROOT/githooks/lib/stage-split.sh"
}

# AC-670-06: the subset-run exemption is recorded as a reason, not left empty.
@test "AC-670-06: G-TEST/G-COVERAGE's report carries a reason when coverage was exempted by a subset run" {
  # #907 renamed the journal token to `coverage_deferred_to_push` (the commit
  # stage now judges tests and pre-push enforces the floor) and removed the old
  # `partial_test_run_coverage_not_applicable` string. The FLAG that carries the
  # fact is still PARTIAL_TEST_RUN; this asserts on the flag AND on the reason
  # reaching the detail, so renaming the token again fails here rather than
  # silently losing the exemption notice.
  run grep -q 'PARTIAL_TEST_RUN' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -q 'XP_GATE_COMMIT_COVERAGE_REASON' "$STAGE_LIB"
  [ "$status" -eq 0 ]
  run grep -q 'coverage_deferred_to_push' "$STAGE_LIB"
  [ "$status" -eq 0 ]
}

# AC-670-06: the recorded population says which one the number describes, so
# 29%-against-an-82%-floor cannot read as a violation that was allowed.
@test "AC-670-06: the report distinguishes the subset population from the full one" {
  run grep -qE 'coverage_applies_to|"applies_to"|subset' "$HOOK"
  [ "$status" -eq 0 ]
}

# AC-670-07: the exemption is set at the SAME place that exempts the threshold, so
# the record cannot drift from the verdict. A reason set at one call site and not
# another is exactly the drift that produced an empty reason next to a PASS.
@test "AC-670-07: the exemption reason is derived from the same flag that excuses the threshold" {
  # Every site that marks a partial run must also be able to explain it: the flag
  # is PARTIAL_TEST_RUN, so the report reason is derived from it rather than set
  # by hand at each branch (six branches set the flag).
  local block
  block=$(sed -n '/^if \[ "${PARTIAL_TEST_RUN:-false}" = "true" \]; then$/,/^fi$/p' "$HOOK")
  [ -n "$block" ] || {
    echo "the partial-run exemption block is missing"
    return 1
  }
  grep -q 'GATE_5_COVERAGE_APPLIES_TO="subset"' <<< "$block" || {
    echo "the subset population is not derived from PARTIAL_TEST_RUN"
    return 1
  }
  # #907/#903 moved the reason behind ONE helper call rather than repeating the
  # literal at each site: the block passes the STATUS and DETAIL variable NAMES
  # and `xp_gate_stage_mark_commit_coverage_gap` appends
  # XP_GATE_COMMIT_COVERAGE_REASON. So the chain to assert is
  #   block -> names the helper -> helper defines the constant
  # which is strictly stronger than "the literal appears in this block", because
  # it also fails if the call site stops passing the detail variable.
  grep -q 'xp_gate_stage_mark_commit_coverage_gap[[:space:]]\+GATE_5_STATUS[[:space:]]\+GATE_5_DETAIL' <<< "$block" || {
    echo "the partial-run block does not route its reason through the shared helper"
    return 1
  }
  grep -q 'XP_GATE_COMMIT_COVERAGE_REASON=' "$STAGE_LIB" || {
    echo "the exemption reason constant is not defined in stage-split.sh"
    return 1
  }
}
