#!/usr/bin/env bats
# @test REQ-GATE-NO-MAIN-SKIP
# @intent Gate MW (code walkthrough) must NOT be skipped on main/master pushes.
#         The refactor design removes every main/master skip: a branch name is
#         not evidence that a gate ran. This file replaces the old
#         issue-mw-main-skip suite, which pinned the opposite behaviour.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
}

@test "pre-push has no main/master skip guard for Gate MW" {
  run grep -n 'Gate MW skipped' "$PRE_PUSH"
  [ "$status" -ne 0 ]
  run grep -n 'main_branch_push' "$PRE_PUSH"
  [ "$status" -ne 0 ]
}

@test "the Gate MW result-file requirement is not behind a branch-name condition" {
  run grep -n 'CURRENT_BRANCH" = "main"' "$PRE_PUSH"
  [ "$status" -ne 0 ]
  run grep -n 'CURRENT_BRANCH" = "master"' "$PRE_PUSH"
  [ "$status" -ne 0 ]
  run grep -n 'GATE MW: CODE WALKTHROUGH REQUIRED' "$PRE_PUSH"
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
