#!/usr/bin/env bash
# shellcheck shell=bash
#
# Locate a helper library that lives in `lib/` beside a hook, and source it.
#
# WHY THIS FILE EXISTS
# --------------------
# The same candidate list was written out SIX times -- gate-3/4/10, each in both
# `githooks/` and the package root, plus their `adapters/` twins. They drifted:
#
#   gate-10 checked  <dir>/lib/  +  <dir>/hooks/lib/  +  <repo>/githooks/lib/
#   gate-3  checked  <dir>/lib/  +                    +  <repo>/githooks/lib/
#   gate-4  checked  <dir>/lib/  +                    +  <repo>/githooks/lib/
#
# So `$XP/gate-3.sh` (the package-root entry, where the library sits under
# `hooks/lib/`) resolved nothing, `xp_gate_ext_regex` expanded to the empty
# string, and `grep -E ""` matched nothing. The gate reported
#
#     SKIPPED - Complexity: no changed source files in this run
#
# for a project full of source files -- a broken gate saying "nothing to check"
# instead of "I am broken" (#918). Two of the six copies were one line away from
# the truth, which is exactly what six copies buy you.
#
# THE CANDIDATES, IN ORDER
# ------------------------
#   1. $GATE_DIR/lib/<name>              the pre-commit driver's own resolution
#   2. <this file's dir>/lib/<name>      sourced directly: gate next to lib/
#   3. <this file's dir>/hooks/lib/<name> EXECUTED from the package root, where
#                                         the script sits beside hooks/, not lib/
#   4. <this file's dir>/../lib/<name>   an `adapters/` twin one level down
#   5. <repo root>/githooks/lib/<name>   a consumer project that vendors githooks/
#
# THE DANGEROUS DEFAULT
# ---------------------
# When nothing is found the caller MUST refuse. An earlier version returned 1
# from a script that was being EXECUTED rather than sourced, which is a runtime
# error: bash printed "return: can only 'return' from a function or sourced
# script", carried on with the library unset, and produced the false SKIP above.
# A subshell `( exit 1 )` is no better -- it ends the subshell and the caller
# continues, this time with `grep -E ""` matching everything and reporting PASS.
#
# So this file provides BOTH forms and the caller picks the one its context
# allows:
#
#   xp_gate_require_lib <name>   -> prints the path, sources it; caller then
#                                   `return 1`s (it is a function, so that is legal)
#   xp_gate_source_lib <name>    -> sources it or exits, for a top-level script
#
# Usage (sourced fragment, inside a function):
#   . "$(dirname "${BASH_SOURCE[0]:-$0}")/lib/require-lib.sh"
#   XP_FC_LIB=$(xp_gate_require_lib file-classifier.sh) || return 1
#
# Usage (executed script, top level):
#   . "$(dirname "${BASH_SOURCE[0]:-$0}")/lib/require-lib.sh"
#   xp_gate_source_lib file-classifier.sh

# The directory containing the CALLER's script, not this file. Set by the caller
# via XP_GATE_LIB_CALLER_DIR before the first call, or inferred from $0.
: "${XP_GATE_LIB_CALLER_DIR:=}"

# Print every candidate path for <name>, one per line, in resolution order.
#
# Exposed separately so a test can assert the ORDER, not just that one of them
# works: the order is the contract (driver first, repo root last).
_xp_gate_lib_candidates() {
  local name="${1:?library name required}"
  local self_dir="${XP_GATE_LIB_CALLER_DIR:-}"
  if [ -z "$self_dir" ]; then
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
  fi
  local repo_root
  repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"

  [ -n "${GATE_DIR:-}" ] && printf '%s\n' "${GATE_DIR}/lib/${name}"
  printf '%s\n' "${self_dir}/lib/${name}"
  printf '%s\n' "${self_dir}/hooks/lib/${name}"
  printf '%s\n' "${self_dir}/../lib/${name}"
  [ -n "$repo_root" ] && printf '%s\n' "${repo_root}/githooks/lib/${name}"
  return 0
}

# Print the resolved path of <name>, or nothing.
#
# Returns 0 when found, 1 when not. The caller decides how to abort: a fragment
# that is SOURCED returns, a script that is EXECUTED exits.
xp_gate_require_lib() {
  local name="${1:?library name required}"
  local candidate
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if [ -f "$candidate" ]; then
      # shellcheck disable=SC1090  # the whole point is a runtime path
      . "$candidate"
      printf '%s\n' "$candidate"
      return 0
    fi
  done <<EOF
$(_xp_gate_lib_candidates "$name")
EOF
  return 1
}

# Source <name> or abort the whole shell.
#
# For top-level scripts only: `exit` here ends the executed script, which is
# what makes the refusal actually refuse.
xp_gate_source_lib() {
  local name="${1:?library name required}"
  local resolved
  if resolved=$(xp_gate_require_lib "$name"); then
    # Read by the CALLER (a fragment that wants the resolved path).
    # shellcheck disable=SC2034
    XP_GATE_SOURCED_LIB="$resolved"
    return 0
  fi
  echo "BLOCKED - helper library missing (${name}); refusing to grade an unknown population."
  xp_gate_lib_candidates_hint "$name"
  exit 1
}

# Explain where the library was looked for. Printed on refusal so the reader can
# see which layout was expected instead of guessing.
xp_gate_lib_candidates_hint() {
  local name="${1:?library name required}"
  echo "   looked for ${name} in:"
  _xp_gate_lib_candidates "$name" | while IFS= read -r candidate; do
    [ -n "$candidate" ] && echo "     - $candidate"
  done
  return 0
}
