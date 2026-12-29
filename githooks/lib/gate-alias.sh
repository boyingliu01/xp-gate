#!/usr/bin/env bash
# ============================================================================
# G-* alias resolution and gate selection: ONE implementation (AR-03).
#
# Three copies of this logic existed before: `gate_selection_active` +
# `gate_enabled` in pre-commit and in lib/gate-entry-runner.sh (byte-identical
# except one `${:-}`), and pre-push's `_PP_SCENARIO_GATE` alias loop. The
# "single manifest" contract was weakened by those duplicates.
#
# `gate_enabled` answers "should gate $1 run in this invocation?" from
# XP_GATE_ONLY_GATE (empty = run everything; set = only listed ids, with
# G-* aliases from the generated GATE_G_ALIASES table resolved to legacy ids).
# It is pure bash and has no side effects other than caching the state into
# XP_GATE_ONLY_GATE_STATE.
#
# Both callers may still carry an inline fallback for fixtures that copy the
# hook without lib/; they must not diverge from this file.
# ============================================================================

# True when a subset was requested; caches the answer in XP_GATE_ONLY_GATE_STATE
# (the driver sets it to "" once at load time).
if ! declare -F gate_selection_active >/dev/null 2>&1; then
  gate_selection_active() {
    if [ -z "${XP_GATE_ONLY_GATE_STATE:-}" ]; then
      if [ -n "${XP_GATE_ONLY_GATE:-}" ]; then
        XP_GATE_ONLY_GATE_STATE="active"
      else
        XP_GATE_ONLY_GATE_STATE="inactive"
      fi
    fi
    [ "$XP_GATE_ONLY_GATE_STATE" = "active" ]
  }
fi

# True when gate $1 should run in this invocation. Empty XP_GATE_ONLY_GATE means
# "run everything", which is the only state a real commit should be in.
if ! declare -F gate_enabled >/dev/null 2>&1; then
  # shellcheck disable=SC2329  # dispatched by name from gate-driver.sh / read by a sourced helper
  gate_enabled() {
    gate_selection_active || return 0
    local _selected=",${XP_GATE_ONLY_GATE//[[:space:]]/},"
    case "$_selected" in
      *",$1,"*) return 0 ;;
    esac
    if declare -p GATE_G_ALIASES >/dev/null 2>&1; then
      local _pair _gid _legacy
      for _pair in "${GATE_G_ALIASES[@]}"; do
        _gid="${_pair%%|*}"; _legacy="${_pair##*|}"
        case "$_selected" in
          *",$_gid,"*) [ "$_legacy" = "$1" ] && return 0 ;;
        esac
      done
    fi
    return 1
  }
fi

# Resolve a G-* alias (or a legacy id) through the generated GATE_G_ALIASES
# table to the legacy gate id. Prints it and returns 0; returns 1 when the
# token is unknown (caller keeps the token as-is).
if ! declare -F xp_gate_resolve_alias >/dev/null 2>&1; then
  xp_gate_resolve_alias() {
    local _token="$1"
    if declare -p GATE_G_ALIASES >/dev/null 2>&1; then
      local _pair _gid _legacy
      for _pair in "${GATE_G_ALIASES[@]}"; do
        _gid="${_pair%%|*}"
        _legacy="${_pair##*|}"
        if [ "$_token" = "$_gid" ] || [ "$_token" = "$_legacy" ]; then
          printf '%s' "$_legacy"
          return 0
        fi
      done
    fi
    return 1
  }
fi
