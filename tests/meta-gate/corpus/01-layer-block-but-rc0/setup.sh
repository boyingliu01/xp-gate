#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo.
#
# The repo is created ON DEMAND: a nested .git would be a submodule-shaped blob in
# history, and the index has to be built from the files anyway.
#
# .xp-gate/modules/principles is symlinked to THIS repository's engine. Without it
# Gate 4 resolves the machine's global copy (~/.config/xp-gate/modules/principles),
# which is whatever version was last installed -- measured 2026-11-29: the global
# copy still had the pre-fix adapter, so Gate 4 reported no findings for a fixture
# whose whole purpose was the fixed extraction. A meta-gate must judge the code in
# the working tree, not the last installation of it.
#
# Usage: setup.sh <target-dir> <this-repo-root>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:?usage: setup.sh <target-dir> <repo-root>}"
REPO="${2:?usage: setup.sh <target-dir> <repo-root>}"
rm -rf "$TARGET"; mkdir -p "$TARGET"
cp -R "$HERE/fixture/." "$TARGET/"
cd "$TARGET"
# A non-protected branch: Gate 0 refuses XP_GATE_ONLY_GATE on main/master, and
# that refusal would mask the verdict the fixture asks about.
git -c init.defaultBranch=meta-fixture init -q
git checkout -q -b fixture-branch 2>/dev/null || git checkout -q -b fixture-branch
git config user.email meta-gate@example.com
git config user.name meta-gate
# Deliberately NO `git config core.hooksPath /dev/null` here. This fixture makes
# no commit of its own -- the gates run against $TARGET by the meta-gate runner --
# so the line was never needed, and it carried a real hazard: the unscoped
# `git config` form writes into whatever repository the CWD happens to be in.
# On 2026-12-15 a write of exactly that shape landed in ./git/config of this
# repository and disabled its gates for six days (measured: last full chain
# 2026-12-09 14:00, 83 commits ungated). Nothing below commits, so nothing needs
# to skip a hook chain.
mkdir -p .xp-gate/modules
[ -d "$REPO/src/principles" ] && ln -sfn "$REPO/src/principles" .xp-gate/modules/principles
git add -A
