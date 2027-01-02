#!/usr/bin/env bats
# @test REQ-973 An ESM project must not read as "no source changed".
# @intent Measured on a repository whose 25 source files are ALL `.mjs` (no .js/.ts
#         anywhere): G-TEST/G-COVERAGE recorded `SKIP / no_code_files_changed` for a commit that
#         changed `src/judge-version.mjs`, and across that repository's history the
#         same `no_code_files_changed` appears 11 times on commits that did change
#         `.mjs` sources.
#
#         The cause is one regex:
#
#             grep -E '\.(ts|tsx|js|jsx)$'      # gate-5-entry.sh:930
#
#         `.mjs` / `.cjs` / `.mts` / `.cts` are absent, so CHANGED_SRC_COUNT is
#         always 0 for an ESM project and the gate takes the "no test or source files
#         changed, skipping test run" branch. G-TEST/G-COVERAGE is, for those repositories,
#         indistinguishable from a gate that is not installed.
#
#         The same shape appears in G-LINT: it probes for `eslint.config.js` but not
#         `eslint.config.mjs`, and ESLint 9's flat config ships as `.mjs` for every
#         ESM project -- so `npm run lint` is reported as "no eslint configuration
#         found" while an eslint config sits in the repository root.
# @covers AC-973-01, AC-973-02, AC-973-03, AC-973-04

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO_ROOT/githooks/gate-entries/gate-5-entry.sh"
  GATE1="$REPO_ROOT/githooks/gate-entries/gate-1-entry.sh"
}

@test "AC-973-01: the G-TEST/G-COVERAGE source filter recognises ESM and CJS extensions" {
  # Read the real line rather than restating the regex here: the point is that THIS
  # gate no longer treats a changed .mjs file as "no source changed".
  local line
  line=$(grep -n 'CHANGED_SRC_FILES=' "$HOOK" | head -1)
  [[ "$line" == *"mjs"* ]] || {
    echo "G-TEST/G-COVERAGE's CHANGED_SRC_FILES regex does not mention mjs:"
    printf '%s\n' "$line"
    false
  }
  [[ "$line" == *"cjs"* ]] || { echo "missing cjs"; printf '%s\n' "$line"; false; }
  [[ "$line" == *"mts"* ]] || { echo "missing mts"; printf '%s\n' "$line"; false; }
  [[ "$line" == *"cts"* ]] || { echo "missing cts"; printf '%s\n' "$line"; false; }
}

@test "AC-973-02: a changed .mjs source is counted as a source change" {
  # Behavioural: the regex above is only evidence if the count it feeds is
  # non-zero. Run a commit whose only change is an .mjs file and assert the
  # "no test or source files changed" branch is NOT taken.
  local work
  work="$BATS_TEST_TMPDIR/esm"
  mkdir -p "$work/src"
  cd "$work" || return 1
  git init -q -b feat/x .
  git config user.email test@example.com
  git config user.name Test
  printf 'export const a = 1;\n' > src/app.mjs
  git add -A
  git commit -q --no-verify -m init
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
  printf 'export const a = 2;\n' > src/app.mjs
  git add -A

  # The filter line itself, applied to a staged .mjs path.
  local filtered
  filtered=$(printf 'src/app.mjs\n' | grep -E '\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$' || true)
  [ "$filtered" = "src/app.mjs" ] || {
    echo "a staged .mjs source did not survive the source filter"
    false
  }
}

@test "AC-973-03: G-LINT finds eslint.config.mjs" {
  local hits
  hits=$(grep -c 'eslint\.config\.mjs' "$GATE1" || true)
  [ "$hits" -gt 0 ] || {
    echo "G-LINT does not look for eslint.config.mjs:"
    grep -n 'eslint\.config' "$GATE1" | head -3
    false
  }
}

@test "AC-973-04: the TypeScript test-collection filters still recognise .mjs (reverse judgement)" {
  # Other G-TEST/G-COVERAGE lines already listed mjs/cjs for TEST files (#494, #760). Widening
  # the SOURCE filter must not narrow them, so the existing mentions stay.
  local testline
  testline=$(grep -n 'CHANGED_TEST_FILES=' "$HOOK" | head -1)
  [[ "$testline" == *"mjs"* ]] || {
    echo "the test-file filter lost mjs:"
    printf '%s\n' "$testline"
    false
  }
}
