#!/usr/bin/env bats
# @test REQ-CHECK-PREPUSH-SELECTOR
# @intent The scenario runner drives pre-push gates one at a time. Since S6 the
#         push-only gates live in githooks/gate-entries/gate-<KEY>-entry.sh and
#         the scenario runner invokes them through the gate-entry runner
#         (runBashGate); the hook no longer carries the per-gate selector blocks
#         (_pp_gate_selected / XP_GATE_PREPUSH_GATE). This suite pins that the
#         six pre-push gates have entry bodies, that the hook keeps the manual
#         XP_GATE_PREPUSH_GATE translation (into XP_GATE_ONLY_GATE) and that the
#         hook still parses.
# @covers AC-CHECK-PREPSELECT-01 AC-CHECK-PREPSELECT-02
setup() {
  HOOK="$BATS_TEST_DIRNAME/../pre-push"
  ENTRIES="$BATS_TEST_DIRNAME/../gate-entries"
}

@test "AC-CHECK-PREPSELECT-01: every push-only gate has a gate entry and the hook has no inline selector" {
  for g in MP S M ML UI MW; do
    [ -f "$ENTRIES/gate-$g-entry.sh" ] || { echo "missing gate-$g-entry.sh"; false; }
    grep -q "^gate_${g}_run() {" "$ENTRIES/gate-$g-entry.sh" || { echo "missing gate_${g}_run"; false; }
  done
  run grep -n 'if _pp_gate_selected' "$HOOK"
  [ "$status" -ne 0 ]
}

@test "AC-CHECK-PREPSELECT-02: the hook keeps the manual selector translation and stays syntactically valid" {
  run bash -n "$HOOK"
  [ "$status" -eq 0 ]
  # A manual/CI XP_GATE_PREPUSH_GATE is translated into the scenario plan
  # selector (it must not bypass the manifest-hash startup check).
  run grep -n 'XP_GATE_ONLY_GATE:=${XP_GATE_PREPUSH_GATE}' "$HOOK"
  [ "$status" -eq 0 ]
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
