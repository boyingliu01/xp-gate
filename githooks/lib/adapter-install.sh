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
      if (r.reason === "python3_missing") {
        console.error("Error: python3 not found (required for the dir_fd adapter installer on this platform).");
      } else {
        console.error("Error: adapter installation needs dir_fd support (/proc/self/fd) and python3; on Windows/macOS the adapter step is skipped and hooks still install.");
      }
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

# Run the adapter batch; a MISSING PLATFORM CAPABILITY (dir_fd / python3) is a
# skip, but a real refusal from the installer (symlink, hardlink, identity
# mismatch) must propagate and abort the install.
# Exit status: 0 installed, 42 = platform unavailable (caller may continue),
# anything else = hard failure the caller must propagate.
# (code-walkthrough AR-03/SC-01: preflight used to gate the whole install, and
# a blanket `|| true` would swallow security refusals.)
xp_adapter_install_batch_or_warn() {
  local helper
  if ! helper=$(_xp_adapter_canonical); then
    echo "Warning: adapter installation skipped (adapter-destination helper not found)." >&2
    return 42
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "Warning: adapter installation skipped (node not found)." >&2
    return 42
  fi
  if ! xp_adapter_preflight; then
    # Distinguish "this OS has no dir_fd" (skip, keep going) from "Linux with
    # dir_fd but python3 is missing" (a broken environment -- fail loudly,
    # do not silently skip the adapter step) (review SC-01).
    _reason=$(node -e 'const p=require(process.argv[1]);process.stdout.write(String(p.preflight().reason||""))' "$helper" 2>/dev/null || true)
    if [ "$_reason" = "python3_missing" ] || [ "$_reason" = "python3_error" ]; then
      echo "Error: python3 is required for the adapter installer on this platform but was not found." >&2
      return 1
    fi
    echo "Warning: adapter installation skipped (dir_fd unavailable on this host)." >&2
    return 42
  fi
  node "$helper" "$1" "$2" "$3"
}
