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
git config user.email meta-gate@example.com
git config user.name meta-gate
printf '{"name": "meta-gate-prepush-fixture", "version": "1.0.0"}\n' > package.json
printf 'export const value = 1\n' > app.ts
git add -A
git -c core.hooksPath=/dev/null commit -qm baseline
git update-ref refs/remotes/origin/main HEAD
printf 'export const value = 2\n' > app.ts
git add app.ts
git -c core.hooksPath=/dev/null commit -qm change
