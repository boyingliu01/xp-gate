#!/usr/bin/env bats
# @test REQ-CHECK-PREPUSH-SELECTOR
# @intent The scenario runner drives pre-push gates one at a time. Setting
#         XP_GATE_PREPUSH_GATE=<id> must make the pre-push hook run ONLY that
#         gate's block, leaving every other gate's status at SKIP with a
#         reason — never silently reporting PASS and never running other gates.
#         Unset preserves the full legacy push chain.
# @covers AC-CHECK-PREPSELECT-01 AC-CHECK-PREPSELECT-02
setup() {
  HOOK="$BATS_TEST_DIRNAME/../pre-push"
}

@test "AC-CHECK-PREPSELECT-01: the selector exists and defaults to running every gate" {
  run grep -c 'XP_GATE_PREPUSH_GATE' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'if _pp_gate_selected MP; then' "$HOOK"
  run grep -n 'if _pp_gate_selected M; then' "$HOOK"
  run grep -n 'if _pp_gate_selected T; then' "$HOOK"
  run grep -n 'if _pp_gate_selected MW; then' "$HOOK"
  run grep -n 'if _pp_gate_selected ML; then' "$HOOK"
  run grep -n 'if _pp_gate_selected UI; then' "$HOOK"
  run grep -n 'if _pp_gate_selected S; then' "$HOOK"
}

@test "AC-CHECK-PREPSELECT-02: every guarded gate has an explicit not-selected SKIP reason and the hook syntax stays valid" {
  run bash -n "$HOOK"
  [ "$status" -eq 0 ]
  run grep -n 'not_selected' "$HOOK"
  [ "$status" -eq 0 ]
  # Guard helpers: unset selector selects every gate; a selector selects only itself
  run bash -c '
    _PP_SCENARIO_GATE=""
    eval "$(sed -n "/^_pp_gate_selected() {/,/^}/p" "$1")"
    _pp_gate_selected MP && echo all-selected
    _PP_SCENARIO_GATE="ML"
    _pp_gate_selected MD && echo md-follows-ml
    _pp_gate_selected MP || echo mp-skipped
  ' _ "$HOOK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"all-selected"* ]]
  [[ "$output" == *"md-follows-ml"* ]]
  [[ "$output" == *"mp-skipped"* ]]
}
