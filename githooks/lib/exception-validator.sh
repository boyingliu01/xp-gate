#!/usr/bin/env bash
# #608: validate an exception id against .xp-gate/exceptions.yaml.
#
# The escape valve (SKIP_GATE_5A_BLOCK) must not become a permanent backdoor.
# When an exception id is supplied, it must name a registered, unexpired
# exception. Validation goes through the `xp-gate exceptions --check <id>` CLI —
# the same command a developer runs — so githooks has NO knowledge of the
# npm-package layout (#608 review AR-01) and NO environment override seam
# (#608 review AR-02).
#
# Usage: xp_gate_exception_valid <id> [root]
# Returns 0 valid, 1 invalid/expired, 2 validator unavailable/errored.
# The CLI's exit codes are: 0 valid, 1 invalid/expired, 3 registry error.
# Any other code (including a missing CLI) maps to 2 — fail closed.

xp_gate_exception_valid() {
  local id="${1:?exception id required}"
  local root="${2:-.}"
  local cli child_rc
  cli=$(command -v xp-gate 2>/dev/null) || return 2
  (cd "$root" && "$cli" exceptions --check "$id" >/dev/null 2>&1)
  child_rc=$?
  case "$child_rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) return 2 ;;
  esac
}
