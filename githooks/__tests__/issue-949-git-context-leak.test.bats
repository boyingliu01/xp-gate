#!/usr/bin/env bats

# @test REQ-949 The nested test suite must not inherit the caller's git context.
# @intent `git` exports `GIT_DIR` (and friends) into every hook. Gate T then runs
#         the project's `test:coverage`, so any `git` call inside a test operates on
#         the CALLER's repository rather than its own fixture.
#
#         Measured here: with `GIT_DIR` set, a child running `git branch -D keepme`
#         deleted a branch of the parent repository. #949 reports the same class
#         doing worse inside a linked worktree — `git init` re-initialising the
#         shared `.git` as bare and overwriting HEAD with a fixture commit, which
#         destroys the repository that asked for the review.
#
#         The fix wraps the child in `xp_gate_without_git_context`, which strips
#         those variables for the child only. This file proves the removal happens
#         and that it does not leak back to the caller.
# @covers AC-949-01, AC-949-02, AC-949-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/stage-split.sh"
  FIXTURE="$(mktemp -d)"
}

teardown() {
  rm -rf "$FIXTURE"
}

@test "AC-949-01: the helper removes GIT_DIR from the child's environment" {
  run bash -c "source '$LIB'; GIT_DIR=/somewhere xp_gate_without_git_context sh -c 'echo \${GIT_DIR:-unset}'"
  [ "$status" -eq 0 ]
  [ "$output" = "unset" ]
}

@test "AC-949-02: it removes the whole family, not just GIT_DIR" {
  # GIT_WORK_TREE and GIT_INDEX_FILE redirect the working tree and the index; a
  # leak of either makes a fixture commit land in the caller's index.
  run bash -c "source '$LIB'; GIT_DIR=/a GIT_WORK_TREE=/b GIT_INDEX_FILE=/c GIT_OBJECT_DIRECTORY=/d GIT_COMMON_DIR=/e xp_gate_without_git_context sh -c 'echo \${GIT_DIR:-u}\${GIT_WORK_TREE:-u}\${GIT_INDEX_FILE:-u}\${GIT_OBJECT_DIRECTORY:-u}\${GIT_COMMON_DIR:-u}'"
  [ "$status" -eq 0 ]
  [ "$output" = "uuuuu" ]
}

@test "AC-949-03: the caller's own context survives (reverse judgement)" {
  # The hook still needs its own GIT_DIR; only the child loses it.
  run bash -c "source '$LIB'; export GIT_DIR=/caller/context; xp_gate_without_git_context true; echo \"\$GIT_DIR\""
  [ "$output" = "/caller/context" ]
}

@test "AC-949-04: a child git command cannot reach the parent repository" {
  # The defect end to end. The child runs in ITS OWN directory -- which is what a
  # test fixture does -- while GIT_DIR still points at the parent. Without the
  # wrapper the deletion lands on the parent; with it, the child resolves its own
  # (absent) repository and fails, leaving the parent intact.
  local parent="$FIXTURE/parent" child="$FIXTURE/child"
  mkdir -p "$parent" "$child"

  cd "$parent" || return 1
  git init -q . 2>/dev/null
  git config core.hooksPath /dev/null 2>/dev/null || true
  git config user.email t@t 2>/dev/null
  git config user.name t 2>/dev/null
  git commit -q --no-verify --allow-empty -m one 2>/dev/null
  git branch victim 2>/dev/null

  # Control: WITHOUT the wrapper, the parent's branch is reachable from the child.
  cd "$child" || return 1
  run bash -c "GIT_DIR='$parent/.git' git branch -D victim"
  [ "$status" -eq 0 ]

  cd "$parent" || return 1
  run git branch --list victim
  [ -z "$output" ]

  # With the wrapper the same child command cannot reach it.
  cd "$parent" || return 1
  git branch victim 2>/dev/null
  cd "$child" || return 1
  run bash -c "source '$LIB'; GIT_DIR='$parent/.git' xp_gate_without_git_context git branch -D victim"
  [ "$status" -ne 0 ]

  cd "$parent" || return 1
  run git branch --list victim
  [ -n "$output" ]
}
