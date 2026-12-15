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
  cat > src/sample.ts <<'FIXTURE_EOF_SAMPLE'
  // @no-test-required: this file is defect-corpus DATA for tests/meta-gate (#867), not product code. Its content is the fixture; the "test" is the meta-gate runner asserting a gate still catches it.
  export function bigOne(events: string[]): { warnings: number; errors: number } {
    const step0 = events.length + 0;
    const step1 = events.length + 1;
    const step2 = events.length + 2;
    const step3 = events.length + 3;
    const step4 = events.length + 4;
    const step5 = events.length + 5;
    const step6 = events.length + 6;
    const step7 = events.length + 7;
    const step8 = events.length + 8;
    const step9 = events.length + 9;
    const step10 = events.length + 10;
    const step11 = events.length + 11;
    const step12 = events.length + 12;
    const step13 = events.length + 13;
    const step14 = events.length + 14;
    const step15 = events.length + 15;
    const step16 = events.length + 16;
    const step17 = events.length + 17;
    const step18 = events.length + 18;
    const step19 = events.length + 19;
    const step20 = events.length + 20;
    const step21 = events.length + 21;
    const step22 = events.length + 22;
    const step23 = events.length + 23;
    const step24 = events.length + 24;
    const step25 = events.length + 25;
    const step26 = events.length + 26;
    const step27 = events.length + 27;
    const step28 = events.length + 28;
    const step29 = events.length + 29;
    const step30 = events.length + 30;
    const step31 = events.length + 31;
    const step32 = events.length + 32;
    const step33 = events.length + 33;
    const step34 = events.length + 34;
    const step35 = events.length + 35;
    const step36 = events.length + 36;
    const step37 = events.length + 37;
    const step38 = events.length + 38;
    const step39 = events.length + 39;
    const step40 = events.length + 40;
    const step41 = events.length + 41;
    const step42 = events.length + 42;
    const step43 = events.length + 43;
    const step44 = events.length + 44;
    const step45 = events.length + 45;
    const step46 = events.length + 46;
    const step47 = events.length + 47;
    const step48 = events.length + 48;
    const step49 = events.length + 49;
    const step50 = events.length + 50;
    const step51 = events.length + 51;
    const step52 = events.length + 52;
    const step53 = events.length + 53;
    const step54 = events.length + 54;
    const step55 = events.length + 55;
    const step56 = events.length + 56;
    const step57 = events.length + 57;
    const step58 = events.length + 58;
    const step59 = events.length + 59;
    const step60 = events.length + 60;
    const step61 = events.length + 61;
    const step62 = events.length + 62;
    const step63 = events.length + 63;
    const step64 = events.length + 64;
    const step65 = events.length + 65;
    const step66 = events.length + 66;
    const step67 = events.length + 67;
    const step68 = events.length + 68;
    const step69 = events.length + 69;
    const step70 = events.length + 70;
    const step71 = events.length + 71;
    const step72 = events.length + 72;
    const step73 = events.length + 73;
    const step74 = events.length + 74;
    const step75 = events.length + 75;
    const step76 = events.length + 76;
    const step77 = events.length + 77;
    const step78 = events.length + 78;
    const step79 = events.length + 79;
    return { warnings: step0, errors: step1 };
  }

FIXTURE_EOF_SAMPLE
git add -A
