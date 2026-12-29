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
printf '%s\n' 'export function run(userInput: string) {' '  return eval(userInput);' '}' > src/a.ts
for f in $(find . -type f -not -path './.git/*' | sed 's|^\./||' | sort); do git add "$f"; done
# Force a semgrep runtime error (exit 7, scan errors, no findings) -- the defect
# class is "a tool that could not run is recorded as a clean PASS".
mkdir -p bin
cat > bin/semgrep <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' '{"results":[],"errors":[{"type":"Fatal","message":"simulated runtime error"}],"paths":{"scanned":["src/a.ts"]}}'
exit 7
SHIM
chmod +x bin/semgrep
git add -A
