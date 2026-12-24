#!/usr/bin/env bash
# Shared tsx runner for gate bodies (design §4.1 single execution path).
# Previously defined only in gate-4.sh, so a gate-9 invocation reached via the
# orchestrator scenario path (which uses the JS principles handler, never
# sourcing gate-4.sh) failed with `run_tsx: command not found`.
# Run a TypeScript entrypoint under tsx without routing arguments through the
# npx shim: Windows cmd.exe caps command lines at 8191 chars and long staged
# file lists overflow it. Prefer the repo-local tsx CLI driven by node directly;
# keep npx as fallback for consumer repos relying on a global install.
if ! declare -F run_tsx >/dev/null 2>&1; then
  run_tsx() {
    local _root="${PROJECT_ROOT:-$(pwd)}" _timeout=()
    if [ -n "${RUN_TSX_TIMEOUT:-}" ]; then
      _timeout=(timeout "$RUN_TSX_TIMEOUT")
    fi
    if [ -f "$_root/node_modules/tsx/dist/cli.mjs" ] && command -v node >/dev/null 2>&1; then
      "${_timeout[@]}" node "$_root/node_modules/tsx/dist/cli.mjs" "$@"
    else
      "${_timeout[@]}" npx tsx "$@"
    fi
  }
fi
