#!/usr/bin/env bash
# Materialise this fixture as a throwaway git repo (#903).
#
# The defect class is "a subset test run recorded PASS for a coverage floor it
# never compared against". Reproducing it needs all four of:
#
#   1. a test runner that PRODUCES coverage (otherwise the gate never reaches the
#      coverage block at all -- the old corpus fixture for #800 exits earlier,
#      which is why it reports an honest SKIP and proves nothing here);
#   2. a coverage number that clears the floor, so the ONLY thing standing
#      between this run and a PASS is the partial-run arm itself;
#   3. a change set of test files only, which is what sets PARTIAL_TEST_RUN;
#   4. a project small enough that vitest runs in a second.
#
# Every external tool is a stand-in, for the same reason the other fixtures use
# one: the meta-gate must judge THIS repository's gate logic, not whether the
# machine happens to have a JavaScript toolchain installed.
#
# Usage: setup.sh <target-dir> <this-repo-root>
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:?usage: setup.sh <target-dir> <repo-root>}"
REPO="${2:?usage: setup.sh <target-dir> <repo-root>}"
# Part of the setup.sh contract (every fixture receives it); unused here because
# the fixture needs no file from the repo root.
: "${REPO}"
rm -rf "$TARGET"; mkdir -p "$TARGET"
cp -R "$HERE/fixture/." "$TARGET/"
cd "$TARGET"

# A vitest stand-in: exit 0, and write a coverage summary that is ABOVE the floor.
# It has to be a real file rather than a stub number because Gate 5 reads the
# summary the runner left behind.
mkdir -p node_modules/.bin
# Gate 5 resolves the runner as `node_modules/vitest/vitest.mjs` (see
# `run_node_bin --probe vitest vitest/vitest.mjs`), not through `.bin/`. A stand-in
# in the wrong place is never reached, the gate concludes "no test runner", and
# the fixture silently measures a different branch -- which is exactly what the
# first version of this file did.
mkdir -p node_modules/vitest
cat > node_modules/vitest/vitest.mjs <<'FAKE_VITEST'
// Stand-in for `vitest run --coverage`: exits 0 and writes a summary ABOVE the
// floor, so the ONLY thing between this run and a PASS is the partial-run arm
// under test (#903).
import { mkdirSync, writeFileSync } from "node:fs"
console.log("  PASS  1 test (stand-in)")
mkdirSync("coverage", { recursive: true })
const pct = (n) => ({ total: 10, covered: n, pct: (n * 10) })
writeFileSync("coverage/coverage-summary.json", JSON.stringify({
  total: { lines: pct(9), statements: pct(9), functions: pct(2), branches: pct(4) },
}))
process.exit(0)
FAKE_VITEST
mkdir -p node_modules/.bin
cat > node_modules/.bin/vitest <<'FAKE_VITEST_BIN'
#!/usr/bin/env bash
exec node "$(dirname "$0")/../vitest/vitest.mjs" "$@"
FAKE_VITEST_BIN
chmod +x node_modules/.bin/vitest

mkdir -p src
# A source file and its test. The test is what the staged change touches.
printf 'export const value = 1;\n' > src/unit.ts
printf 'import { value } from "./unit"\nif (value !== 1) throw new Error("bad")\n' > src/unit.test.ts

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
git add -A
# The baseline commit must not run the host gate chain: this fixture supplies no
# architecture config, so Gate 6 would block it and the setup would fail before
# the behaviour under test is reached (measured: "ARCHITECTURE CONFIG MISSING -
# COMMIT BLOCKED", with any machine that has xp-gate hooks installed).
#
# `-c core.hooksPath=/dev/null` scopes the override to THIS one command, which is
# the point the comment above makes: the hazard was the unscoped `git config`
# form persisting a setting into whatever repository the CWD was in. A per-command
# `-c` cannot leave anything behind.
git -c user.email=meta-gate@example.com -c user.name=meta-gate \
    -c core.hooksPath=/dev/null commit -qm "fixture baseline" >/dev/null

# The change under test: a TEST FILE ONLY. That is what sets PARTIAL_TEST_RUN --
# Gate 5 runs just the touched tests, and coverage therefore describes a subset.
printf 'import { value } from "./unit"\nif (value !== 1) throw new Error("bad")\nif (value === 1) { void value }\n' \
  > src/unit.test.ts
git add -A
