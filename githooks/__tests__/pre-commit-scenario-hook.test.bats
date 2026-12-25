#!/usr/bin/env bats
# @test REQ-CHECK-HOOK-SCENARIO
# @intent The pre-commit hook can route a commit through the configured scenario
#         (`.xp-gate/checks.json`) via the shared orchestrator instead of the
#         legacy XP_GATE_ORDER chain. Default is OFF until the scenario path has
#         full hook regression; setting XP_GATE_SCENARIO_HOOK=1 must either run
#         the orchestrator CLI or fail closed (never silently fall back).
# @covers AC-CHECKHOOKSCENARIO-01
setup() {
  HOOK="$BATS_TEST_DIRNAME/../pre-commit"
  LIB="$BATS_TEST_DIRNAME/../lib/hook-orchestrator.sh"
}

@test "AC-CHECKHOOKSCENARIO-01: the hook has an opt-in scenario switch that fails closed when CLI is missing" {
  run grep -n 'xp_gate_scenario_enabled' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_SCENARIO_HOOK' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'xp_gate_run_scenario_hook pre-commit' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'XP_GATE_CLI' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'command -v xp-gate' "$LIB"
  [ "$status" -eq 0 ]
  run grep -n 'check --scenario' "$LIB"
  [ "$status" -eq 0 ]
  run bash -n "$HOOK"
  [ "$status" -eq 0 ]
  # Default path still calls the legacy chain (no silent switch).
  run grep -n '_xp_gate_run_chain' "$HOOK"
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

@test "AC-CHECKHOOKSCENARIO-04: a missing orchestrator library fails closed instead of running the legacy chain" {
  # Without the library both hooks could not evaluate xp_gate_scenario_enabled and
  # silently ran the legacy chain -- skipping the manifest-hash check on a
  # partial/stale install. The guard is now outside the branch.
  run bash -c '
    hook="$1"
    body=$(sed -n "/_scenario_hook_optout()/,/^fi$/p" "$hook")
    case "$body" in
      *"if ! declare -F xp_gate_scenario_enabled"*) echo MISSING_LIB_GUARD ;;
      *) echo NO_GUARD ;;
    esac
    case "$body" in
      *"hook-orchestrator.sh is missing"*) echo HAS_MESSAGE ;;
    esac
  ' _ "$HOOK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"MISSING_LIB_GUARD"* ]]
  [[ "$output" == *"HAS_MESSAGE"* ]]
  run bash -c '
    hook="$1"
    body=$(sed -n "/_scenario_hook_optout()/,/^fi$/p" "$hook")
    case "$body" in
      *"if ! declare -F xp_gate_scenario_enabled"*) echo MISSING_LIB_GUARD ;;
      *) echo NO_GUARD ;;
    esac
  ' _ "$BATS_TEST_DIRNAME/../pre-push"
  [ "$status" -eq 0 ]
  [[ "$output" == *"MISSING_LIB_GUARD"* ]]
}

@test "AC-CHECKHOOKSCENARIO-04: opt-out is refused in CI/agent even when the library is missing" {
  for hook in "$HOOK" "$BATS_TEST_DIRNAME/../pre-push"; do
    run bash -c '
      eval "$(sed -n "/^_scenario_hook_optout() {/,/^}/p" "$1")"
      XP_GATE_SCENARIO_HOOK=0 CI=true _scenario_hook_optout && echo CI_OPTED_OUT
      unset CI
      XP_GATE_SCENARIO_HOOK=0 XP_GATE_AGENT_SESSION=1 _scenario_hook_optout && echo AGENT_OPTED_OUT
      unset XP_GATE_AGENT_SESSION
      XP_GATE_SCENARIO_HOOK=0 _scenario_hook_optout && echo LOCAL_OPTED_OUT
    ' _ "$hook"
    [ "$status" -eq 0 ]
    [[ "$output" != *"CI_OPTED_OUT"* ]]
    [[ "$output" != *"AGENT_OPTED_OUT"* ]]
    [[ "$output" == *"LOCAL_OPTED_OUT"* ]]
  done
}
