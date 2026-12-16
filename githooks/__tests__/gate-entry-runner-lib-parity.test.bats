#!/usr/bin/env bats
# @test REQ-CHECK-ENTRY-PRELOAD
# @intent A gate body invoked through gate-entry-runner.sh must see the same
#         helper libraries as inside pre-commit. A library pre-commit sources
#         but the runner does not preload fails with "command not found" and the
#         gate is recorded as a skip with a misleading reason (gate-11
#         resolve_sprint_gate_script, gate-5 gate_5c_alignment).
# @covers AC-CHECKENTRYPRELOAD-01
setup() {
  RUNNER="$BATS_TEST_DIRNAME/../lib/gate-entry-runner.sh"
  PRE_COMMIT="$BATS_TEST_DIRNAME/../pre-commit"
}

@test "AC-CHECKENTRYPRELOAD-01: every lib pre-commit sources is preloaded by the entry runner" {
  # Extract `lib/<name>.sh` from pre-commit source_gate_lib lines.
  pre_libs=$(grep -oE 'lib/[a-z0-9-]+\.sh' "$PRE_COMMIT" | sed 's#lib/##; s#\.sh$##' | sort -u)
  runner_block=$(sed -n '/for _lib in/,/; do/p' "$RUNNER")
  missing=""
  for lib in $pre_libs; do
    case "$runner_block" in
      *"$lib"*) ;;
      *) missing="$missing $lib" ;;
    esac
  done
  [ -z "$missing" ] || {
    echo "runner preload missing: $missing" >&2
    false
  }
}

@test "AC-CHECKENTRYPRELOAD-01 anti-vacuity: the preload list is non-empty" {
  run sed -n '/for _lib in/,/; do/p' "$RUNNER"
  [ "$status" -eq 0 ]
  [[ "$output" == *"now-ms"* ]]
  [[ "$output" == *"sprint-gate-report"* ]]
  [[ "$output" == *"gate-5c-alignment"* ]]
}
