#!/usr/bin/env bash
# ============================================================================
# Run a gate BODY from outside the commit hook (#970 S3).
#
# WHY THIS FILE EXISTS
#   Nine gates are marked `preCommitOnly` in the CLI registry, and `check --all`
#   prints "SKIPPED (not invokable from the CLI)" for every one of them:
#
#     0 version-consistency   1 code-quality     5 tests-coverage
#     9 build-integrity      11 sprint-flow    12 file-hygiene
#    12b mirror-parity       12c probe-discipline  13 compiler-strictness
#
#   All nine give the same reason -- "needs the changed-file set, which exists
#   only during git commit". #970 S2 removed that obstacle: the change set is
#   built by lib/gate-context.sh, callable from any process. What remained was
#   that no code path could reach a gate body.
#
#   A gate body lives in githooks/gate-entries/gate-<N>-entry.sh as
#   gate_<N>_run(). The pre-commit hook sources those files and calls the
#   function; nothing else did. This file is that caller.
#
# WHAT THE BODY NEEDS BEYOND THE CONTEXT
#   Five helpers the hook defines in its own preamble. They are reproduced here
#   with their hook semantics so a body behaves the same either way.
#
# USAGE
#   xp_gate_run_gate_entry <id> <project-root> [--json]
#   Prints the body's own output. Returns the body's exit code.
# ============================================================================

# Minimal fallback for `source_gate_lib` (gate-1-entry.sh calls it to load
# lib/typecheck.sh). In the commit hook pre-commit defines it (fail-closed
# wrapper around `source`); the standalone runner must offer the same function
# or the body prints "source_gate_lib: command not found" and skips its check.
if ! declare -F source_gate_lib >/dev/null 2>&1; then
  source_gate_lib() {
    local _lib_file="$1"
    [ -f "$_lib_file" ] || return 1
    # shellcheck disable=SC1090  # the lib path is resolved by the caller
    source "$_lib_file"
  }
fi


# Adapter resolution helpers, copied from the pre-commit preamble (#S6
# scenario parity). Guarded so a hook that already defined them wins.
if ! declare -F _hook_tier_base >/dev/null 2>&1; then
  _hook_tier_base() {
    case "$1" in
      ADAPTER_DIR)        printf '%s' "$ADAPTER_DIR" ;;
      SCRIPT_DIR)         printf '%s' "$SCRIPT_DIR" ;;
      GLOBAL_ADAPTER_DIR) _hook_tier_dir global GLOBAL_ADAPTER_DIR ;;
      PROJECT_GITHOOKS)   _hook_tier_dir project PROJECT_GITHOOKS ;;
      *)                  printf '%s' "" ;;
    esac
  }
fi
if ! declare -F _hook_resolve >/dev/null 2>&1; then
  _hook_resolve() {
    local module_name="$1"
    local tiers_var="$2"
    local entry base suffix base_dir candidate
    eval "set -- \"\${${tiers_var}[@]}\""
    for entry in "$@"; do
      entry="${entry#*|}"
      base="${entry%%|*}"
      suffix="${entry#*|}"
      base_dir="$(_hook_tier_base "$base")"
      [ -n "$base_dir" ] || continue
      candidate="$base_dir/${suffix/\{name\}/$module_name}"
      if [ -f "$candidate" ]; then
        printf '%s' "$candidate"
        return 0
      fi
    done
    return 1
  }
fi
if ! declare -F resolve_adapter_path >/dev/null 2>&1; then
  resolve_adapter_path() {
    _hook_resolve "${1}" HOOK_ADAPTER_TIERS
  }
fi

# The gate bodies call these. Kept in one place so the CLI path and the hook path
# agree on what a gate body is allowed to assume exists.
#
# Recorded, not silently dropped: the audit journal is how `xp-gate audit` sees
# this run, and a gate that ran must be visible in it.
gate_start_ms() { now_ms; }

# Gate selection / G-* alias resolution come from lib/gate-alias.sh (AR-03):
# one implementation shared with pre-commit. The inline copies below are a
# fallback for a partial install where the library is missing.
_GATE_ALIAS_LIB="${BASH_SOURCE[0]%/*}/gate-alias.sh"
[ -f "$_GATE_ALIAS_LIB" ] || _GATE_ALIAS_LIB="${BASH_SOURCE[0]%/*}/lib/gate-alias.sh"
if [ -f "$_GATE_ALIAS_LIB" ]; then
  # shellcheck source=/dev/null
  . "$_GATE_ALIAS_LIB"
fi

if ! declare -F gate_selection_active >/dev/null 2>&1; then
# True unless a subset was explicitly requested. The hook's version reads
# XP_GATE_ONLY_GATE; so does this one, which is what makes an entry body behave
# identically under both callers.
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

if ! declare -F gate_enabled >/dev/null 2>&1; then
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

# JSON string-content contract: escape quote (U+0022), reverse solidus (U+005C),
# and every ASCII control byte U+0000–U+001F as JSON `\\u00XX`. Bytes outside
# that range pass through unchanged as UTF-8. No runtime package dependency.
_xp_audit_json_escape() {
  local LC_ALL=C text="$1" char i code
  for ((i=0; i<${#text}; i++)); do
    char="${text:i:1}"
    code=$(printf '%d' "'$char")
    if [ "$code" -eq 34 ]; then
      printf '%b' '\x5c\x22'
    elif [ "$code" -eq 92 ]; then
      printf '%b' '\x5c\x5c'
    elif [ "$code" -lt 32 ]; then
      printf '%s%04x' '\u' "$code"
    else
      printf '%s' "$char"
    fi
  done
}

# Minimal collector for the CLI path: appends one JSON line per gate, the same
# shape the hook writes, so `xp-gate audit` sees runs from either caller.
record_gate_audit() {
  local gate_id="$1" gate_name="$2" passed="$3" issues_found="$4" start_ms="$5" detail="${6:-}"
  local end_ms duration_ms audit_root commit_hash timestamp escaped_gate_id escaped_gate_name escaped_detail escaped_duration_reason safe_issues duration_json duration_reason
  end_ms=$(now_ms 2>/dev/null || true)
  duration_reason=""
  case "$start_ms:$end_ms" in
    *[!0-9:]*|:*|*:) duration_json=null; duration_reason="start_or_end_ms_unavailable" ;;
    *)
      duration_ms=$(( end_ms - start_ms ))
      if [ "$duration_ms" -lt 0 ]; then
        duration_json=null
        duration_reason="negative_duration"
      else
        duration_json="$duration_ms"
      fi
      ;;
  esac
  audit_root="${PROJECT_ROOT:-$PWD}"
  commit_hash=$(git -C "$audit_root" rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || {
    echo "⚠️  CLI gate verdict was computed but not recorded: no commit HEAD in $audit_root." >&2
    return 0
  }
  case "$commit_hash" in
    *[!0-9a-fA-F]*|"")
      echo "⚠️  CLI gate verdict was computed but not recorded: invalid commit hash from $audit_root." >&2
      return 0
      ;;
  esac
  case "${#commit_hash}" in
    40|64) ;;
    *)
      echo "⚠️  CLI gate verdict was computed but not recorded: unexpected commit-hash length from $audit_root." >&2
      return 0
      ;;
  esac
  timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || {
    echo "⚠️  CLI gate verdict was computed but not recorded: UTC timestamp unavailable." >&2
    return 0
  }
  mkdir -p "$audit_root/.xp-gate" 2>/dev/null || {
    echo "⚠️  CLI gate verdict was computed but audit directory could not be created in $audit_root." >&2
    return 0
  }
  escaped_gate_id=$(_xp_audit_json_escape "$gate_id")
  escaped_gate_name=$(_xp_audit_json_escape "$gate_name")
  escaped_detail=$(_xp_audit_json_escape "$detail")
  case "$issues_found" in ''|*[!0-9]*) safe_issues=0 ;; *) safe_issues="$issues_found" ;; esac
  escaped_duration_reason=$(_xp_audit_json_escape "$duration_reason")
  printf '{"gate_id":"%s","gate_name":"%s","passed":%s,"issues_found":%s,"duration_ms":%s,"duration_reason":"%s","detail":"%s","source":"cli","timestamp":"%s","commit_hash":"%s"}\n' \
    "$escaped_gate_id" "$escaped_gate_name" \
    "$( [ "$passed" = "PASS" ] && printf 'true' || printf 'false' )" \
    "$safe_issues" "$duration_json" "$escaped_duration_reason" "$escaped_detail" "$timestamp" "$commit_hash" \
    >> "$audit_root/.xp-gate/audit.jsonl" 2>/dev/null || {
      echo "⚠️  CLI gate verdict was computed but audit record could not be appended in $audit_root." >&2
    }
  return 0
}

# Load everything a gate body is allowed to assume: the shared libraries first,
# then the entry itself.
#
# @param $1 project root
# @param $2 gate id
# @returns 0 when the entry defines a callable body
xp_gate_load_entry() {
  local _root="${1:-.}" _id="${2:?gate id required}" _lib
  local _dir
  _dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

  # The full pre-commit hook sources these libs before any gate body runs, so a
  # standalone entry invocation (scenario runner / CLI) must preload the SAME
  # set or a gate fails with "command not found" and gets recorded as a skip
  # with a misleading reason. Keep this list in step with pre-commit's
  # source_gate_lib block.
  for _lib in now-ms audit-sanitize test-failure git-context docs-only jscpd-run \
              gate-status project-lang toolchain-path native-path gate-context \
              file-classifier stage-split require-lib sprint-gate-report \
              gate-5c-alignment assertion-quality diff-coverage coverage-total \
              python-incremental-typecheck python-test-selection hook-orchestrator gate-alias adapter-capabilities gate-body-helpers run-tsx; do
    [ -f "$_dir/lib/$_lib.sh" ] && source "$_dir/lib/$_lib.sh" 2>/dev/null
  done
  # adapter-common.sh defines helpers the bodies call (any_changed_files_match).
  [ -f "$_dir/adapter-common.sh" ] && source "$_dir/adapter-common.sh" 2>/dev/null
  # Adapter resolution (resolve_adapter_path / _hook_resolve / _hook_tier_base)
  # lives in the pre-commit preamble, not in the gate bodies. The standalone
  # scenario runner sources the same generated tier table and defines the same
  # helpers, or gate-1/5's adapter arms report "adapter not found" under the
  # scenario path (measured: Java adapter missing in the scenario pre-commit).
  # The tier table and base dirs are needed even if the helper functions were
  # already defined at source time (the top-level guards define them).
  # shellcheck source=/dev/null
  [ -f "$_dir/hook-module-resolution.sh" ] && source "$_dir/hook-module-resolution.sh" 2>/dev/null
  SCRIPT_DIR="$_dir"
  GLOBAL_ADAPTER_DIR="${GLOBAL_ADAPTER_DIR:-$HOME/.config/xp-gate/adapters}"
  # shellcheck disable=SC2034  # read by _hook_tier_dir via indirect expansion
  PROJECT_GITHOOKS="$(git rev-parse --show-toplevel 2>/dev/null)/githooks"
  if declare -F _hook_tier_dir >/dev/null 2>&1 && declare -F _hook_resolve >/dev/null 2>&1; then
    ADAPTER_DIR="$(_hook_resolve 'adapter-common' HOOK_ADAPTER_DIR_TIERS 2>/dev/null)" || ADAPTER_DIR="$SCRIPT_DIR"
    ADAPTER_DIR="${ADAPTER_DIR%/adapter-common.sh}"
  else
    ADAPTER_DIR="$SCRIPT_DIR"
  fi
  # Project-root fallback: the pre-commit hook installs adapters next to itself
  # (project/githooks or a flat project root used by fixtures), which is not a
  # tier in HOOK_ADAPTER_DIR_TIERS when the runner lives in the package mirror.
  if [ ! -d "$ADAPTER_DIR/adapters" ] && [ -z "$(find "$ADAPTER_DIR" -maxdepth 1 -name 'java.sh' 2>/dev/null)" ]; then
    # Package layout: the runner lives in <pkg>/hooks/lib/ and its adapters
    # ship at <pkg>/adapters (a sibling of hooks/), so the source-checkout
    # SCRIPT_DIR/adapter-common.sh tier resolves ADAPTER_DIR to <pkg>/hooks and
    # never sees <pkg>/adapters. Without these two entries every fixture whose
    # HOME has no global ~/.config/xp-gate/adapters reports "no <lang> adapter
    # installed" (reproduced in CI's empty runner HOME).
    # Project-supplied adapters keep precedence over bundled ones; the package
    # candidates are the fallback for an install without a global adapter dir.
    for _cand in "$_root/adapters" "$_root/githooks/adapters" "$_root/.git/hooks/adapters" "$_dir/adapters" "$_dir/../adapters"; do
      if [ -d "$_cand" ]; then ADAPTER_DIR="$_cand/.."; break; fi
    done
    unset _cand
  fi

  local _entry="$_dir/gate-entries/gate-${_id}-entry.sh"
  [ -f "$_entry" ] || return 1
  # shellcheck source=/dev/null
  source "$_entry" 2>/dev/null || return 1
  declare -F "gate_${_id}_run" >/dev/null 2>&1
}

# Build the gate context once, and remember that it was built.
#
# AC-970-18: the design requires exactly ONE xp_gate_build_context call per run, and
# that the count not grow with the number of gates. Two reasons, both real:
#
#   1. cost -- the builder walks the index, filters build output and detects
#      languages; running that once per gate repeats identical work N times;
#   2. consistency -- two calls can observe two different trees. Gates in one run
#      would then judge different file sets, and the summary would describe neither.
#
# The rule is NOT "one bash process": every gate still runs in its own subprocess.
# The context is exported into the environment so a child inherits it instead of
# rebuilding it.
#
# @param $1 project root
xp_gate_context_prepare() {
  local _root="${1:-.}"
  # AC-970-18's "build once" contract is only true when the context is actually
  # in THIS process. The CLI spawns one bash per gate and propagates only the
  # READY flag, not the CHANGED_FILES it exported -- so a later gate saw READY=1,
  # skipped the build, and read an empty change set: "no changed code files in
  # this run (scope: diff)". Require the payload, not just the flag, before
  # short-circuiting.
  if [ "${XP_GATE_CONTEXT_READY:-}" = "1" ] \
    && [ -n "${CHANGED_FILES+x}" ] && [ -n "${RAW_CHANGED_FILES+x}" ] \
    && [ -n "${PROJECT_LANGS+x}" ]; then
    return 0
  fi
  cd "$_root" || return 1
  # The builder needs the libraries it calls into. Load them here rather than
  # relying on a caller having done it: a prepare that silently skipped the build
  # would leave every gate judging an empty change set, which reads as a clean tree.
  if ! declare -F xp_gate_build_context >/dev/null 2>&1; then
    local _dir
    _dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    local _lib
    for _lib in now-ms git-context docs-only jscpd-run gate-context; do
      [ -f "$_dir/lib/$_lib.sh" ] && source "$_dir/lib/$_lib.sh" 2>/dev/null
    done
  fi
  declare -F xp_gate_build_context >/dev/null 2>&1 || return 1
  xp_gate_build_context >/dev/null 2>&1 || return 1
  XP_GATE_CONTEXT_READY=1
  export XP_GATE_CONTEXT_READY DOCS_ONLY_COMMIT PROJECT_LANGS
  return 0
}

# True when this process already holds a context it can hand to a gate body.
xp_gate_context_is_ready() {
  [ "${XP_GATE_CONTEXT_READY:-}" = "1" ]
}

# Run one gate body and propagate its verdict.
#
# The context is NOT built here — the caller prepared it (see
# xp_gate_context_prepare). A body invoked without one still works, because the
# context is rebuilt exactly once in that case rather than per invocation.
#
# @param $1 gate id
# @param $2 project root
# @returns the body's exit code (0 pass, non-zero fail); 2 when there is no body
xp_gate_run_gate_entry() {
  local _id="$1" _root="${2:-.}"
  cd "$_root" || return 2
  xp_gate_load_entry "$_root" "$_id" || return 2
  # Fallback for the single-gate path: a caller that prepared nothing still gets a
  # context. In the `--all` path the flag is already set, so this is a no-op and the
  # builder runs once for the whole run.
  xp_gate_context_prepare "$_root" >/dev/null 2>&1 || true
  "gate_${_id}_run"
  local _rc=$?
  # #1127: expose the body's own verdict to the CLI path. A gate that SKIPs
  # writes "SKIP" into GATE_<id>_STATUS yet exits 0; without this, `check --all`
  # reads exit 0 as PASS and reports "not checked" as "clean". The status file is
  # the same contract TS gates use (gate-scope.ts), so one reader serves both.
  if [ -n "${XP_GATE_STATUS_FILE:-}" ]; then
    # The gate bodies name their status variable GATE_<ID>_STATUS with the
    # legacy key uppercased for alphanumeric suffixes (GATE_12B_STATUS,
    # GATE_12C_STATUS). Try both spellings so the verdict of gates 12b/12c
    # reaches the CLI instead of silently reading as "no status".
    local _status_var="GATE_${_id}_STATUS"
    local _status_var_upper="GATE_${_id^^}_STATUS"
    local _status="${!_status_var:-}"
    [ -n "$_status" ] || _status="${!_status_var_upper:-}"
    [ -n "$_status" ] && printf '%s' "$_status" > "$XP_GATE_STATUS_FILE"
  fi
  # The gate body's human reason (GATE_<id>_DETAIL / GATE_<id>_REASON) is what
  # the quality report prints next to the status. Expose it to the CLI path the
  # same way the status is exposed, so a scenario SKIP carries WHY it skipped.
  if [ -n "${XP_GATE_DETAIL_FILE:-}" ]; then
    local _detail_var="GATE_${_id}_DETAIL"
    local _detail_var_upper="GATE_${_id^^}_DETAIL"
    local _reason_var="GATE_${_id}_REASON"
    local _reason_var_upper="GATE_${_id^^}_REASON"
    local _unverified_var="GATE_${_id}_UNVERIFIED"
    local _unverified_var_upper="GATE_${_id^^}_UNVERIFIED"
    local _skip_var="GATE_${_id}_SKIP_REASON"
    local _skip_var_upper="GATE_${_id^^}_SKIP_REASON"
    local _detail="${!_detail_var:-}"
    [ -n "$_detail" ] || _detail="${!_detail_var_upper:-}"
    [ -n "$_detail" ] || _detail="${!_reason_var:-}"
    [ -n "$_detail" ] || _detail="${!_reason_var_upper:-}"
    [ -n "$_detail" ] || _detail="${!_unverified_var:-}"
    [ -n "$_detail" ] || _detail="${!_unverified_var_upper:-}"
    [ -n "$_detail" ] || _detail="${!_skip_var:-}"
    [ -n "$_detail" ] || _detail="${!_skip_var_upper:-}"
    [ -n "$_detail" ] && printf '%s' "$_detail" > "$XP_GATE_DETAIL_FILE"
  fi
  # Optional numeric metrics the body exported for the scenario policy
  # (gate-5 sets GATE_5_METRICS="value=<coverage percent>" in coverage mode).
  # Written the same way as the status/detail files: one "name=value" per line.
  if [ -n "${XP_GATE_METRICS_FILE:-}" ]; then
    local _metrics_var="GATE_${_id}_METRICS"
    local _metrics_var_upper="GATE_${_id^^}_METRICS"
    local _metrics="${!_metrics_var:-}"
    [ -n "$_metrics" ] || _metrics="${!_metrics_var_upper:-}"
    [ -n "$_metrics" ] && printf '%s\n' "$_metrics" > "$XP_GATE_METRICS_FILE"
  fi
  return $_rc
}
