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
  run bash -c '
    unset GATE_MANIFEST_SHA256
    . "$1"
    xp_gate_run_scenario_hook pre-commit /nonexistent
  ' _ "$LIB"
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
