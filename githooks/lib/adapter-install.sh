# Thin shell bridge to the canonical dirfd-relative adapter installer.
# All safety policy lives in src/npm-package/lib/adapter-destination.js.
_xp_adapter_helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

_xp_adapter_canonical() {
  local candidate
  for candidate in \
    "$_xp_adapter_helper_dir/adapter-destination.cjs" \
    "$_xp_adapter_helper_dir/../../src/npm-package/lib/adapter-destination.js" \
    "$_xp_adapter_helper_dir/../../lib/adapter-destination.js"; do
    if [ -f "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

xp_adapter_preflight() {
  local helper
  helper=$(_xp_adapter_canonical) || { echo "Error: missing canonical adapter-destination.js" >&2; return 1; }
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: node is required for safe adapter installation" >&2
    return 1
  fi
  node -e '
    const p = require(process.argv[1]);
    const r = p.preflight();
    if (!r.supported) {
      console.error("Error: the safe adapter installer needs Linux/WSL dir_fd support (/proc/self/fd) and python3.");
      process.exit(1);
    }
  ' "$helper"
}

xp_adapter_install_batch() {
  local helper
  helper=$(_xp_adapter_canonical) || { echo "Error: missing canonical adapter-destination.js" >&2; return 1; }
  if ! xp_adapter_preflight; then
    return 1
  fi
  node "$helper" "$1" "$2" "$3"
}

# Try the adapter batch, but never let a missing platform capability abort the
# caller's hook install: hooks are portable bash and need no dir_fd support.
# Prints an explicit warning and returns non-zero so a caller can decide.
# (code-walkthrough AR-03: preflight used to gate the whole install.)
xp_adapter_install_batch_or_warn() {
  if xp_adapter_install_batch "$1" "$2" "$3"; then
    return 0
  fi
  echo "Warning: adapter installation skipped (safe dir_fd installer unavailable)." >&2
  return 1
}
