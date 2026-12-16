#!/usr/bin/env bats
# @test REQ-CHECK-GATE5-SELECT
# @intent gate-5 contains two tool-level checks (tests + coverage). The scenario
#         table lists them separately; the coverage entry must not re-run the
#         suite the tests entry already ran (one run = one test execution, then
#         coverage measurement only).
# @covers AC-CHECKGATE5SELECT-01
setup() {
  ENTRY="$BATS_TEST_DIRNAME/../gate-entries/gate-5-entry.sh"
  CHECK_JS="$BATS_TEST_DIRNAME/../../src/npm-package/lib/check.js"
}

@test "AC-CHECKGATE5SELECT-01: gate-5 honours XP_GATE_GATE5_CHECK=coverage as coverage-only arm" {
  run grep -c 'XP_GATE_GATE5_CHECK' "$ENTRY"
  [ "$status" -eq 0 ]
  run grep -n 'COVERAGE_ONLY_ARM' "$ENTRY"
  [ "$status" -eq 0 ]
  run bash -n "$ENTRY"
  [ "$status" -eq 0 ]
}

@test "AC-CHECKGATE5SELECT-01: the scenario runner sets both gate selectors for tests and coverage" {
  run grep -n "XP_GATE_GATE5_CHECK = checkId" "$CHECK_JS"
  [ "$status" -eq 0 ]
  run grep -n "checkId === 'tests' || checkId === 'coverage'" "$CHECK_JS"
  [ "$status" -eq 0 ]
}
