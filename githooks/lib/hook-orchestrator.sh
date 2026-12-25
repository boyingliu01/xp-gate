#!/usr/bin/env bash
# ============================================================================
# Shared hook scenario startup (design §4.1 / §4.5 layer 5).
#
# pre-commit and pre-push both route through the same orchestrator entry
# (`xp-gate check --scenario <name>`). This file is the single implementation
# of CLI resolution and the fail-closed manifest-hash startup check, so the two
# hooks cannot drift apart in their startup contract.
#
# Resolution order: explicit XP_GATE_CLI, then a source checkout, then the
# installed `xp-gate` binary. Missing CLI or missing/mismatched manifest hash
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
  # The source-checkout tier is for xp-gate's own repository only. Without this
  # identity check a consumer repository could drop a src/npm-package/bin/xp-gate.js
  # into its tree and have the hook execute it (which would also pass the
  # manifest-hash check trivially, since the CLI performs the check itself).
  local _local_cli="$project_root/src/npm-package/bin/xp-gate.js"
  if [ -f "$_local_cli" ] && command -v node >/dev/null 2>&1 \
    && [ -f "$project_root/VERSION" ] \
    && [ -f "$project_root/src/npm-package/lib/gate-manifest.json" ] \
    && grep -q '"name"[[:space:]]*:[[:space:]]*"xp-gate"' "$project_root/package.json" 2>/dev/null; then
    _xp_orch_cmd=(node "$_local_cli")
    return 0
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
    echo "❌ BLOCKED - XP_GATE_SCENARIO_HOOK=1 but no orchestrator CLI is available (set XP_GATE_CLI, install xp-gate, or run from a source checkout)." >&2
    return 1
  fi
  "${_xp_orch_cmd[@]}" check --scenario "$scenario" --manifest-hash "$GATE_MANIFEST_SHA256" "$project_root"
}

# Default (design §4.1): the orchestrator scenario path is the single execution
# path. `XP_GATE_SCENARIO_HOOK=0` is the explicit legacy-chain opt-out for
# fixtures and migrations; pre-push single-gate invocations from the scenario
# runner must stay on the legacy body to avoid recursion.
xp_gate_scenario_enabled() {
  case "${XP_GATE_SCENARIO_HOOK:-1}" in
    0|false|off|no)
      # CI and agent-driven sessions must never downgrade to the legacy chain:
      # the opt-out exists only for local legacy-contract fixtures/migrations.
      local _ci="${CI:-}"
      case "$_ci" in
        ''|0|false|off|no) _ci="" ;;
        *) _ci="1" ;;
      esac
      if [ -n "$_ci" ] || [ "${XP_GATE_AGENT_SESSION:-}" = "1" ]; then
        # The opt-out is IGNORED here (not blocked): the scenario path still runs,
        # so say exactly that instead of claiming a block that did not happen.
        echo "⚠️  XP_GATE_SCENARIO_HOOK=0 legacy opt-out ignored in CI/agent sessions — running the orchestrator scenario path" >&2
        return 0
      fi
      return 1
      ;;
    *) return 0 ;;
  esac
}
