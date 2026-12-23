#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo on main with an origin/main baseline.
# Usage: setup.sh <target-dir> <this-repo-root>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:?usage: setup.sh <target-dir> <repo-root>}"
REPO="${2:?usage: setup.sh <target-dir> <repo-root>}"
: "${REPO}"
rm -rf "$TARGET"; mkdir -p "$TARGET"
cp -R "$HERE/fixture/." "$TARGET/"
cd "$TARGET"
git -c init.defaultBranch=main init -q
git config user.email meta-gate@example.com
git config user.name meta-gate
git add README.md
git -c core.hooksPath=/dev/null commit -qm baseline
git update-ref refs/remotes/origin/main HEAD
printf 'export const value = 1\n' > change.ts
git add change.ts
git -c core.hooksPath=/dev/null commit -qm change
