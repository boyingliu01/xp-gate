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

# The gate bodies call these. Kept in one place so the CLI path and the hook path
# agree on what a gate body is allowed to assume exists.
#
# Recorded, not silently dropped: the audit journal is how `xp-gate audit` sees
# this run, and a gate that ran must be visible in it.
gate_start_ms() { now_ms; }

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

gate_enabled() {
  gate_selection_active || return 0
  case ",${XP_GATE_ONLY_GATE//[[:space:]]/}," in
    *",$1,"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Minimal collector for the CLI path: appends one JSON line per gate, the same
# shape the hook writes, so `xp-gate audit` sees runs from either caller.
record_gate_audit() {
  local gate_id="$1" gate_name="$2" passed="$3" issues_found="$4" start_ms="$5" detail="${6:-}"
  local end_ms duration_ms
  end_ms=$(now_ms 2>/dev/null || printf '%s' "$start_ms")
  duration_ms=$(( end_ms - start_ms ))
  [ "$duration_ms" -ge 0 ] || duration_ms=0
  mkdir -p .xp-gate 2>/dev/null || true
  printf '{"gate_id":"%s","gate_name":"%s","passed":%s,"issues_found":%s,"duration_ms":%s,"detail":"%s","source":"cli"}\n' \
    "$gate_id" "$gate_name" \
    "$( [ "$passed" = "PASS" ] && printf 'true' || printf 'false' )" \
    "$issues_found" "$duration_ms" "$detail" \
    >> .xp-gate/audit.jsonl 2>/dev/null || true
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
              python-incremental-typecheck python-test-selection; do
    [ -f "$_dir/lib/$_lib.sh" ] && source "$_dir/lib/$_lib.sh" 2>/dev/null
  done
  # adapter-common.sh defines helpers the bodies call (any_changed_files_match).
  [ -f "$_dir/adapter-common.sh" ] && source "$_dir/adapter-common.sh" 2>/dev/null

  local _entry="$_dir/gate-entries/gate-${_id}-entry.sh"
  [ -f "$_entry" ] || return 1
  # shellcheck source=/dev/null
  source "$_entry" 2>/dev/null || return 1
  declare -F "gate_${_id}_run" >/dev/null 2>&1
}

# Run one gate body and propagate its verdict.
#
# @param $1 gate id
# @param $2 project root
# @returns the body's exit code (0 pass, non-zero fail); 2 when there is no body
xp_gate_run_gate_entry() {
  local _id="$1" _root="${2:-.}"
  cd "$_root" || return 2
  xp_gate_load_entry "$_root" "$_id" || return 2
  # Build the context the body expects, exactly as Gate 0 would.
  xp_gate_build_context >/dev/null 2>&1 || true
  "gate_${_id}_run"
}
