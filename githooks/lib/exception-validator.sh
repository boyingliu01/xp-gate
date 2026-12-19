#!/usr/bin/env bash
# #608: validate an exception id against .xp-gate/exceptions.yaml.
#
# The escape valve (SKIP_GATE_5A_BLOCK) must not become a permanent backdoor.
# When an exception id is supplied, it must name a registered, unexpired
# exception. This helper bridges to the canonical exceptions.js module so the
# gate and `xp-gate exceptions` share ONE validation implementation.
#
# Usage: xp_gate_exception_valid <id> [root]
# Returns 0 valid, 1 invalid/expired/missing, 2 no node available (fail open
# with a warning is the CALLER's decision — this function reports honestly).

xp_gate_exception_valid() {
  local id="${1:?exception id required}"
  local root="${2:-.}"
  local node_bin helper candidate
  node_bin=$(command -v node 2>/dev/null) || return 2
  # Resolve the CLI from the source tree. In a real checkout the lib sits under
  # <repo>/githooks/lib/, so ../.. is <repo>. In a BATS fixture the hook is
  # copied under .git/hooks/, so XP_GATE_GITHOOKS (set by the fixture) names the
  # real source tree — use it when present.
  for candidate in \
    "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)/src/npm-package/lib/exception-check-cli.cjs" \
    "${XP_GATE_GITHOOKS:-}/../src/npm-package/lib/exception-check-cli.cjs"; do
    [ -f "$candidate" ] && { helper="$candidate"; break; }
  done
  [ -n "${helper:-}" ] || return 2
  (cd "$root" && "$node_bin" "$helper" "$id")
}
