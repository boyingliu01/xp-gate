#!/usr/bin/env bats
# @test REQ-GATE-NO-MAIN-SKIP
# @intent Gate MW (code walkthrough) must NOT be skipped on main/master pushes.
#         The refactor design removes every main/master skip: a branch name is
#         not evidence that a gate ran. This file replaces the old
#         issue-mw-main-skip suite, which pinned the opposite behaviour.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  # S6: Gate MW's body (the result-file requirement) moved to
  # gate-entries/gate-MW-entry.sh; the closing banner stays in pre-push.
  MW_ENTRY="$REPO_ROOT/githooks/gate-entries/gate-MW-entry.sh"
  IMPL_TEXT="$(cat "$PRE_PUSH" "$MW_ENTRY" 2>/dev/null)"
}

@test "pre-push has no main/master skip guard for Gate MW" {
  run grep -n 'Gate MW skipped' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
  run grep -n 'main_branch_push' <<< "$IMPL_TEXT"
  [ "$status" -ne 0 ]
}

@test "the Gate MW result-file requirement is not behind a branch-name condition" {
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
  run grep -n 'GATE MW: CODE WALKTHROUGH VERIFIED' "$PRE_PUSH"
  [ "$status" -eq 0 ]
  run grep -n 'MW_SKIPPED' "$PRE_PUSH"
  [ "$status" -ne 0 ]
  run grep -n 'GATE_DELPHI_STATUS" = "PASS"' "$PRE_PUSH"
  [ "$status" -eq 0 ]
}
