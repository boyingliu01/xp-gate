#!/usr/bin/env bats
# @test REQ-CHECK-HOOK-SCENARIO
# @intent The shared hook startup (githooks/lib/hook-orchestrator.sh) is the one
#         implementation pre-commit and pre-push use for scenario routing:
#         it resolves the orchestrator CLI, fails closed when the CLI is missing
#         or the registry lacks the pinned manifest hash, and forwards the pinned
#         hash to `xp-gate check --scenario ... --manifest-hash`.
# @covers AC-CHECKHOOKSCENARIO-01, AC-CHECKHOOKSCENARIO-02
setup() {
  LIB="$BATS_TEST_DIRNAME/../lib/hook-orchestrator.sh"
}

@test "AC-CHECKHOOKSCENARIO-02: missing GATE_MANIFEST_SHA256 fails closed before CLI resolution" {
  TMP="$(mktemp -d)"
  cp "$LIB" "$TMP/hook-orchestrator.sh"
  run bash -c '
    unset GATE_MANIFEST_SHA256 XP_GATE_GITHOOKS
    . "$1/hook-orchestrator.sh"
    xp_gate_run_scenario_hook pre-commit /nonexistent
  ' _ "$TMP"
  rm -rf "$TMP"
  [ "$status" -ne 0 ]
  [[ "$output" == *"lacks GATE_MANIFEST_SHA256"* ]]
}

@test "AC-CHECKHOOKSCENARIO-01: missing orchestrator CLI fails closed with a hint" {
  run bash -c '
    export GATE_MANIFEST_SHA256="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    export XP_GATE_CLI=/nonexistent/xp-gate
    . "$1"
    xp_gate_run_scenario_hook pre-commit /nonexistent
  ' _ "$LIB"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no orchestrator CLI is available"* ]]
}

@test "AC-CHECKHOOKSCENARIO-02: scenario call receives the pinned manifest hash and propagates exit code" {
  TMP="$(mktemp -d)"
  FAKE="$TMP/fake-xp-gate"
  printf '#!/usr/bin/env node\nconsole.log("ARGS:" + process.argv.slice(2).join(" "));\nprocess.exit(7);\n' > "$FAKE"
  chmod +x "$FAKE"
  run bash -c '
    export GATE_MANIFEST_SHA256="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    export XP_GATE_CLI="$2"
    . "$1"
    xp_gate_run_scenario_hook pre-commit /work/project
  ' _ "$LIB" "$FAKE"
  rm -rf "$TMP"
  [ "$status" -eq 7 ]
  [[ "$output" == *"check --scenario pre-commit --manifest-hash bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb /work/project"* ]]
}

@test "AC-CHECKHOOKSCENARIO-03: orchestrator is the default path; XP_GATE_SCENARIO_HOOK=0 opts out" {
  run bash -c '
    . "$1"
    xp_gate_scenario_enabled && echo DEFAULT_ON
    XP_GATE_SCENARIO_HOOK=0
    if xp_gate_scenario_enabled; then echo STILL_ON; else echo OPT_OUT; fi
    XP_GATE_SCENARIO_HOOK=1
    xp_gate_scenario_enabled && echo EXPLICIT_ON
  ' _ "$LIB"
  [ "$status" -eq 0 ]
  [[ "$output" == *"DEFAULT_ON"* ]]
  [[ "$output" == *"OPT_OUT"* ]]
  [[ "$output" == *"EXPLICIT_ON"* ]]
}

@test "AC-CHECKHOOKSCENARIO-03: legacy opt-out is refused in CI/agent sessions" {
  run bash -c '
    . "$1"
    export CI=true XP_GATE_SCENARIO_HOOK=0
    xp_gate_scenario_enabled && echo CI_FORCED_ON
    export CI=1
    xp_gate_scenario_enabled && echo CI1_FORCED_ON
    export CI=_ci=1
    xp_gate_scenario_enabled && echo CI_LITERAL_FORCED_ON
    unset CI
    export XP_GATE_AGENT_SESSION=1
    xp_gate_scenario_enabled && echo AGENT_FORCED_ON
  ' _ "$LIB"
  [ "$status" -eq 0 ]
  [[ "$output" == *"CI_FORCED_ON"* ]]
  [[ "$output" == *"CI1_FORCED_ON"* ]]
  [[ "$output" == *"CI_LITERAL_FORCED_ON"* ]]
  [[ "$output" == *"AGENT_FORCED_ON"* ]]
}

@test "AC-CHECKHOOKSCENARIO-03: scoped meta-gate fixture marker allows legacy chain under CI" {
  run bash -c '
    . "$1"
    export CI=true XP_GATE_SCENARIO_HOOK=0 XP_GATE_META_GATE_FIXTURE=1
    if xp_gate_scenario_enabled; then echo UNEXPECTED_ON; else echo FIXTURE_OPT_OUT; fi
  ' _ "$LIB"
  [ "$status" -eq 0 ]
  [[ "$output" == *"FIXTURE_OPT_OUT"* ]]
}
