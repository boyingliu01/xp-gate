#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo.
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
git checkout -q -b fixture-branch 2>/dev/null || git checkout -q -b fixture-branch
git config user.email meta-gate@example.com
git config user.name meta-gate
mkdir -p src
printf '%s\n' 'export const value = 1' > src/a.ts
for f in $(find . -type f -not -path './.git/*' | sed 's|^\./||' | sort); do git add "$f"; done
git -c core.hooksPath=/dev/null commit -qm baseline
git update-ref refs/remotes/origin/main HEAD
printf 'export const value = 2\n' > src/a.ts
git add -A
git -c core.hooksPath=/dev/null commit -qm change
