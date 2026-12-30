#!/usr/bin/env bash
# ============================================================================
# Shared hook scenario startup (design §4.1 / §4.5 layer 5).
#
# pre-commit and pre-push both route through the same orchestrator entry
# (`xp-gate check --scenario <name>`). This file is the single implementation
# of CLI resolution and the fail-closed manifest-hash startup check, so the two
# hooks cannot drift apart in their startup contract.
#
# Resolution order: explicit XP_GATE_CLI, then the installed `xp-gate` binary.
# A project-local CLI is never trusted: a consumer repository can supply one
# (with spoofed identity files), so only the installed CLI or the explicit
# override may run the gates. Missing CLI or missing/mismatched manifest hash
# blocks with a reinstall hint instead of silently falling back.
# ============================================================================

_xp_orch_cmd=()

_xp_orch_resolve_cli() {
  local project_root="$1"
  _xp_orch_cmd=()
  if [ -n "${XP_GATE_CLI:-}" ]; then
    if [ -f "$XP_GATE_CLI" ] && [ -x "$XP_GATE_CLI" ] \
      && [ "$(head -c 2 "$XP_GATE_CLI" 2>/dev/null)" = "#!" ]; then
      _xp_orch_cmd=("$XP_GATE_CLI")
      return 0
    fi
    if [ -f "$XP_GATE_CLI" ]; then
      command -v node >/dev/null 2>&1 || return 1
      _xp_orch_cmd=(node "$XP_GATE_CLI")
      return 0
    fi
    return 1
  fi
  if command -v xp-gate >/dev/null 2>&1; then
    _xp_orch_cmd=(xp-gate)
    return 0
  fi
  return 1
}

# xp_gate_run_scenario_hook <scenario> <project-root>
# Returns the orchestrator's exit status, or 1 fail-closed with a reason.
# Resolve the pinned manifest hash when the caller did not source gate-registry.sh
# (e.g. a hook installed into .git/hooks/ without the registry beside it).
# Sources the registry file, never an untrusted value from the target repo.
xp_orch_resolve_manifest_hash() {
  [ -n "${GATE_MANIFEST_SHA256:-}" ] && return 0
  local _dir _cand
  for _dir in "${XP_GATE_GITHOOKS:-}" "${BASH_SOURCE[0]%/*}/.." "${BASH_SOURCE[0]%/*}"; do
    [ -n "$_dir" ] || continue
    _cand="$_dir/gate-registry.sh"
    if [ -f "$_cand" ]; then
      # shellcheck source=/dev/null
      . "$_cand"
      [ -n "${GATE_MANIFEST_SHA256:-}" ] && return 0
    fi
  done
  return 1
}

xp_gate_run_scenario_hook() {
  local scenario="$1" project_root="${2:-}"
  if ! xp_orch_resolve_manifest_hash; then
    echo "❌ BLOCKED - hook registry lacks GATE_MANIFEST_SHA256 (stale install); reinstall: xp-gate doctor --sync-hooks" >&2
    return 1
  fi
  if ! _xp_orch_resolve_cli "$project_root"; then
    echo "❌ BLOCKED - XP_GATE_SCENARIO_HOOK=1 but no orchestrator CLI is available (install xp-gate or set XP_GATE_CLI)." >&2
    return 1
  fi
  local _out _rc
  _out=$("${_xp_orch_cmd[@]}" check --scenario "$scenario" --manifest-hash "$GATE_MANIFEST_SHA256" "$project_root" 2>&1)
  _rc=$?
  [ -n "$_out" ] && printf '%s\n' "$_out"
  # The scenario path runs each gate in a subprocess, so its GATE_*_STATUS /
  # detail variables never reach this shell — the pre-commit epilogue's
  # generate_quality_report would then read them as unset and write an all-SKIP
  # report (score 0.0) while every verdict row says PASS. Re-export the verdict
  # rows (`[xp-gate check --scenario X] gate N = STATUS (detail)`) so the
  # epilogue's report carries the scenario verdicts.
  if [ "$scenario" = "pre-commit" ]; then
    if ! xp_orch_export_scenario_statuses <<< "$_out"; then
      echo "❌ BLOCKED - scenario verdict rows could not be mapped to the pre-commit report (unmapped G-* token or stale gate registry); reinstall matching hooks and CLI: xp-gate doctor --sync-hooks" >&2
      return 1
    fi
  fi
  return "$_rc"
}

# Parse the machine-readable verdict rows and export GATE_<N>_STATUS / _DETAIL
# for the pre-commit epilogue's quality report (read-only: no gate decision
# depends on these variables).
_xp_orch_load_registry_aliases() {
  declare -p GATE_G_ALIASES >/dev/null 2>&1 && return 0
  local _dir _cand
  for _dir in "${XP_GATE_GITHOOKS:-}" "${BASH_SOURCE[0]%/*}/.." "${BASH_SOURCE[0]%/*}"; do
    [ -n "$_dir" ] || continue
    _cand="$_dir/gate-registry.sh"
    if [ -f "$_cand" ]; then
      # shellcheck source=/dev/null
      . "$_cand"
      declare -p GATE_G_ALIASES >/dev/null 2>&1 && return 0
    fi
  done
  return 1
}

# A scenario verdict names a gate as G-* now; the report still consumes the
# legacy row-keyed GATE_<ROW>_* variables. Resolve G-* through the generated
# registry alias table (single source) and pass legacy rows through unchanged.
_xp_orch_row_for_token() {
  local _token="$1" _entry
  if declare -p GATE_G_ALIASES >/dev/null 2>&1; then
    for _entry in "${GATE_G_ALIASES[@]}"; do
      if [ "${_entry%%|*}" = "$_token" ]; then
        printf '%s' "${_entry#*|}"
        return 0
      fi
    done
  fi
  case "$_token" in
    G-*|g-*)
      echo "⚠️  hook-orchestrator: no generated legacy row for gate token '$_token'" >&2
      return 1
      ;;
    ''|*[!0-9A-Za-z]*) return 1 ;;
    *) printf '%s' "$_token"; return 0 ;;
  esac
}

xp_orch_export_scenario_statuses() {
  local _line _row _status _detail _var _mapped _failed=0
  if ! _xp_orch_load_registry_aliases; then
    echo "⚠️  hook-orchestrator: GATE_G_ALIASES unavailable; G-* scenario verdicts cannot be mapped" >&2
  fi
  while IFS= read -r _line; do
    case "$_line" in
      *'] gate '[0-9A-Za-z-]*' = '*) ;;
      *) continue ;;
    esac
    _row="${_line#*] gate }"
    _row="${_row%% = *}"
    _status="${_line#* = }"
    _detail=""
    case "$_status" in
      *' ('*')')
        # The detail may itself contain parentheses, e.g.
        # "shell: tests delegated to CI bats-contracts job (scripts/run-bats-ci.cjs)".
        # Split at the FIRST " (" after the status so nested parens survive.
        case "$_status" in
          *' ('*) _detail="${_status#* (}"; _detail="${_detail%)}" ;;
        esac
        _status="${_status%% *}"
        ;;
    esac
    if _mapped=$(_xp_orch_row_for_token "$_row"); then
      _row="$_mapped"
    else
      _failed=1
      continue
    fi
    _var="GATE_${_row^^}_STATUS"
    case "$_status" in
      PASS|FAIL|SKIP|WARN|ERROR) export "$_var=$_status" ;;
    esac
    if [ -n "$_detail" ]; then
      # The epilogue JSON interpolates the detail into a string value, so strip
      # the characters that would break (or forge) the report JSON.
      _detail=$(printf '%s' "$_detail" | tr -d '\r\n\\"' | cut -c1-200)
      export "GATE_${_row^^}_DETAIL=$_detail"
      export "GATE_${_row^^}_REASON=$_detail"
    fi
  done
  return "$_failed"
}

# Default (design §4.1): the orchestrator scenario path is the single execution
# path. `XP_GATE_SCENARIO_HOOK=0` is the explicit legacy-chain opt-out for
# fixtures and migrations; pre-push single-gate invocations from the scenario
# runner must stay on the legacy body to avoid recursion.
# The ONE implementation of "may this invocation opt out to the legacy chain?".
# CI and agent-driven sessions must never downgrade: the opt-out exists only for
# local legacy-contract fixtures/migrations. The hooks call this (through
# _scenario_hook_optout) so the predicate cannot drift between three copies.
_xp_scenario_optout_allowed() {
  # S6: the legacy chain is gone, so there is nothing to opt out TO. The
  # scenario path is the single execution path in every session (local too);
  # XP_GATE_SCENARIO_HOOK=0 is ignored everywhere, not only in CI/agent runs.
  return 1
}

xp_gate_scenario_enabled() {
  case "${XP_GATE_SCENARIO_HOOK:-1}" in
    0|false|off|no)
      # Say the opt-out was ignored rather than claiming a block that did not
      # happen: the orchestrator scenario path still runs.
      echo "⚠️  XP_GATE_SCENARIO_HOOK=0 legacy opt-out ignored (scenario path is the only path) — running the orchestrator scenario" >&2
      return 0
      ;;
    *) return 0 ;;
  esac
}

# Hook-side wrapper. It lives in this library (single policy) and the hooks only
# define a fail-closed fallback when the library could not be sourced.
_scenario_hook_optout() {
  _xp_scenario_optout_allowed
}
