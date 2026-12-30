#!/usr/bin/env bats
# @test REQ-CHECK-GATE1-SELECT
# @intent gate-1 contains two tool-level checks (eslint + tsc). The scenario
#         table lists them separately; the orchestrator must be able to run
#         ONLY the requested sub-check so one scenario does not execute the
#         whole gate twice.
# @covers AC-CHECKGATE1SELECT-01
setup() {
  ENTRY="$BATS_TEST_DIRNAME/../gate-entries/gate-1-entry.sh"
  CHECK_JS="$BATS_TEST_DIRNAME/../../src/npm-package/lib/check.js"
}

@test "AC-CHECKGATE1SELECT-01: gate-1 honours XP_GATE_GATE1_CHECK for tsc and eslint arms" {
  run grep -c 'XP_GATE_GATE1_CHECK' "$ENTRY"
  [ "$status" -eq 0 ]
  run grep -n 'selector=tsc' "$ENTRY"
  run bash -n "$ENTRY"
  [ "$status" -eq 0 ]
}

@test "AC-CHECKGATE1SELECT-01: the tsc selector runs the TypeScript arm only" {
  run grep -n 'CURRENT_LANG" != "typescript"' "$ENTRY"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_GATE1_CHECK:-}" = "tsc"' "$ENTRY"
  [ "$status" -eq 0 ]
}

@test "AC-CHECKGATE1SELECT-01: the scenario runner sets the selector env for eslint/tsc checks" {
  run grep -n "XP_GATE_GATE1_CHECK = checkId" "$CHECK_JS"
  [ "$status" -eq 0 ]
  run grep -n "checkId === 'eslint' || checkId === 'tsc'" "$CHECK_JS"
  [ "$status" -eq 0 ]
}
