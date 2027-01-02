#!/usr/bin/env bats
# @test REQ-GATE-NO-MAIN-SKIP
# @intent G-WALKTHROUGH (code walkthrough) must NOT be skipped on main/master pushes.
#         The refactor design removes every main/master skip: a branch name is
#         not evidence that a gate ran. This file replaces the old
#         issue-mw-main-skip suite, which pinned the opposite behaviour.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  # S6: G-WALKTHROUGH's body (the result-file requirement) moved to
  # gate-entries/gate-MW-entry.sh; the closing banner stays in pre-push.
  MW_ENTRY="$REPO_ROOT/githooks/gate-entries/gate-MW-entry.sh"
  IMPL_TEXT="$(cat "$PRE_PUSH" "$MW_ENTRY" 2>/dev/null)"
}

@test "pre-push has no main/master skip guard for G-WALKTHROUGH" {
  run grep -n 'G-WALKTHROUGH skipped' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
  run grep -n 'main_branch_push' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
}

@test "the G-WALKTHROUGH result-file requirement is not behind a branch-name condition" {
  run grep -n 'CURRENT_BRANCH" = "main"' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
  run grep -n 'CURRENT_BRANCH" = "master"' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
  run grep -n 'GATE MW: CODE WALKTHROUGH REQUIRED' "$MW_ENTRY"
  [ "$status" -eq 0 ]
}

@test "pre-push still parses after the guard was removed" {
  run bash -n "$PRE_PUSH"
  [ "$status" -eq 0 ]
}

@test "the verified banner is driven by the recorded status, not a skip flag" {
  # S6: the closing banner is gone with the legacy body; the verdict lives in
  # the G-WALKTHROUGH entry (GATE_DELPHI_STATUS=PASS on a verified result file) and
  # the scenario verdict row.
  run grep -n 'GATE_DELPHI_STATUS="PASS"' "$MW_ENTRY"
  [ "$status" -eq 0 ]
  run grep -n 'MW_SKIPPED' "$PRE_PUSH" "$MW_ENTRY"
  [ "$status" -ne 0 ]
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  # Scenario verdict rows use the canonical G-* identity now.
  run grep -n 'gate \${canonical} = \${status}' "$writer"
  [ "$status" -eq 0 ]
}
