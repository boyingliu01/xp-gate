#!/usr/bin/env bats
# @test REQ-823
# @intent On Windows with a global `core.hooksPath`, a commit stopped at G-TEST/G-COVERAGE and
#         never returned -- 1h45m with no output and no verdict:
#
#           → G-TEST/G-COVERAGE: Tests & coverage...
#           Running tests...
#
#         The process tree showed the hook calling ITSELF, three levels deep:
#
#           pid 20628  git commit -q -F -
#           └ pid  6440  bash .../hooks/pre-commit
#             └ pid 19624  bash .../hooks/pre-commit
#               └ pid 12032  bash .../hooks/pre-commit
#
#         and the audit journal had G-VERSION/1/2/3/7/8/9/10/11/12/12b/13 with NO
#         gate-5 row -- G-TEST/G-COVERAGE never finished. The reporter ruled out the obvious
#         causes (test suites without `core.hooksPath` isolation, a literal
#         self-invocation in the hook) and asked for the one thing that turns this
#         from "stuck" into observable:
#
#           "钩子增加重入保护：用环境变量记录深度，深度 > 1 时直接报错退出"
#
#         That request is the right one regardless of what starts the recurrence. A
#         hook that can re-enter itself has no bound on its runtime, and a bound is
#         what turns an afternoon of silence into a one-line diagnosis.
#
#         It is also the ONLY fix available for the observed shape: the recursive
#         trigger was never identified, and a guard does not need to be.
# @covers AC-823-11, AC-823-12, AC-823-13

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  HOOK="$REPO_ROOT/githooks/pre-commit"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q .
  git config user.email t@t.t
  git config user.name t
  git config commit.gpgsign false
  printf 'x\n' > a.txt
  git add a.txt
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Run the hook's re-entry guard in isolation: the preamble that installs it runs
# before any gate, so sourcing the file up to that point is enough -- and it avoids
# executing a full gate chain to test one branch.
_run_guard() {
  local depth="$1"
  env XP_GATE_HOOK_DEPTH="$depth" \
    bash -c "
      set -u
      cd '$WORK'
      # The guard lives in the preamble; the gates come later. Extract and run just
      # that block so this measures the guard, not the chain.
      awk '/^# ---- RE-ENTRY GUARD/{f=1} f{print} f&&/^# ---- END RE-ENTRY GUARD/{exit}' '$HOOK' > '$BATS_TEST_TMPDIR/guard.sh'
      [ -s '$BATS_TEST_TMPDIR/guard.sh' ] || { echo 'NO_GUARD'; exit 9; }
      . '$BATS_TEST_TMPDIR/guard.sh'
      echo \"DEPTH_AFTER=\${XP_GATE_HOOK_DEPTH:-unset}\"
    " 2>&1
}

@test "AC-823-11: entering the hook a second time is refused, not recursed" {
  # The refusal is asserted from its OUTPUT rather than from $?: bats runs under
  # `set -e`, so a non-zero exit from the helper aborts the test before any
  # assertion can look at it. The message is the evidence anyway -- "refused and
  # said why" is exactly what replaces an afternoon of silence.
  run _run_guard 1

  [ "$status" -ne 0 ] || {
    echo "a second entry exited 0; the chain would recurse again. Output:"
    printf '%s\n' "$output"
    return 1
  }
  # And the message must say what happened -- "stuck" is the symptom this replaces.
  printf '%s\n' "$output" | grep -qiE "re-?entr|nested|already running" || {
    echo "the refusal does not name re-entry; output:"
    printf '%s\n' "$output"
    return 1
  }
}

@test "AC-823-12 anti-vacuity: a FIRST entry proceeds normally" {
  # A guard that refuses everything would satisfy the case above by making every
  # commit impossible.
  local out
  out=$(_run_guard 0)
  [[ "$out" == *"DEPTH_AFTER=1"* ]] || {
    echo "a first entry did not proceed; output:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-823-13: the depth is EXPORTED, so a child hook sees it" {
  # The entire mechanism is the variable reaching the next process. An unexported
  # counter is reset to 0 in every child and bounds nothing.
  local out
  out=$(_run_guard 0)
  [[ "$out" == *"DEPTH_AFTER=1"* ]] || return 1

  # Prove the child sees it: the guard block must export, not merely set.
  awk '/^# ---- RE-ENTRY GUARD/{f=1} f{print} f&&/^# ---- END RE-ENTRY GUARD/{exit}' "$HOOK" \
    | grep -qE '^[[:space:]]*export XP_GATE_HOOK_DEPTH' || {
    echo "the depth is not exported; a child hook would restart from zero"
    return 1
  }
}
