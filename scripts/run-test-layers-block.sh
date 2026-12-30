#!/usr/bin/env bash
# Run the opt-in test-layers blocking gate against a base ref with out-of-repo artifacts.
# Usage: scripts/run-test-layers-block.sh <base-ref> <abs-artifacts-dir> [repo-dir]
set -euo pipefail

BASE_REF="${1:?usage: run-test-layers-block.sh <base-ref> <abs-artifacts-dir> [repo-dir]}"
ARTIFACTS_DIR="${2:?usage: run-test-layers-block.sh <base-ref> <abs-artifacts-dir> [repo-dir]}"
REPO_DIR="${3:-.}"

if [ -n "${XP_GATE_BIN:-}" ]; then
  BIN="$XP_GATE_BIN"
elif [ -x "$REPO_DIR/node_modules/.bin/xp-gate" ]; then
  BIN="$REPO_DIR/node_modules/.bin/xp-gate"
elif command -v xp-gate >/dev/null 2>&1; then
  BIN="xp-gate"
else
  echo "run-test-layers-block: xp-gate binary not found (set XP_GATE_BIN)" >&2
  exit 2
fi

exec "$BIN" test-layers --gate --block --base "$BASE_REF" --artifacts "$ARTIFACTS_DIR" --cwd "$REPO_DIR"
