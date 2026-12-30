#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo.
# Usage: setup.sh <target-dir> <this-repo-root>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:?usage: setup.sh <target-dir> <repo-root>}"
REPO="${2:?usage: setup.sh <target-dir> <repo-root>}"
: "${REPO}"
rm -rf "$TARGET"; mkdir -p "$TARGET"
# Some fixtures keep static files in fixture/; this one builds its own.
if [ -d "$HERE/fixture" ]; then cp -R "$HERE/fixture/." "$TARGET/"; fi
cd "$TARGET"
git -c init.defaultBranch=main init -q
git checkout -q -b fixture-branch 2>/dev/null || git checkout -q -b fixture-branch
git config user.email meta-gate@example.com
git config user.name meta-gate
printf "#!/usr/bin/env bash\nrm \$UNQUOTED\n" > script.sh
for f in $(find . -type f -not -path './.git/*' | sed 's|^\./||' | sort); do git add "$f"; done
