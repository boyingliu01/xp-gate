#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo.
# Usage: setup.sh <target-dir> <this-repo-root>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:?usage: setup.sh <target-dir> <repo-root>}"
REPO="${2:?usage: setup.sh <target-dir> <repo-root>}"
: "${REPO}"
rm -rf "$TARGET"; mkdir -p "$TARGET"
# This fixture materialises its own conflicted file below.
if [ -d "$HERE/fixture" ]; then cp -R "$HERE/fixture/." "$TARGET/"; fi
cd "$TARGET"
git -c init.defaultBranch=meta-fixture init -q
git checkout -q -b fixture-branch 2>/dev/null || git checkout -q -b fixture-branch
git config user.email meta-gate@example.com
git config user.name meta-gate
mkdir -p src
printf '%s\n' '<<<<<<< HEAD' 'export const value = 1' '=======' 'export const value = 2' '>>>>>>> fixture-branch' > src/conflict.ts
git add -A
