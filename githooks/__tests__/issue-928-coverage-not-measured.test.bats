#!/usr/bin/env bats

# @test REQ-928 G-COVERAGE must say WHICH failure it hit: a suite that reported no
#       coverage is not a suite measured below the floor.
# @intent Measured in the issue report: a project whose `test` script does not
#         collect coverage got
#
#             ❌ BLOCKED - G-COVERAGE: coverage % is below the 80% floor.
#
#         with the percentage BLANK, while its real coverage was 97.92%. The
#         operator is sent to add tests for a project already above the floor;
#         the actual fix was to make the test script emit a number.
#
#         Both cases still BLOCK -- a suite that reported nothing is not evidence
#         of coverage, and failing open here is exactly what #570 removed -- but
#         the exit code now distinguishes them so the message can too.
# @covers AC-928-30, AC-928-31, AC-928-32

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  STAGE_LIB="$REPO_ROOT/githooks/lib/stage-split.sh"
  # stage-split.sh calls xp_gate_status_escalate, which lives in gate-status.sh;
  # sourcing only the former leaves `command not found` and silently loses status.
  STATUS_LIB="$REPO_ROOT/githooks/lib/gate-status.sh"
}

@test "AC-928-30: an unmeasured figure returns rc 2 and BLOCK" {
  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; rc=0; st=''; xp_gate_coverage_gate_verdict rc st '' 80; printf '%s|%s' \"\$rc\" \"\$st\""
  [ "$output" = "2|BLOCK" ]
}

@test "AC-928-31: a genuinely low figure returns rc 1 and BLOCK" {
  # Reverse judgement: the two must NOT collapse into one code, or the caller is
  # back to guessing which message to print.
  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; rc=0; st=''; xp_gate_coverage_gate_verdict rc st '42.5' 80; printf '%s|%s' \"\$rc\" \"\$st\""
  [ "$output" = "1|BLOCK" ]
}

@test "AC-928-32: a figure at or above the floor still passes" {
  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; rc=0; st=''; xp_gate_coverage_gate_verdict rc st '97.92' 80; printf '%s|%s' \"\$rc\" \"\$st\""
  [ "$output" = "0|PASS" ]
}

@test "AC-928-33: a non-numeric figure is also treated as not measured" {
  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; rc=0; st=''; xp_gate_coverage_gate_verdict rc st 'N/A' 80; printf '%s|%s' \"\$rc\" \"\$st\""
  [ "$output" = "2|BLOCK" ]
}
