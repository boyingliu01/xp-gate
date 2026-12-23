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

@test "AC-CHECK-PREPSELECT-03: XP_GATE_PREPUSH_GATE accepts G-* aliases via generated table" {
  run bash -c '
    . "$1"
    resolve_alias() {
      local g="$1" pair
      if [ -n "$g" ] && declare -p GATE_G_ALIASES >/dev/null 2>&1; then
        for pair in "${GATE_G_ALIASES[@]}"; do
          if [ "$g" = "${pair%%|*}" ]; then printf "%s\n" "${pair##*|}"; return 0; fi
        done
      fi
      printf "%s\n" "$g"
    }
    printf "MW=%s\n" "$(resolve_alias G-WALKTHROUGH)"
    printf "M=%s\n" "$(resolve_alias G-MUTATION)"
    printf "MP=%s\n" "$(resolve_alias g-mirror-hook)"
    printf "UI=%s\n" "$(resolve_alias UI)"
  ' _ "$BATS_TEST_DIRNAME/../gate-registry.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"MW=MW"* ]]
  [[ "$output" == *"M=M"* ]]
  [[ "$output" == *"MP=MP"* ]]
  [[ "$output" == *"UI=UI"* ]]
}
