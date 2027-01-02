#!/usr/bin/env bats
# @test REQ-557 pre-push closing banner honesty
# @intent Verify the closing banner does not claim "ALL CHECKS PASSED" while
#         gates recorded no verdict. #557: G-MIRROR-HOOK and G-MUTATION (Python) skip on a
#         typical push, record no reason, and the banner still says everything
#         passed. A reviewer skimming the log has no signal that mutation
#         testing did not execute, and a retro asking "how often does G-MUTATION
#         actually run" cannot answer, because a missing tool, a timeout and
#         "no mutable files" all produced identical output.
# @covers AC-557-01

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
PREPUSH="$REPO_ROOT/githooks/pre-push"
# S6: the gate bodies moved to gate-entries/gate-*-entry.sh; the pre-push hook
# keeps the idempotent report/banner. Search the whole implementation chain.
GATE_ENTRIES="$REPO_ROOT/githooks/gate-entries"
IMPL_TEXT="$(cat "$PREPUSH" "$GATE_ENTRIES"/gate-*-entry.sh 2>/dev/null)"

@test "anti-vacuity: the hook still runs G-MIRROR-HOOK and G-MUTATION (Python)" {
  printf '%s' "$IMPL_TEXT" | grep -q 'GATE MP'
  printf '%s' "$IMPL_TEXT" | grep -q 'G-MUTATION (Python)'
}

@test "the banner does not unconditionally claim ALL CHECKS PASSED" {
  # The fingerprint: the literal heading in the closing banner. It may exist as
  # a *conditional* string, but not as an unconditional comment heading.
  run bash -c "grep -nE '^# ALL CHECKS PASSED' '$PREPUSH'"
  [ "$status" -ne 0 ]
}

@test "G-MIRROR-HOOK records its skip reason" {
  grep -q 'GATE_MP_SKIP_REASON\|GATE_MP_STATUS' "$GATE_ENTRIES/gate-MP-entry.sh"
}

@test "G-MUTATION (Python) records a skip reason on the no-source path" {
  # The outermost Python branch was the only path that assigned no status,
  # while G-MUTATION (TypeScript) records a reason on every path.
  run bash -c "grep -n -A3 'No changed Python source files' '$GATE_ENTRIES/gate-M-entry.sh'"
  [ "$status" -eq 0 ]
  [[ "$output" == *"REASON"* || "$output" == *"reason"* || "$output" == *"STATUS"* ]]
}

@test "G-MUTATION (Python) TIMEOUT records that the score was never measured" {
  run bash -c "grep -n -A4 'TIMEOUT (120s)' '$GATE_ENTRIES/gate-M-entry.sh'"
  [ "$status" -eq 0 ]
  [[ "$output" == *"REASON"* || "$output" == *"reason"* || "$output" == *"STATUS"* || "$output" == *"unmeasured"* ]]
}

@test "the scenario verdict lines distinguish skipped gates from passed ones" {
  # S6: drive the real renderer; a SKIP row carries its reason in parentheses,
  # a PASS row does not, and the output never looks like a bare all-passed claim.
  run node -e '
    const check = require(process.argv[1]);
    check.reportScenarioGateVerdicts("pre-push", {
      gates: {
        "G-UI": { status: "SKIP", failures: [{ detail: "no_ui_changes" }] },
        "G-WALKTHROUGH": { status: "PASS", failures: [] },
      },
    }, { getGateSkipDetail: () => "" });
  ' "$REPO_ROOT/src/npm-package/lib/check.js"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'gate G-UI = SKIP (no_ui_changes)'
  echo "$output" | grep -q 'gate G-WALKTHROUGH = PASS'
  if echo "$output" | grep -q 'ALL CHECKS PASSED'; then
    echo "a bare all-passed claim was emitted"; return 1
  fi
}
