#!/usr/bin/env bats

# @test REQ-TDD-016
# @intent G-LINT TypeScript half must discover tsconfig.json / biome.json in
#         the language subdirectory of a multi-language monorepo instead of
#         silently SKIPping at the repo root.
# @covers AC-TDD-016-01 through AC-TDD-016-03
#
# Regression for: in a web/ (TS) + backend/ (Python) monorepo the hook stays at
# the repo root (multi-language mode) but G-LINT probed tsconfig.json,
# eslint/biome configs and package.json at the root only. Output was
#   "ℹ️  SKIP - tsconfig.json not found (no TypeScript project config)"
#   "ℹ️  No ESLint configuration found - Skipping"
# while web/tsconfig.json and web/biome.json existed — the TS quality half of
# G-LINT never ran. Test matrix:
#   - tsconfig in subdir -> tsc runs from web/ (cwd-relative, #436/#470)
#   - biome.json in subdir -> Biome check runs (from web/) and PASSES
#   - root project (no subdir) -> unchanged behaviour (regression guard)

# Resolve source repo — works whether BATS runs from the worktree or the main checkout

# Default orchestrator scenario path (S6 migration); pin the checkout CLI.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI
# Local fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
SOURCE_GITHOOKS="${XP_GATE_GITHOOKS:-$(cd "$BATS_TEST_DIRNAME/.." && pwd)}"

setup() {
  export TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q -b test-branch
  git config user.email "test@test.com"
  git config user.name "Test"
  git config core.hooksPath "$TEST_DIR/.git/hooks"

  mkdir -p "$TEST_DIR/bin"
  cat > "$TEST_DIR/bin/jscpd" <<'MOCK'
#!/bin/bash
echo '{"duplicates":[]}'
exit 0
MOCK
  cat > "$TEST_DIR/bin/lizard" <<'MOCK'
#!/bin/bash
echo "0"
exit 0
MOCK
  cat > "$TEST_DIR/bin/gitleaks" <<'MOCK'
#!/bin/bash
exit 0
MOCK
  cat > "$TEST_DIR/bin/pytest" <<'MOCK'
#!/bin/bash
echo "2 passed in 0.01s"
exit 0
MOCK
  cat > "$TEST_DIR/bin/coverage" <<'MOCK'
#!/bin/bash
# #570: the coverage gate now BLOCKS when it cannot determine a percentage, so a
# stub that exits 0 with no output models "the tool ran but produced nothing" —
# a failing gate, not this fixture's subject. Report the project well above the
# floor so G-TEST/G-COVERAGE is a non-issue here and these cases measure G-LINT discovery.
echo 97
exit 0
MOCK
  cat > "$TEST_DIR/bin/ruff" <<'MOCK'
#!/bin/bash
if [ "$1" = "check" ]; then echo "[]"; fi
exit 0
MOCK
  cat > "$TEST_DIR/bin/mypy" <<'MOCK'
#!/bin/bash
echo "Success: no issues found"
exit 0
MOCK
  # tsc is DELEGATED to the repo's own copy below the log line: the fixture's
  # test files import vitest, and only a real type-check can tell "the fixture is
  # well-typed" from "the stub answers 0". Every other tool keeps the
  # stub-exit-0 behaviour the cases assert on.
  cat > "$TEST_DIR/bin/npx" <<'MOCK'
#!/bin/bash
echo "npx [pwd=$(pwd)] $*" >> "${NPX_LOG:-/dev/null}"
case "$1" in
  tsc)
    if [ "$2" = "--version" ]; then echo "Version 5.4.5"; exit 0; fi
    # The repo's tsc is the one invoked; the cwd is the project directory, so
    # this is exactly the discovery the cases measure. The leading "npx" is
    # implied by the stub -- the argv that reaches here is `tsc <flags>`.
    shift
    exec "$XP_GATE_TEST_TSC" "$@" ;;
  biome)
    echo "Checked 2 files in 3ms. No fixes applied."
    exit 0 ;;
  vitest)
    if [ "$2" = "--version" ]; then echo "1.6.1"; exit 0; fi
    echo "Test Files 2 passed"
    exit 0 ;;
  jest) exit 1 ;;
  *) exit 0 ;;
esac
MOCK
  chmod +x "$TEST_DIR/bin/jscpd" "$TEST_DIR/bin/lizard" "$TEST_DIR/bin/gitleaks" \
           "$TEST_DIR/bin/pytest" "$TEST_DIR/bin/coverage" "$TEST_DIR/bin/ruff" \
           "$TEST_DIR/bin/mypy" "$TEST_DIR/bin/npx"

  # Biome is resolved LOCALLY first: <project>/node_modules/.bin/biome, then
  # `command -v biome`, then `npx biome` -- so a commit hook never downloads it
  # from the registry. A stub on `npx` alone is therefore UNREACHABLE on any host
  # that has biome installed globally, and this fixture would then SKIP the check
  # ("biome is not installed") instead of observing it.
  #
  # The stub lives in web/, the sub-project the gate cds into, and it logs to
  # NPX_LOG in the SAME format the npx mock uses. That keeps the AC's real
  # assertion -- biome ran with web/ as its cwd, i.e. the config was discovered
  # in the subdir -- true regardless of which rung of the ladder resolves it.
  mkdir -p web/node_modules/.bin
  cat > web/node_modules/.bin/biome <<'MOCK'
#!/bin/bash
# Same log shape as the npx mock below, so the `pwd=...web] biome check --staged`
# assertion holds whichever rung of the resolver ladder actually ran.
echo "npx [pwd=$(pwd)] biome $*" >> "${NPX_LOG:-/dev/null}"
echo "Checked 2 files in 3ms. No fixes applied."
exit 0
MOCK
  chmod +x web/node_modules/.bin/biome
  export PATH="$TEST_DIR/bin:$PATH"
  export NPX_LOG="$TEST_DIR/npx.log"
  XP_GATE_TEST_TSC="$SOURCE_GITHOOKS/../node_modules/.bin/tsc"
  [ -x "$XP_GATE_TEST_TSC" ] || skip "repo tsc not installed; cannot type-check the fixture"
  export XP_GATE_TEST_TSC

  mkdir -p .git/hooks
  cp "$SOURCE_GITHOOKS/pre-commit" .git/hooks/pre-commit
  chmod +x .git/hooks/pre-commit
  cp "$SOURCE_GITHOOKS/adapter-common.sh" .git/hooks/adapter-common.sh 2>/dev/null || true
  # #596: ship hook-module-resolution.sh too. Without it the hook dies on its
  # first lines:
  #     FATAL: cannot load hook-module-resolution.sh (module resolution order is unavailable)
  # This went unnoticed because the assertion cases committed with `--no-verify`,
  # which skips the hook entirely (see the note above those cases).
  cp "$SOURCE_GITHOOKS/hook-module-resolution.sh" .git/hooks/hook-module-resolution.sh 2>/dev/null || true
  # The hook sources lib/typecheck.sh in G-LINT (#436): ship the whole lib/
  # directory, exactly like a real `xp-gate init` installation does.
  mkdir -p .git/hooks/lib
  cp -R "$SOURCE_GITHOOKS/lib/." .git/hooks/lib/ 2>/dev/null || true
  # #798: pre-commit is a preamble + driver call + epilogue; every gate body is
  # sourced from gate-entries/ through gate-driver.sh. Without these the copied
  # hook runs its preamble and never reaches G-LINT, so this suite would assert
  # against a hook that executed nothing.
  cp "$SOURCE_GITHOOKS/gate-driver.sh" .git/hooks/gate-driver.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-registry.sh" .git/hooks/gate-registry.sh 2>/dev/null || true
  cp -R "$SOURCE_GITHOOKS/gate-entries" .git/hooks/gate-entries 2>/dev/null || true
  # G-LINT routes through the language adapters; a real install ships them
  # alongside the hook.
  mkdir -p .git/hooks/adapters
  cp -R "$SOURCE_GITHOOKS/adapters/." .git/hooks/adapters/ 2>/dev/null || true

  mkdir -p web/src/modules/training backend
  cat > web/tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts"]
}
EOF
  cat > web/biome.json <<'EOF'
{
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "formatter": { "enabled": true }
}
EOF
  cat > web/package.json <<'EOF'
{ "name": "fixture-web", "private": true }
EOF
  cat > backend/main.py <<'EOF'
def main() -> None:
    print("hello from backend")
EOF
  echo "ignore: []" > .archlint.yaml
  echo "ignore: []" > web/.archlint.yaml
  mkdir -p .xp-gate && echo '{}' > .xp-gate/lint-baseline.json
  # #570: the TypeScript coverage arm now BLOCKS when coverage-summary.json is
  # absent, because "delete the report" was a way to switch the gate off. This
  # fixture is about G-LINT discovery, so it supplies a passing report instead of
  # testing the coverage gate by accident.
  mkdir -p coverage
  cat > coverage/coverage-summary.json <<'EOF'
{ "total": { "lines": { "pct": 97 } } }
EOF
  # The python arm only consults the coverage stub when a .coverage file exists,
  # and then blocks if no percentage comes back. Touch the data file so the stub
  # has something to report — again keeping the coverage gate out of the way.
  : > .coverage
  git add -A
  git commit -q --no-verify -m "init"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# ---------------------------------------------------------------------------
# AC-TDD-016-01: tsc runs against web/tsconfig.json instead of SKIPping
# ---------------------------------------------------------------------------

@test "multilang: G-LINT runs tsc from the web/ project directory" {
  echo "export const session = () => 1;" > web/src/modules/training/session.ts
  # Bare declarations rather than `import ... from 'vitest'`: the fixture's
  # node_modules holds the biome stub only, and an unresolved module is a type
  # error G-LINT blocks on before it reaches the checks under test.
  printf "declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void) => void;
describe('session', () => { it('runs', () => {}); });
" > web/src/modules/training/session.test.ts
  echo "def helper() -> int: return 1" > backend/helper.py
  git add -A

  run git commit -m "add files for tsc discovery"  # core.hooksPath pinned in setup
  echo "output: $output"
  [ "$status" -eq 0 ]
  [[ "$output" != *"tsconfig.json not found"* ]]
  # Scenario design (4.4): tsc/typecheck is a pre-push full check, not a commit
  # check. Run the pre-push tsc check on the committed change and assert the
  # subdir discovery: #470 discovers the TS project directory and cds into it,
  # so tsc is invoked from web/ (config auto-discovery).
  : > "$NPX_LOG"
  run env XP_GATE_ONLY_GATE=check:tsc "$XP_GATE_CLI" check --scenario pre-push .
  [[ "$output" == *"TypeScript project directory: ./web/"* ]]
  grep -qE 'pwd=[^]]*/web\] tsc' "$NPX_LOG"
}

# ---------------------------------------------------------------------------
# AC-TDD-016-02: Biome is discovered in web/ and its check runs
# ---------------------------------------------------------------------------

@test "multilang: G-LINT runs Biome against web/biome.json" {
  echo "export const session = () => 1;" > web/src/modules/training/session.ts
  # Bare declarations rather than `import ... from 'vitest'`: the fixture's
  # node_modules holds the biome stub only, and an unresolved module is a type
  # error G-LINT blocks on before it reaches the checks under test.
  printf "declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void) => void;
describe('session', () => { it('runs', () => {}); });
" > web/src/modules/training/session.test.ts
  echo "def helper() -> int: return 1" > backend/helper.py
  git add -A

  run git commit -m "add files for biome discovery"  # core.hooksPath pinned in setup
  echo "output: $output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Running Biome lint/format check"* ]]
  [[ "$output" == *"PASSED - Biome check"* ]]
  # Biome must be executed from the web/ project directory (config auto-discovery)
  grep -qE 'pwd=[^]]*web\] biome check --staged' "$NPX_LOG"
}

# ---------------------------------------------------------------------------
# AC-TDD-016-03: plain root project unchanged (regression guard)
# ---------------------------------------------------------------------------

@test "root-level TS project still runs tsc (no subdir)" {
  local FRESH
  FRESH=$(mktemp -d)
  git init -q -b test-branch "$FRESH"
  git -C "$FRESH" config user.email "test@test.com"
  git -C "$FRESH" config user.name "Test"

  mkdir -p "$FRESH/.git/hooks"
  cp "$SOURCE_GITHOOKS/pre-commit" "$FRESH/.git/hooks/pre-commit"
  chmod +x "$FRESH/.git/hooks/pre-commit"
  cp "$SOURCE_GITHOOKS/adapter-common.sh" "$FRESH/.git/hooks/adapter-common.sh" 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/hook-module-resolution.sh" "$FRESH/.git/hooks/hook-module-resolution.sh" 2>/dev/null || true
  mkdir -p "$FRESH/.git/hooks/lib"
  cp -R "$SOURCE_GITHOOKS/lib/." "$FRESH/.git/hooks/lib/" 2>/dev/null || true
  # #798: copying pre-commit alone installs an entry point with no gates to run
  # ("FATAL: could not load gate-driver.sh"). Copy the ordered chain with it.
  cp "$SOURCE_GITHOOKS/gate-driver.sh" "$FRESH/.git/hooks/gate-driver.sh" 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-registry.sh" "$FRESH/.git/hooks/gate-registry.sh" 2>/dev/null || true
  cp -R "$SOURCE_GITHOOKS/gate-entries" "$FRESH/.git/hooks/gate-entries" 2>/dev/null || true
  git -C "$FRESH" config core.hooksPath "$FRESH/.git/hooks"

  cat > "$FRESH/tsconfig.json" <<'EOF'
{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "module": "nodenext",
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
EOF
  echo '{ "name": "root-fixture", "private": true }' > "$FRESH/package.json"
  echo "ignore: []" > "$FRESH/.archlint.yaml"
  mkdir -p "$FRESH/.xp-gate" && echo '{}' > "$FRESH/.xp-gate/lint-baseline.json"
  mkdir -p "$FRESH/src"
  # The main fixture above already states its coverage (#570 makes a missing
  # coverage-summary.json a BLOCK, not a warning). This $FRESH repo had none, so
  # G-TEST/G-COVERAGE blocked before G-LINT's tsc discovery could be observed — the case
  # asserted tsc behaviour it never reached. Same artefact, same reason.
  mkdir -p "$FRESH/coverage"
  cat > "$FRESH/coverage/coverage-summary.json" <<'EOF'
{
  "total": {
    "lines":      { "pct": 90 },
    "statements": { "pct": 90 },
    "functions":  { "pct": 90 },
    "branches":   { "pct": 90 }
  }
}
EOF
  # vitest is resolvable through the node_modules link further down (#590). A
  # bare `test(...)` would be TS2593, and a declared-but-undefined `describe`
  # type-checks but throws when G-TEST/G-COVERAGE actually runs the file.
  echo "export const x = 1;" > "$FRESH/src/foo.ts"
  printf "import { describe, it } from 'vitest';
describe('foo', () => { it('runs', () => {}); });
" > "$FRESH/src/foo.test.ts"
  git -C "$FRESH" add .
  git -C "$FRESH" commit -q --no-verify -m "init"

  echo "export const bar = 2;" > "$FRESH/src/bar.ts"
  printf "import { describe, it } from 'vitest';
describe('bar', () => { it('runs', () => {}); });
" > "$FRESH/src/bar.test.ts"
  git -C "$FRESH" add src/bar.ts src/bar.test.ts

  # #590: link the repo's node_modules instead of installing — the tsc stub in
  # setup() delegates here, and `types: ["node"]` resolves @types/node through
  # it. Junction is the one unprivileged link type on Windows.
  ln -s "$SOURCE_GITHOOKS/../node_modules" "$FRESH/node_modules" 2>/dev/null || \
    node -e "require('fs').symlinkSync(process.argv[1], process.argv[2], 'junction')" \
      "$SOURCE_GITHOOKS/../node_modules" "$FRESH/node_modules" || {
      echo "could not link node_modules into $FRESH" >&2
      return 1
    }

  export NPX_LOG="$TEST_DIR/npx.log"
  export PATH="$TEST_DIR/bin:$PATH"
  : > "$NPX_LOG"
  run git -C "$FRESH" commit -m "add root ts file"
  echo "output: $output"
  [ "$status" -eq 0 ]
  : > "$NPX_LOG"
  run env XP_GATE_ONLY_GATE=check:tsc "$XP_GATE_CLI" check --scenario pre-push "$FRESH"
  [[ "$output" != *"TypeScript project directory"* ]]
  # Root project (TS_PROJECT_DIR="."): tsc runs at the repo root, cwd-relative,
  # without any --project flag or directory notice.
  # tsc was invoked. When the package manager is reachable, typecheck.sh passes
  # the repo's tsc through the stub (the log records it); when it is not, the
  # repo's own compiler is used directly because the fixture links node_modules.
  # Either way the header proves the root project was type-checked here.
  grep -q '] tsc' "$NPX_LOG" ||
    [[ "$output" == *"(Version 5.9.3)"* ]]

  # Unlink the junction, never delete through it: a recursive delete would walk
  # into the repo's own node_modules.
  node -e "try { require('fs').unlinkSync(process.argv[1]) } catch (e) {}" \
    "$FRESH/node_modules" 2>/dev/null || true
  rm -rf "$FRESH"
}
