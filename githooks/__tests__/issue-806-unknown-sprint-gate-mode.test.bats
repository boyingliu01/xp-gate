#!/usr/bin/env bats
# @test REQ-806
# @intent A consumer repository vendored its own `githooks/sprint-gate.sh` implementing only
#         `--pre-push`. G-SPRINT calls it with `--pre-commit`, which that copy does not
#         know, so every single `git commit` in the repo was hard-blocked regardless of
#         sprint state:
#
#           → G-SPRINT: Sprint Flow Enforcement...
#           ❌ BLOCKED - G-SPRINT: Sprint Flow (sprint gate denied)
#                Usage: sprint-gate.sh --pre-push
#
#         Two things made this hard to diagnose:
#
#           1. The message says "sprint gate denied", which reads as "your sprint is not
#              compliant". The real cause is that the MODE is unknown.
#           2. The echoed usage lists only `--pre-push` while the caller passed
#              `--pre-commit` -- so the reader's first thought is that they mistyped.
#
#         And project-first resolution guarantees the stale copy wins: the repo-vendored
#         script is preferred over the global one by design, so `doctor` stays green while
#         every commit dies.
#
# @intent WHAT MUST CHANGE. "This sprint gate cannot answer a pre-commit question" is not
#         "this commit violates sprint flow". They are the same family as #686 and #792:
#         an inability to measure, reported as a verdict. The polish direction matters
#         too -- refusing to block would let a stale copy silently switch the gate off,
#         which is the opposite failure. So: keep blocking, but SAY WHAT HAPPENED and name
#         the two copies involved.
# @covers AC-806-11, AC-806-12, AC-806-13

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  ENTRY="$REPO_ROOT/githooks/gate-entries/gate-11-entry.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

@test "AC-806-11: an unknown MODE is not reported as a sprint violation" {
  # The message the user sees must distinguish "cannot answer" from "answered: no".
  grep -q "cannot answer a pre-commit question\\|unknown mode\\|does not support --pre-commit\\|unsupported mode" "$ENTRY" || {
    echo "G-SPRINT does not name the unknown-mode case; a stale sprint-gate.sh reads as a"
    echo "sprint violation and the user is told 'sprint gate denied' (#806)."
    return 1
  }
}

@test "AC-806-12: the report names BOTH copies so the stale one is findable" {
  # Project-first resolution means the vendored copy wins. The message has to say where it
  # looked, or the user cannot discover that the repo's own copy is the old one.
  grep -q "SPRINT_GATE_SCRIPT" "$ENTRY" || {
    echo "G-SPRINT does not report which sprint-gate.sh it ran"
    return 1
  }
  grep -qE "stale|vendored|outdated|does not implement" "$ENTRY" || {
    echo "the message never suggests that the resolved copy may be behind the caller (#806)"
    return 1
  }
}

@test "AC-806-13 anti-vacuity: a genuine sprint violation still BLOCKS" {
  # A fix that stopped blocking would satisfy the two cases above and switch G-SPRINT off
  # for every consumer -- the opposite failure.
  grep -q 'GATE_11_STATUS="BLOCK"' "$ENTRY" || {
    echo "G-SPRINT no longer has a BLOCK path at all"
    return 1
  }
  grep -q 'return 1' "$ENTRY" || {
    echo "G-SPRINT never returns non-zero, so nothing it decides can block a commit"
    return 1
  }
}
