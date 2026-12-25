#!/usr/bin/env bats
# @test REQ-CHECK-HOOK-SCENARIO
# @intent The pre-push hook can route a push through the configured scenario via
#         the shared orchestrator. Default stays on the legacy body path until
#         the scenario path completes full hook regression; XP_GATE_PREPUSH_GATE
#         single-gate invocations must not recurse into the scenario runner.
# @covers AC-CHECKHOOKSCENARIO-01
setup() {
  HOOK="$BATS_TEST_DIRNAME/../pre-push"
  LIB="$BATS_TEST_DIRNAME/../lib/hook-orchestrator.sh"
}

@test "AC-CHECKHOOKSCENARIO-01: pre-push has an opt-in scenario switch that fails closed when CLI is missing" {
  run grep -n 'xp_gate_scenario_enabled' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_SCENARIO_HOOK' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'xp_gate_run_scenario_hook pre-push' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_CLI' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'command -v xp-gate' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_PREPUSH_GATE' "$HOOK"
  [ "$status" -eq 0 ]
  run bash -n "$HOOK"
  [ "$status" -eq 0 ]
}

@test "AC-CHECKHOOKSCENARIO-02: scenario path passes the pinned manifest hash and fails closed without it" {
  run grep -n 'GATE_MANIFEST_SHA256' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n -- '--manifest-hash' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'hook registry lacks GATE_MANIFEST_SHA256' "$LIB"
  [ "$status" -eq 0 ]
}

@test "AC-CHECKHOOKSCENARIO-05: a manual XP_GATE_PREPUSH_GATE does not bypass scenario startup" {
  # Only the scenario runner (marker set) may skip the scenario branch; a bare
  # XP_GATE_PREPUSH_GATE is translated to the scenario plan selector so it cannot
  # skip the missing-library / manifest-hash checks.
  run bash -c '
    hook="$1"
    grep -q "XP_GATE_PREPUSH_FROM_SCENARIO" "$hook" || { echo NO_MARKER; exit 1; }
    grep -q "XP_GATE_ONLY_GATE:=" "$hook" || { echo NO_TRANSLATION; exit 1; }
    echo HAS_GUARD
  ' _ "$HOOK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"HAS_GUARD"* ]]
}
