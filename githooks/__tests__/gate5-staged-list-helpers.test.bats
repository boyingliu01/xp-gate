#!/usr/bin/env bats
# @test REQ-CHECK-SCENARIO
# @intent pre-push scenario hands the pushed change set (ACM + A/D/M) to the
#         bash gate bodies; the helpers must prefer the scenario value over
#         the staged index.
# @covers AC-CHECKSCENARIO-HOOKS-01
setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO/githooks/gate-entries/gate-5-entry.sh"
  LIB="$REPO/githooks/lib/gate-context.sh"
}

@test "gate5_staged_acm prefers scenario XP_STAGED_ACM over staged index" {
  run bash -c '
    set -u
    eval "$(sed -n "/^gate5_staged_acm()/,/^}/p" "$1")"
    XP_STAGED_ACM="src/pushed.ts"
    gate5_staged_acm
  ' _ "$GATE"
  [ "$output" = "src/pushed.ts" ]
}

@test "gate_staged_filtered prefers scenario XP_GATE_STAGED_<L>, including an explicitly empty list" {
  run bash -c '
    set -u
    eval "$(sed -n "/^gate_staged_filtered()/,/^}/p" "$1")"
    export XP_GATE_STAGED_D="deleted-pushed.ts"
    gate_staged_filtered D
  ' _ "$LIB"
  [ "$output" = "deleted-pushed.ts" ]
  run bash -c '
    set -u
    eval "$(sed -n "/^gate_staged_filtered()/,/^}/p" "$1")"
    export XP_GATE_STAGED_D=""
    gate_staged_filtered D
  ' _ "$LIB"
  [ -z "$output" ]
}
