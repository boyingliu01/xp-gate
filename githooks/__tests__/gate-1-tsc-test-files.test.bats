#!/usr/bin/env bats

# ============================================================================
# Issue #293: Gate 1/Typescript adapter — tsc must also check test files
# 
# Verifies that run_static_analysis() in the typescript adapter detects
# type errors in test files even when tsconfig.json excludes __tests__/.
# ============================================================================

setup() {
  TEST_DIR=$(mktemp -d)
  # Absolute path to the repo's own node_modules, resolved BEFORE cd into the
  # temp dir (#590). No `head` here — githooks/ is intentionally head-free
  # (Windows Git Bash compat, v0.9.2).
  REPO_NODE_MODULES="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)/node_modules"
  cd "$TEST_DIR"
  
  # Init a minimal project with tsconfig that excludes test files
  mkdir -p src src/__tests__
  
  cat > package.json <<'EOF'
{"name":"test","version":"1.0.0"}
EOF
  
  # tsconfig.json that excludes test files (common pattern)
  cat > tsconfig.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*"],
  "exclude": ["src/**/__tests__/**", "src/**/*.test.ts", "src/**/*.spec.ts"]
}
EOF
  
  # Production file (type-correct)
  cat > src/index.ts <<'EOF'
export interface State {
  name: string;
  count: number;
}
export const getState = (): State => ({ name: "test", count: 1 });
EOF

  # Test file with type error (missing 'count' field — undetectable if excluded)
  cat > src/__tests__/index.test.ts <<'EOF'
import { describe, it, expect } from "vitest";
import { getState } from "../index";

describe("State", () => {
  it("should have correct shape", () => {
    const state = getState();
    // This should be a type error: name is a string, not a number
    // @ts-expect-error — intentional type mismatch for testing
    const _check: { name: string; count: number } = { name: "ok", count: 1 };
    expect(state.count).toBe(1);
  });
});
EOF

  # Also create a test file with an actual type error: calling getState().missingField
  cat > src/__tests__/state.test.ts <<'EOF'
import { describe, it, expect } from "vitest";
import { State } from "../index";

describe("State type", () => {
  it("should have required fields", () => {
    const s: State = { name: "test", count: 42 };
    expect(s.name).toBe("test");
  });

  it("should reject missing fields at type level", () => {
    // This assignment should fail type check if tests are included
    // (State requires 'count' but this only provides 'name')
    // @ts-expect-error — deliberate type error for test detection
    const _bad: State = { name: "test" };
    // The point is: this test file SHOULD be type-checked by the hook
  });
});
EOF

  # #590: link the REPO's node_modules into the fixture instead of running
  # `npm install typescript vitest @types/node` here.
  #
  # The install made this suite depend on network access, so it failed in CI with
  #   `npm install --silent typescript vitest @types/node 2>/dev/null' failed
  # for all three cases. It was also doing real work on every run: three
  # downloads per invocation in a suite that otherwise only reads files. The repo
  # already has these three packages installed for its own build, so pointing the
  # fixture at them tests the same thing (`npx tsc` resolves, the adapter's
  # tsconfig logic runs) with no network and no drift between what the test
  # installs and what the project pins.
  #
  # `fs.symlinkSync(..., 'junction')` via node, not `ln -s`: junction is the one
  # link type that works unprivileged on Windows. Same approach as
  # scripts/__tests__/coverage-threshold-enforced.test.ts.
  ln -s "$REPO_NODE_MODULES" node_modules 2>/dev/null || \
    node -e "require('fs').symlinkSync(process.argv[1], 'node_modules', 'junction')" "$REPO_NODE_MODULES" || {
      echo "could not link node_modules from $REPO_NODE_MODULES" >&2
      return 1
    }

  git init -q
  git config user.email "test@test.com"
  git config user.name "Test"
  git add -A
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  # #590: the fixture links the repo's node_modules. Remove the LINK, never the
  # tree behind it — a recursive delete through a directory link can walk into
  # the repo's own node_modules and destroy it.
  #
  # Use node's unlinkSync, not `rm -f`: measured on Git Bash, `rm -f` on a
  # directory junction fails with "Is a directory", leaving the link in place.
  # scripts/__tests__/coverage-threshold-enforced.test.ts uses unlinkSync for
  # the same reason.
  if [ -e "$TEST_DIR/node_modules" ] || [ -L "$TEST_DIR/node_modules" ]; then
    node -e "try { require('fs').unlinkSync(process.argv[1]) } catch (e) {}" \
      "$TEST_DIR/node_modules" 2>/dev/null || true
  fi
  rm -rf "$TEST_DIR"
}

# ============================================================================
# Test: run_static_analysis must flag test-file type errors
#
# The typescript adapter's run_static_analysis() should:
# 1. Run tsc --noEmit on tsconfig.json (existing behavior)
# 2. ALSO run tsc --noEmit with a temp tsconfig that includes test files
# 3. OR detect tsconfig.tests.json / tsconfig.test.json and run that too
# ============================================================================

@test "tsc type-checks test files when tsconfig excludes __tests__" {
  # First verify the current behavior: tsc on tsconfig.json alone does NOT see test files
  run npx tsc --noEmit --skipLibCheck 2>&1
  echo "tsc on tsconfig.json: $output"
  [ "$status" -eq 0 ]

  # Now verify that a tsc run including test files WOULD see them
  # Simulate what our hook should do: use a temp tsconfig that includes tests
  cat > tsconfig.withtests.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*"]
}
EOF
  
  run npx tsc --noEmit --project tsconfig.withtests.json --skipLibCheck 2>&1
  echo "tsc with tests included: $output"
  # Should fail because test files have a deliberate type error pattern
  [ "$status" -ne 0 ]
}

@test "run_static_analysis detects tsconfig excludes test files" {
  source "$BATS_TEST_DIRNAME/../adapters/typescript.sh"

  # Run the static analysis
  run run_static_analysis 2>&1
  echo "run_static_analysis output: $output"

  # Must check test files as well (should find errors and block)
  # The function should either:
  # 1. Run a second tsc for test files, OR
  # 2. Generate a temp tsconfig that includes tests
  # In either case, the exit code should be non-zero (type errors found)
  [ "$status" -ne 0 ]

  # #590: anchor on the DELIBERATE type error in the test file, not on the word
  # "test". The old assertion was
  #     [[ "$output" =~ "test file" ]] || [[ "$output" =~ "test" ]]
  # and the word "test" appears in every branch of the adapter's own prose
  # ("Checking test files", "Your project's tsconfig.json excludes test files"),
  # so it passed as soon as the gate blocked for ANY reason. Measured: with the
  # fixture's node_modules link removed entirely — no tsc, no vitest — this test
  # still went green, because TS5010 (the recursive-wildcard spec error in the
  # generated temp tsconfig) blocks on its own. The test would not have noticed
  # if test-file checking were deleted altogether.
  #
  # The fixture's `src/__tests__/index.test.ts` carries a real type error: an
  # UNUSED `@ts-expect-error` directive (TS2578). Only a run that actually
  # compiles that file can produce it, so requiring it proves the check happened.
  [[ "$output" == *"TS2578"* ]] || [[ "$output" == *"index.test.ts"* ]] || {
    echo "the reported error does not mention the test file or its deliberate type error:"
    echo "$output"
    return 1
  }
}

@test "adapter checks for tsconfig.tests.json as alternative" {
  # Create a dedicated tsconfig.tests.json (some projects use this pattern)
  cat > tsconfig.tests.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/__tests__/**", "src/**/*.test.ts", "src/**/*.spec.ts"]
}
EOF
  
  source "$BATS_TEST_DIRNAME/../adapters/typescript.sh"
  run run_static_analysis 2>&1
  echo "run_static_analysis with tsconfig.tests.json: $output"

  # Should detect and use tsconfig.tests.json to check test files
  [ "$status" -ne 0 ]

  # #590: must go through tsconfig.tests.json specifically — that file name IS
  # the subject of this test. The old `[[ "$output" =~ "test" ]]` matched the
  # adapter's boilerplate ("Checking test files ...") whichever config it used,
  # so it could not tell the two paths apart.
  [[ "$output" == *"tsconfig.tests.json"* ]] || {
    echo "the adapter did not route through tsconfig.tests.json:"
    echo "$output"
    return 1
  }
}

# ============================================================================
# The temporary tsconfig this pass generates must be a VALID tsconfig.
#
# `exclude` and `include` do not accept the same globs: TypeScript allows a
# trailing `**` in `exclude` but rejects it in `include` (TS5010, "File
# specification cannot end in a recursive directory wildcard"). The pass copied
# the project's `exclude` patterns -- `src/**/__tests__/**` is the common shape --
# straight into `include`, so the generated config was ALWAYS invalid and tsc
# aborted before checking a single file.
#
# The result was the exact defect this repository exists to remove: a checker
# that could not run, reported as "your code has type errors". Measured on a
# project whose every file type-checks cleanly:
#
#   .wt.json(7,5): error TS5010 ... 'src/**/__tests__/**'
#   ❌ BLOCKED - TYPE ERRORS in test files
#
# So the fix has two obligations, and the second is the one that matters: the
# config must be valid, AND the pass must still catch a real test-file error.
# A test asserting only "exit 0 on a clean tree" would go green on a pass that
# silently checks nothing.
# ============================================================================

@test "generated test tsconfig is valid and still reports real test-file errors" {
  # Project whose production code is type-clean and whose test file is NOT.
  # The only way out of this test is a valid config that actually checks tests.
  cat > tsconfig.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*"],
  "exclude": ["src/**/__tests__/**", "src/**/*.test.ts", "src/**/*.spec.ts"]
}
EOF


  # Isolate from setup()'s fixtures: this test asserts on WHICH file the compiler
  # reports, so an inherited test file with its own type error would satisfy the
  # assertion for the wrong reason.
  rm -rf src/__tests__ && mkdir -p src/__tests__
  cat > src/index.ts <<'EOF'
export const n: number = 1;
EOF

  cat > src/__tests__/index.test.ts <<'EOF'
import { n } from "../index";
export const wrong: string = n;
EOF

  # Reproduce the pass's own temp-config construction, then assert on the
  # compiler's answer rather than on which branch produced it.
  node -e "
    const cfg = JSON.parse(require('fs').readFileSync('tsconfig.json','utf8'));
    delete cfg.exclude;
    cfg.include = cfg.include || ['src/**/*'];
    cfg.include.push('src/**/__tests__/*','src/**/*.test.ts','src/**/*.spec.ts');
    require('fs').writeFileSync('.wt.json', JSON.stringify(cfg, null, 2));
  "

  run node "$REPO_NODE_MODULES/typescript/bin/tsc" --noEmit --project .wt.json --skipLibCheck
  echo "$output"

  # No TS5010/TS5xxx config complaint: the config itself must be usable.
  [[ "$output" != *"TS5010"* ]] || {
    echo "the generated tsconfig is invalid — tsc aborted before checking:"; echo "$output"; return 1;
  }
  # And it must still see the test file, or the pass is green by not looking.
  [[ "$output" == *"index.test.ts"* ]] || {
    echo "the generated tsconfig did not include the test file — nothing was checked:"; echo "$output"; return 1;
  }
  [ "$status" -ne 0 ]
}

@test "a clean project passes the generated test tsconfig" {
  # Anti-over-reach counterpart: the valid config must not invent findings.
  # setup() seeds this fixture with test files that reference symbols this test's
  # src/index.ts does not export, so clear them first -- otherwise the assertion
  # measures leftover fixtures instead of the config under test.
  rm -rf src/__tests__ && mkdir -p src/__tests__
  cat > src/index.ts <<'EOF'
export const n: number = 1;
EOF
  cat > src/__tests__/index.test.ts <<'EOF'
import { n } from "../index";
export const ok: number = n;
EOF

  node -e "
    const cfg = JSON.parse(require('fs').readFileSync('tsconfig.json','utf8'));
    delete cfg.exclude;
    cfg.include = cfg.include || ['src/**/*'];
    cfg.include.push('src/**/__tests__/*','src/**/*.test.ts','src/**/*.spec.ts');
    require('fs').writeFileSync('.wt.json', JSON.stringify(cfg, null, 2));
  "

  run node "$REPO_NODE_MODULES/typescript/bin/tsc" --noEmit --project .wt.json --skipLibCheck
  echo "$output"
  [ "$status" -eq 0 ]
}

# ============================================================================
# _tsconfig_covers_test_files must answer for the RIGHT REASON under pipefail.
#
# pre-commit sets `set -o pipefail` (hooks/pre-commit). The probe was
#     tsc --showConfig | awk '... exit ...' | grep -qE '...'
# `grep -q` exits on the FIRST match and closes the pipe; awk is still writing,
# takes SIGPIPE, and pipefail reports 141. run_test_file_pass reads any
# non-zero status as "tests NOT covered", so the redundant temp pass runs,
# DELETES the project's `exclude`, and compiles generated copies the project
# deliberately excludes. Measured 2026-12-17 on this repository: every commit
# touching a TS/JS file was blocked with type errors that existed only in the
# generated src/npm-package/plugins/dsh/ mirror (which has no node_modules),
# while the project's own typecheck was green -- a probe failing for a reason
# unrelated to what it claims, the failure family this repo catalogues.
#
# The fixture generates enough files that awk is still writing when grep -q
# finds its match (the test file sorts first, so the match is early). With a
# two-file config the race can pass by luck -- which is exactly how a probe
# like this stays broken.
# ============================================================================

@test "_tsconfig_covers_test_files answers 0 under pipefail when the config covers tests" {
  # Covered direction: the tsconfig includes its test files, excludes nothing.
  cat > tsconfig.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*"]
}
EOF
  # Fixture mechanics (the header above carries the why): 2000 long-named
  # files push showConfig past the 64 KiB pipe buffer, so awk BLOCKS
  # mid-write when grep -q exits on the early match and the blocked write
  # takes SIGPIPE -- deterministic 141. A small config instead lets awk dump
  # everything into the buffer and exit 0 before grep closes (measured: 400
  # short files answered 0 and this test went green for the wrong reason --
  # the false-pass it exists to prevent).
  # Everything this case creates lives under $TEST_DIR (setup's mktemp -d,
  # also this test's cwd); the suite-level teardown() runs `rm -rf "$TEST_DIR"`
  # after EVERY test, so the 2000 files never outlive this case (walkthrough
  # R2-C4 asked for that correlation explicitly).
  mkdir -p src/zzz-generation-directory
  local i=0
  while [ "$i" -lt 2000 ]; do
    printf 'export const value%04d: number = %d;\n' "$i" "$i" \
      > "src/zzz-generation-directory/module-with-a-long-name-$i.ts"
    i=$((i + 1))
  done
  # Directly in src/ so it sorts BEFORE zzz-generation-directory/: grep -q
  # must find its match while awk still has hundreds of lines to write, or
  # the race passes by luck again.
  cat > src/aaa.test.ts <<'EOF'
export const ok: number = 1;
EOF

  # Pin the ordering the determinism rests on (#983 R4-FC-09): the first
  # *.test.ts entry must sit within the first three entries of showConfig's
  # files array — only an EARLY match makes grep -q close the pipe while awk
  # still has hundreds of lines to write (the SIGPIPE this case depends on).
  # A locale/filesystem sort change that pushes the match late would flip the
  # deterministic 141 back into the lucky pass documented above, and this
  # assertion turns that into red instead. (The awk below stops after the
  # first match — that is THIS probe counting one position, not the production
  # pipeline under test; #983 R5-MN-03.)
  local cfg ordinal
  cfg=$(node "$REPO_NODE_MODULES/typescript/bin/tsc" --showConfig 2>/dev/null)
  ordinal=$(printf '%s\n' "$cfg" | awk '
    /^[[:space:]]*"files":/ { inf = 1; next }
    inf && /\]/ { inf = 0 }
    inf && /\.test\.ts"/ { n++; print n; found = 1; exit }
    inf && /^[[:space:]]*"/ { n++ }
    END { if (!found) print -1 }')
  echo "first *.test.ts ordinal in files array: $ordinal"
  [ "$ordinal" -ge 1 ] && [ "$ordinal" -le 3 ]

  run bash -c 'set -o pipefail; source "$1"; _tsconfig_covers_test_files' \
    _ "$BATS_TEST_DIRNAME/../lib/typecheck.sh"
  echo "covers(covered) status=$status output=$output"
  [ "$status" -eq 0 ]

  # Safe direction, same run: a config that EXCLUDES its tests must still
  # answer non-zero, so the fix cannot "pass" by always returning 0.
  cat > tsconfig.json <<'EOF'
{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*"],
  "exclude": ["src/**/__tests__/**", "src/**/*.test.ts"]
}
EOF
  run bash -c 'set -o pipefail; source "$1"; _tsconfig_covers_test_files' \
    _ "$BATS_TEST_DIRNAME/../lib/typecheck.sh"
  echo "covers(excluded) status=$status output=$output"
  [ "$status" -ne 0 ]

  # Safe direction, part 2: a tsc that cannot even read the config must also
  # answer non-zero (NOT covered -> the extra pass still runs), never 0 by
  # accident of a captured error string (walkthrough FC-07).
  echo '{ not valid json' > tsconfig.json
  run bash -c 'set -o pipefail; source "$1"; _tsconfig_covers_test_files' \
    _ "$BATS_TEST_DIRNAME/../lib/typecheck.sh"
  echo "covers(tsc-failure) status=$status output=$output"
  [ "$status" -ne 0 ]
}
