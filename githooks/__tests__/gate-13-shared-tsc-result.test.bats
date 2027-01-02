#!/usr/bin/env bats
# @test REQ-CHECK-TSC-SHARED
# @intent G-COMPILER's declared-check arm must not spawn tsc a second time when the
#         orchestrator already ran the shared `tsc` check this run.
# @covers AC-CHECK-SHARED-03
teardown() {
  unset XP_GATE_TSC_RESULT
}
setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO/githooks/gate-13-compiler-strictness.sh"
  WORK="$BATS_TEST_TMPDIR/w"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
}

run_declared() {
  run bash -c '
    cd "$1" || exit 1
    set -u
    gate13_is_disabled() { return 1; }
    gate13_reason() { :; }
    gate13_classify_changed() { printf ""; }
    CHANGED_FILES="src/a.ts"
    compiler_check_command() { printf "tsc --noEmit"; }
    source "$2" >/dev/null 2>&1 || exit 1
    gate13_run_declared_checks
  ' _ "$WORK" "$GATE"
}

@test "AC-CHECK-SHARED-03: a shared clean result passes without running the checker" {
  printf '{"status":"clean","detail":"ok"}' > "$WORK/clean.json"
  export XP_GATE_TSC_RESULT="$WORK/clean.json"
  run_declared
  [ "$status" -eq 0 ]
  [[ "$output" == *"[shared run result]"* ]]
  unset XP_GATE_TSC_RESULT
}

@test "AC-CHECK-SHARED-03: a shared findings result blocks without running the checker" {
  printf '{"status":"findings","detail":"bad"}' > "$WORK/find.json"
  export XP_GATE_TSC_RESULT="$WORK/find.json"
  run_declared
  [ "$status" -ne 0 ]
  [[ "$output" == *"[shared run result]"* ]]
  unset XP_GATE_TSC_RESULT
}

@test "AC-CHECK-SHARED-03: no shared result keeps the real checker path (must not be short-circuited)" {
  unset XP_GATE_TSC_RESULT
  run_declared
  [ "$status" -ne 0 ]
  [[ "$output" != *"[shared run result]"* ]]
}

@test "AC-CHECK-SHARED-03: a non-tsc declared checker never consumes the shared tsc result" {
  printf '{"status":"clean","detail":"ok"}' > "$WORK/clean.json"
  export XP_GATE_TSC_RESULT="$WORK/clean.json"
  run bash -c '
    cd "$1" || exit 1
    set -u
    gate13_is_disabled() { return 1; }
    gate13_reason() { :; }
    gate13_classify_changed() { printf ""; }
    CHANGED_FILES="src/a.ts"
    compiler_check_command() { printf "mytsc-wrapper-$$ --noEmit"; }
    source "$2" >/dev/null 2>&1 || exit 1
    gate13_run_declared_checks
  ' _ "$WORK" "$REPO/githooks/gate-13-compiler-strictness.sh"
  # The wrapper is not the tsc check: it must run the declared checker for real
  # (no such wrapper exists here → non-zero) and never report the shared result.
  [[ "$output" != *"[shared run result]"* ]]
  [ "$status" -ne 0 ]
  [[ "$output" == *"mytsc-wrapper"* ]]
  unset XP_GATE_TSC_RESULT
}
