#!/usr/bin/env bats

# @test REQ-928 The shell verdict protocol matches the shared contract.
# @intent `verdict-contract.json` is the single description of the gate verdict
#         protocol. This file asserts the SHELL half; `verdict.test.ts` asserts
#         the TypeScript half against the same file. A drift in either makes one
#         side red -- which is the mechanism that prevents the knowledge from
#         being stated twice with nothing keeping the two statements equal.
#
#         The protocol used to live only in this file's `case` statement, with
#         29 literal constructions in TypeScript doing their own thing and a
#         third set of arms in check.js. #908 (149 warnings reported as zero)
#         and #830 (zero tests run reported as PASSED) are both that gap.
# @covers AC-928-01, AC-928-02, AC-928-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  STATUS_LIB="$REPO_ROOT/githooks/lib/gate-status.sh"
  CONTRACT="$REPO_ROOT/verdict-contract.json"
}

# Read a field from the contract with node (no jq dependency).
contract_field() {
  node -e "
    const d = require('$CONTRACT');
    const c = d.cases[$2];
    process.stdout.write(String(c['$1']));
  "
}

@test "REQ-928 the contract names exactly the five statuses" {
  local n
  n=$(node -e "process.stdout.write(String(require('$CONTRACT').cases.length))")
  [ "$n" -eq 5 ]
}

@test "REQ-928 every contract status ranks as declared" {
  local i
  for i in 0 1 2 3 4; do
    local status expected
    status=$(contract_field status "$i")
    expected=$(contract_field rank "$i")
    run bash -c "source '$STATUS_LIB'; xp_gate_status_rank '$status'"
    [ "$output" = "$expected" ] || {
      echo "status=$status expected rank $expected, got $output"
      return 1
    }
  done
}

@test "REQ-928 NOT_CHECKED outranks SKIP but not WARN" {
  # The two lower states make different claims; this is the ordering that keeps
  # "should have been checked" distinct from "does not apply".
  run bash -c "source '$STATUS_LIB'; xp_gate_status_rank NOT_CHECKED"
  local nc="$output"
  run bash -c "source '$STATUS_LIB'; xp_gate_status_rank SKIP"
  [ "$nc" -gt "$output" ]

  run bash -c "source '$STATUS_LIB'; xp_gate_status_rank WARN"
  [ "$nc" -lt "$output" ]
}

@test "REQ-928 unknown and empty statuses rank 0 so they can never win" {
  local i
  for i in 0 1; do
    local status expected
    status=$(node -e "process.stdout.write(String(require('$CONTRACT').negative[$i].status))")
    expected=$(node -e "process.stdout.write(String(require('$CONTRACT').negative[$i].rank))")
    run bash -c "source '$STATUS_LIB'; xp_gate_status_rank '$status'"
    [ "$output" = "$expected" ]
  done
}

@test "REQ-928 escalate moves the status upward and refuses an unknown one" {
  run bash -c "source '$STATUS_LIB'; s=''; xp_gate_status_escalate s 'SKIP'; xp_gate_status_escalate s 'NOT_CHECKED'; echo \"\$s\""
  [ "$output" = "NOT_CHECKED" ]

  # A weaker candidate must not replace a stronger current value.
  run bash -c "source '$STATUS_LIB'; s='BLOCK'; xp_gate_status_escalate s 'PASS'; echo \"\$s\""
  [ "$output" = "BLOCK" ]

  # An unrecognised candidate is refused loudly rather than ranking 0 silently.
  # The status must survive unchanged and the call must report failure.
  local rc
  rc=$(bash -c "source '$STATUS_LIB'; s='PASS'; xp_gate_status_escalate s 'FOO' 2>/dev/null; echo \$?")
  [ "$rc" = "2" ]

  run bash -c "source '$STATUS_LIB'; s='PASS'; xp_gate_status_escalate s 'FOO' 2>/dev/null; echo \"\$s\""
  [ "$output" = "PASS" ]
}
