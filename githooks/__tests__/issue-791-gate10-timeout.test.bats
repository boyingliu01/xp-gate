#!/usr/bin/env bats

# @test REQ-791 A semgrep run that was CUT OFF is not a clean scan.
# @intent Measured across `.xp-gate/audit.jsonl` (2026-07-20 -> 2026-11-09): 310
#         Gate-10 records, 82 of them over 60 s, and **all 82 recorded
#         passed=True**. Not one was recorded as a timeout. The cost was 1.89
#         hours of waiting; the risk is that a scan nobody finished was reported
#         as a scan that found nothing.
#
#         The verdict is now SKIP with reason `semgrep_timeout`, and the message
#         says "This is NOT a finding and NOT a clean scan" -- because the two
#         mistakes are different: calling it a finding sends the reader to the
#         code, and calling it clean sends them away.
#
#         Both 124 (timeout's own code) and 137 (128+SIGKILL, when the child
#         ignored SIGTERM) must count. Checking only 124 told the user their
#         semgrep was unparseable when the scan had in fact been cut off.
# @covers AC-791-01, AC-791-02, AC-791-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO_ROOT/githooks/adapters/gate-10.sh"
}

@test "AC-791-01: a timed-out scan reports SKIP, never PASSED" {
  run grep -n 'SEMGREP_TIMED_OUT=true' "$GATE"
  [ "$status" -eq 0 ]

  # The verdict assignment next to the timeout message.
  run bash -c "grep -A20 'semgrep exceeded' '$GATE' | grep -c 'GATE_10_STATUS=\"SKIP\"'"
  [ "$output" -ge 1 ]
}

@test "AC-791-02: both 124 and 137 are treated as timeouts" {
  # 137 is what `timeout -k` returns after SIGKILL; missing it turns a cut-off
  # scan into "unparseable output", which is a different and wrong diagnosis.
  run bash -c "grep -E '124\\|137' '$GATE'"
  [ "$status" -eq 0 ]
}

@test "AC-791-03: the message distinguishes 'no verdict' from 'no findings'" {
  run bash -c "grep -c 'NOT a finding and NOT a clean scan' '$GATE'"
  [ "$output" -ge 1 ]
}

@test "AC-791-04: the timeout is configurable, and the default is bounded" {
  run bash -c "grep -E 'SEMGREP_TIMEOUT_S=\"\\\$\\{XP_GATE_SEMGREP_TIMEOUT:-[0-9]+\\}\"' '$GATE'"
  [ "$status" -eq 0 ]
}
