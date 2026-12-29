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
printf '1.0.0.0\n' > VERSION
printf '{\n  "name": "meta-gate-version-fixture",\n  "version": "1.0.0.0"\n}\n' > package.json
mkdir -p src
printf 'export const value = 1\n' > src/app.ts
git add -A
git -c core.hooksPath=/dev/null commit -qm baseline
printf 'export const value = 2\n' > src/app.ts
git add src/app.ts
