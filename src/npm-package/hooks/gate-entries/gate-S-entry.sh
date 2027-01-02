#!/usr/bin/env bash
# ============================================================================
# gate-S entry — the pre-push Sprint Flow gate body.
#
# Extracted from githooks/pre-push (the inline block around "if _pp_gate_selected
# S; then"). The scenario runner calls it through gate-entry-runner.sh with the
# normal gate context, so the body no longer needs the XP_GATE_PREPUSH_GATE
# single-gate hook spawn.
# ============================================================================
gate_S_run() {
  local _sprint_out _sprint_rc
  SPRINT_GATE_SCRIPT=""

  for _sprint_gate_dir in "$PROJECT_ROOT/githooks" "$(dirname "${BASH_SOURCE[0]}")/.." \
                          "$HOME/.config/xp-gate/hooks" "$HOME/.config/xp-gate/adapters"; do
    if [ -n "$_sprint_gate_dir" ] && [ -f "$_sprint_gate_dir/sprint-gate.sh" ]; then
      SPRINT_GATE_SCRIPT="$_sprint_gate_dir/sprint-gate.sh"
      break
    fi
  done

  if [ -n "$SPRINT_GATE_SCRIPT" ]; then
    _sprint_out=$(bash "$SPRINT_GATE_SCRIPT" --pre-push 2>&1)
    _sprint_rc=$?
    printf '%s\n' "$_sprint_out"
    if [ "$_sprint_rc" -ne 0 ]; then
      # shellcheck disable=SC2034  # read by gate-entry-runner.sh (status/detail files)
      GATE_S_STATUS="BLOCK"
      echo "❌ BLOCKED - G-PREPUSH-SPRINT: Sprint Flow Enforcement"
      return 1
    fi
    # shellcheck disable=SC2034
    GATE_S_STATUS="PASS"
    case "$_sprint_out" in
      *'"decision":"skip"'*|*'"decision": "skip"'*)
        # shellcheck disable=SC2034
        GATE_S_STATUS="SKIP"
        # shellcheck disable=SC2034
        GATE_S_SKIP_REASON="sprint_gate_skipped"
        # shellcheck disable=SC2034
        GATE_S_DETAIL="sprint_gate_skipped"
        ;;
    esac
  else
    echo "⏭️  SKIPPED - G-PREPUSH-SPRINT: Sprint Flow (sprint-gate.sh not found; searched: $PROJECT_ROOT/githooks, $(dirname "${BASH_SOURCE[0]}")/.., $HOME/.config/xp-gate/hooks, $HOME/.config/xp-gate/adapters)"
    # shellcheck disable=SC2034
    GATE_S_STATUS="SKIP"
    # shellcheck disable=SC2034
    GATE_S_SKIP_REASON="sprint_gate_script_not_found"
    # shellcheck disable=SC2034
    GATE_S_DETAIL="sprint_gate_script_not_found"
  fi
  return 0
}
