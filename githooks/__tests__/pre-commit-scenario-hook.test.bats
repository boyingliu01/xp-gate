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

@test "AC-CHECKHOOKSCENARIO-01: the hook runs the scenario path and fails closed when CLI is missing" {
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
  # S6: the legacy gate-driver chain is gone from the hook; the scenario path is
  # unconditional (no fallback call to _xp_gate_run_chain).
  run grep -n '_xp_gate_run_chain' "$HOOK"
  [ "$status" -ne 0 ]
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
  for hook in "$HOOK" "$BATS_TEST_DIRNAME/../pre-push"; do
    run bash -c '
      hook="$1"
      case "$(cat "$hook")" in
        *"if ! declare -F xp_gate_scenario_enabled"*) echo MISSING_LIB_GUARD ;;
        *) echo NO_GUARD ;;
      esac
      case "$(cat "$hook")" in
        *"hook-orchestrator.sh is missing"*) echo HAS_MESSAGE ;;
      esac
    ' _ "$hook"
    [ "$status" -eq 0 ]
    [[ "$output" == *"MISSING_LIB_GUARD"* ]]
    [[ "$output" == *"HAS_MESSAGE"* ]]
  done
}

@test "AC-CHECKHOOKSCENARIO-04: opt-out policy is one implementation in the library and a missing library refuses it" {
  # The CI/agent predicate lives in _xp_scenario_optout_allowed (hook-orchestrator.sh);
  # the hooks only carry a fail-closed fallback when the library is missing.
  run bash -c '
    . "$1"
    XP_GATE_SCENARIO_HOOK=0 CI=true _scenario_hook_optout && echo CI_OPTED_OUT
    unset CI
    XP_GATE_SCENARIO_HOOK=0 XP_GATE_AGENT_SESSION=1 _scenario_hook_optout && echo AGENT_OPTED_OUT
    unset XP_GATE_AGENT_SESSION
    XP_GATE_SCENARIO_HOOK=0 _scenario_hook_optout && echo LOCAL_OPTED_OUT
    true
  ' _ "$LIB"
  [ "$status" -eq 0 ]
  [[ "$output" != *"CI_OPTED_OUT"* ]]
  [[ "$output" != *"AGENT_OPTED_OUT"* ]]
  # S6: the legacy chain is gone; no session can opt out to it any more.
  [[ "$output" != *"LOCAL_OPTED_OUT"* ]]
  # S6: the hooks no longer consult the opt-out at all (the scenario path is the
  # only path); pre-push keeps the fail-closed fallback definition for a library
  # that could not be sourced, and it must refuse.
  for hook in "$HOOK" "$BATS_TEST_DIRNAME/../pre-push"; do
    if ! grep -q '_scenario_hook_optout' "$hook"; then
      continue
    fi
    run bash -c '
      eval "$(sed -n "/^if ! declare -F _scenario_hook_optout/,/^fi$/p" "$1")"
      declare -F _scenario_hook_optout >/dev/null || { echo NO_FALLBACK; exit 1; }
      XP_GATE_SCENARIO_HOOK=0 _scenario_hook_optout && echo FALLBACK_OPTED_OUT || echo FALLBACK_REFUSED
    ' _ "$hook"
    [ "$status" -eq 0 ]
    [[ "$output" == *"FALLBACK_REFUSED"* ]]
  done
}
