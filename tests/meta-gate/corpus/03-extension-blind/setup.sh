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
# The defect file is GENERATED here, not committed. A committed fixture carries a
# real rule violation (deep nesting, an over-long function), and Boy Scout judges
# every new file by the same standard as product code -- correctly. A corpus is
# DATA whose defects are the point, so it is materialised at setup and never
# enters the repository as source.
#
# The parent directory is created HERE because a clean checkout has no src/: the fixture
# ships only the files it needs, and the defect file is generated below. Without this the
# redirect failed with "src/...: No such file or directory", setup exited non-zero, and the
# runner reported the fixture as MISS "could not be materialised" -- a red nightly that read
# as "the gate can no longer see this defect". Measured 2026-12-01: two of four fixtures were
# in that state, so the corpus reported 2/4 while no gate had actually been asked.
mkdir -p src
  cat > src/modern.mjs <<'FIXTURE_EOF_MODERN'
  // Planted defect (#732): a genuinely complex .mjs file. Gates 3/4/9/10 used to
  // skip .mjs/.cjs/.mts/.cts entirely by an extension regex, so this file was
  // invisible to every one of them.
  export function tangle(a, b, c) {
    if (a > 0) { if (b > 0) { if (c > 0) { if (a > b) { if (b > c) { return 1; } return 2; } return 3; } return 4; } return 5; }
    if (a < 0) { if (b < 0) { if (c < 0) { return 6; } return 7; } return 8; }
    if (a === b) { if (b === c) { return 9; } }
    return 0;
  }

FIXTURE_EOF_MODERN
git add -A
