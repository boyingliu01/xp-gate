#!/usr/bin/env bats
# Default orchestrator scenario path (S6 migration): the fixture copies the
# shared hook-orchestrator library and pins the checkout CLI so the hook runs
# through xp-gate check --scenario pre-push / pre-commit.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI

# @test REQ-TDD-004
# @intent Verify that CommonJS/ESM source files (.cjs/.mjs) are classified as source code by the pre-push walkthrough gate (G-WALKTHROUGH) and by the pre-commit G-TEST alignment annotation check, instead of falling through the documentation-only fast paths
# @covers AC-TDD-002-11
#
# Regression context: githooks/pre-push SOURCE_EXTENSIONS and githooks/pre-commit
# G-TEST alignment annotation regex enumerated .js but not .cjs/.mjs, so a push or commit
# carrying only CommonJS source (e.g. scripts/normalize-lock-registry.cjs) was
# classified as documentation-only and skipped review/annotation enforcement.
# Found on 2026-09-30 while pushing PR #441.
#
# Execution: these BATS suites are manual-only — no `bats` invocation exists in
# package.json or .github/workflows, so `npm test` (vitest) does not run them.
# Run: npx bats githooks/__tests__/gate-cjs-source-detection.test.bats
#
# Test matrix:
#   - Push containing only .cjs → NOT documentation-only (walkthrough path entered)
#   - Push containing only .mjs → NOT documentation-only
#   - Push containing only .md → still documentation-only (guard against over-broad regex)
#   - G-TEST alignment: @test REQ-BOGUS in a staged .test.cjs → BLOCK (regex now matches)
#   - G-TEST alignment: same fixture with .test.ts still BLOCKs (harness self-check)

# Resolve source repo
SOURCE_GITHOOKS="${XP_GATE_GITHOOKS:-$(cd "$BATS_TEST_DIRNAME/.." && pwd)}"

setup_push_fixture() {
  export TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q -b test-branch
  git config user.email "test@test.com"
  git config user.name "Test"
  git config core.hooksPath .git/hooks

  # Isolate HOME/XDG_CONFIG_HOME (#636). G-WALKTHROUGH now falls back to the
  # machine-wide ~/.config/xp-gate/.delphi-config.json when the fixture has no
  # project config, so without this the evidence below (models model-a/b/c) is
  # validated against whatever seats the developer happens to have installed —
  # passing or failing by machine rather than by behaviour. The project config
  # written further down names these same models, so the fixture is self-contained.
  export HOME="$TEST_DIR/home"
  export USERPROFILE="$TEST_DIR/home"
  unset XDG_CONFIG_HOME
  mkdir -p "$HOME"

  mkdir -p .git/hooks
  cp "$SOURCE_GITHOOKS/pre-push" .git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  mkdir -p .git/hooks/lib
  # The whole lib/ tree, not one file. pre-push sources helpers by name:
  # G-COVERAGE needs gate-status.sh and stage-split.sh (pre-push:1673) and the
  # M-journal needs prepush-score.py. With only validate-code-walkthrough.cjs
  # present, both Gate-MW cases died at
  #   ❌ BLOCKED - G-COVERAGE: githooks/lib/gate-status.sh is missing from this install
  #   ❌ G-MUTATION journal: prepush-score.py not found
  # BEFORE reaching the classification they claim to test -- and because
  # pre-push still exited 0 there, the failure looked like a wrong verdict.
  #
  # Copied by name (not `cp -R`, not silenced): a file renamed upstream must
  # break this fixture loudly rather than silently shrink it.
  for _lib in validate-code-walkthrough.cjs hook-orchestrator.sh gate-status.sh stage-split.sh prepush-score.py; do
    cp "$SOURCE_GITHOOKS/lib/$_lib" ".git/hooks/lib/$_lib"
  done
  unset _lib
  cp "$SOURCE_GITHOOKS/adapter-common.sh" .git/hooks/adapter-common.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/hook-module-resolution.sh" .git/hooks/hook-module-resolution.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-driver.sh" .git/hooks/gate-driver.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-registry.sh" .git/hooks/gate-registry.sh 2>/dev/null || true
  cp -R "$SOURCE_GITHOOKS/gate-entries" .git/hooks/gate-entries 2>/dev/null || true

  # The seats the evidence below claims. Declaring them here keeps the fixture
  # independent of any machine-wide config (#636).
  cat > .delphi-config.json << 'CFG'
{
  "active_profile": "fixture",
  "profiles": {
    "fixture": {
      "experts": {
        "architecture": { "provider": "fixture", "model": "model-a" },
        "technical": { "provider": "fixture", "model": "model-b" },
        "security": { "provider": "fixture", "model": "model-c" }
      }
    }
  }
}
CFG

  echo "init" > README.md
  git add . && git commit --no-verify -q -m "init"
  INIT_SHA="$(git rev-parse HEAD)"
}

# Commit the pushed payload, then simulate pre-push stdin for an existing branch
run_pre_push_with_files() {
  local head_sha
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "fixture source" > "$1"
  git add -- "$1"
  git commit --no-verify -q -m "payload"
  head_sha="$(git rev-parse HEAD)"

  # Valid walkthrough evidence so the hook, once it stops classifying the push
  # as documentation-only, reaches the validator and proceeds rather than
  # failing for an unrelated reason. timestamp and expires share one base: the
  # validator requires the gap to be exactly one hour (#497).
  evidence_base="$(date -u +%s)"
  cat > .code-walkthrough-result.json << EOF
{
  "mode": "code-walkthrough",
  "commit": "$head_sha",
  "verdict": "APPROVED",
  "timestamp": "$(date -u -d "@$((evidence_base - 60))" +%Y-%m-%dT%H:%M:%SZ)",
  "expires": "$(date -u -d "@$((evidence_base - 60 + 3600))" +%Y-%m-%dT%H:%M:%SZ)",
  "branch": "test-branch",
  "consensus_ratio": 0.95,
  "experts": [
    {"role":"architecture","verdict":"APPROVED","result_type":"delphi_expert_result","requested_model":"model-a","resolved_model":"model-a","channel":"external"},
    {"role":"technical","verdict":"APPROVED","result_type":"delphi_expert_result","requested_model":"model-b","resolved_model":"provider-model-b","channel":"external"},
    {"role":"security","verdict":"APPROVED","result_type":"delphi_expert_result","requested_model":"model-c","resolved_model":"model-c","channel":"external"}
  ]
}
EOF
  # G-COVERAGE runs the full instrumented suite against an 80% coverage floor before
  # it will let a source push through. This fixture has no test runner, so
  # `xp_gate_run_full_suite_with_coverage` returns "" -- fail-closed by design --
  # and G-COVERAGE blocked both Gate-MW cases for a reason that has nothing to do
  # with the classification they assert on.
  #
  # Supplying the artefact is the honest fix: that helper reads
  # `coverage/coverage-summary.json` (the same file a real run writes) and G-COVERAGE
  # then evaluates a real number through its real verdict path. Lowering
  # COVERAGE_THRESHOLD was tried first and did NOT work -- pre-push reads the
  # variable into a local, so an exported floor never reaches the comparison.
  mkdir -p coverage
  printf '{"total":{"lines":{"pct":95},"statements":{"pct":95},"functions":{"pct":95},"branches":{"pct":95}}}
' \
    > coverage/coverage-summary.json
  run bash -c "echo 'refs/heads/test-branch $head_sha refs/heads/test-branch $INIT_SHA' | .git/hooks/pre-push origin https://example.com"
}

setup_commit_fixture() {
  export TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q -b test-branch
  git config user.email "test@test.com"
  git config user.name "Test"
  git config core.hooksPath .git/hooks

  mkdir -p "$TEST_DIR/bin"
  cat > "$TEST_DIR/bin/jscpd" << 'MOCK'
#!/bin/bash
echo '{"duplicates":[]}'
exit 0
MOCK
  chmod +x "$TEST_DIR/bin/jscpd"
  export PATH="$TEST_DIR/bin:$PATH"

  mkdir -p .git/hooks
  # THE HOOK UNDER TEST. Without this line `.git/hooks/pre-push` does not exist,
  # and `bash .git/hooks/pre-push` silently falls through to whatever the
  # machine has installed -- so both Gate-MW cases were reading a DIFFERENT
  # pre-push than the one in this repo, and failing on a global install whose
  # lib/ predates gate-status.sh. Measured 2026-12-09: the fixture was clean,
  # the classification under test was correct, and the two cases were red for a
  # file that was never copied.
  cp "$SOURCE_GITHOOKS/pre-push" .git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  cp "$SOURCE_GITHOOKS/pre-commit" .git/hooks/pre-commit
  chmod +x .git/hooks/pre-commit
  cp "$SOURCE_GITHOOKS/adapter-common.sh" .git/hooks/adapter-common.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/hook-module-resolution.sh" .git/hooks/hook-module-resolution.sh 2>/dev/null || true
  mkdir -p .git/hooks/lib
  # The ENTIRE lib/ tree: pre-commit sources ten helpers from it (#599). With
  # only now-ms.sh copied, the hook died before reaching G-TEST alignment:
  #     FATAL: cannot load .../lib/audit-sanitize.sh (missing)
  # which surfaced as `[[ "$output" =~ "G-TEST alignment" ]]` failing — the gate looked
  # broken when the fixture simply could not start the hook.
  cp -R "$SOURCE_GITHOOKS/lib/." .git/hooks/lib/ 2>/dev/null || true
  # G-COVERAGE sources gate-status.sh and stage-split.sh by name (pre-push:1673),
  # and the pre-push journal needs prepush-score.py. The bulk `cp -R` above ends
  # in `|| true`, so anything it failed to place produced no error -- it surfaced
  # 200 lines later as
  #   ❌ BLOCKED - G-COVERAGE: githooks/lib/gate-status.sh is missing from this install
  #   ❌ G-MUTATION journal: prepush-score.py not found
  # and the two Gate-MW cases died before reaching the classification they claim
  # to test. Copied by name WITHOUT silencing, so a future rename fails here
  # instead of inside an unrelated assertion.
  cp "$SOURCE_GITHOOKS/lib/gate-status.sh" .git/hooks/lib/gate-status.sh
  cp "$SOURCE_GITHOOKS/lib/stage-split.sh" .git/hooks/lib/stage-split.sh
  cp "$SOURCE_GITHOOKS/lib/prepush-score.py" .git/hooks/lib/prepush-score.py
  mkdir -p .git/hooks/adapters
  cp -R "$SOURCE_GITHOOKS/adapters/." .git/hooks/adapters/ 2>/dev/null || true
  # #798: pre-commit is an entry point now; every gate body -- G-TEST alignment included --
  # is sourced from gate-entries/ through gate-driver.sh. Without these the copied
  # hook runs its preamble and never reaches any gate, so the G-TEST alignment assertions
  # below would be inspecting a hook that executed nothing.
  cp "$SOURCE_GITHOOKS/gate-driver.sh" .git/hooks/gate-driver.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-registry.sh" .git/hooks/gate-registry.sh 2>/dev/null || true
  cp -R "$SOURCE_GITHOOKS/gate-entries" .git/hooks/gate-entries 2>/dev/null || true

  # Docs/config only: the setup commit must not look like a code change, otherwise
  # G-TEST/G-COVERAGE resolves vitest from the ambient PATH and blocks the fixture itself.
  echo "init" > README.md
  echo "ignore: []" > .archlint.yaml
  # #599: a project marker, or `detect_project_lang` reports an unknown language
  # and the hook takes the documentation-only path:
  #     if [ "$PROJECT_LANG" = "documentation-only" ] || [ "$DOCS_ONLY_COMMIT" = true ]; then
  # That guard wraps ALL of G-TEST/G-COVERAGE, including G-TEST alignment, so the annotation check
  # never ran and these cases failed on a hook that was behaving correctly.
  # tsconfig.json is the TypeScript marker the G-TEST alignment fixtures need.
  printf '{\n  "compilerOptions": { "strict": true, "noEmit": true }\n}\n' > tsconfig.json
  git add . && git commit --no-verify -q -m "init"

  # Fresh req-ids list so G-TEST alignment runs (specification.yaml absent → not stale)
  mkdir -p .sprint-state/phase-outputs
  echo '["REQ-001"]' > .sprint-state/phase-outputs/req-ids.json
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# Exercise G-TEST alignment itself. Running the whole hook let earlier gates reject the
# fixture before the annotation check, which made these regressions unobservable.
run_gate5c_alignment() {
  local changed="$1"
  run bash -c '
    cd "$1" || exit 1
    CHANGED_FILES="$2"
    source "$3/lib/gate-5c-alignment.sh"
    gate_5c_alignment
  ' _ "$TEST_DIR" "$changed" "$SOURCE_GITHOOKS"
}

# ── G-WALKTHROUGH: .cjs/.mjs are source, not documentation ─────────────────

@test "push containing only .cjs is NOT classified as documentation-only" {
  setup_push_fixture
  run_pre_push_with_files "scripts/tool.cjs"

  [[ ! "$output" =~ "Documentation-only push" ]]
  # Scenario path: the MW verdict row replaces the legacy closing banner line.
  [[ "$output" =~ "gate G-WALKTHROUGH = PASS" ]]
}

@test "push containing only .mjs is NOT classified as documentation-only" {
  setup_push_fixture
  run_pre_push_with_files "src/entry.mjs"

  [[ ! "$output" =~ "Documentation-only push" ]]
  # Scenario path: the MW verdict row replaces the legacy closing banner line.
  [[ "$output" =~ "gate G-WALKTHROUGH = PASS" ]]
}

@test "push containing only .md is still classified as documentation-only" {
  setup_push_fixture
  run_pre_push_with_files "docs/notes.md"

  # The scenario path reports each gate's verdict explicitly; a docs-only push
  # must mark the code-dependent gates SKIP with a reason, never PASS.
  [[ "$output" =~ "gate G-MUTATION = SKIP (docs_only_change)" ]]
  [[ "$output" =~ "gate G-WALKTHROUGH = SKIP (docs_only_change)" ]]
}

# ── G-TEST alignment: annotation regex covers .test.cjs ───────────────────────

@test "G-TEST alignment blocks @test REQ-BOGUS inside a staged .test.cjs" {
  setup_commit_fixture
  mkdir -p scripts
  printf '/**\n * @test REQ-BOGUS\n */\nconst { test } = require("node:test");\ntest("t", () => {});\n' > scripts/tool.test.cjs
  git add scripts/tool.test.cjs

  run_gate5c_alignment "scripts/tool.test.cjs"
  [ "$status" -ne 0 ]
  [[ "$output" =~ "G-TEST alignment" ]]
  [[ "$output" =~ "REQ ID not found" ]]
}

@test "G-TEST alignment harness self-check: .test.ts with REQ-BOGUS still blocks" {
  setup_commit_fixture
  mkdir -p src
  printf '/**\n * @test REQ-BOGUS\n */\nexport const t = () => {};\n' > src/tool.test.ts
  git add src/tool.test.ts

  run_gate5c_alignment "src/tool.test.ts"
  [ "$status" -ne 0 ]
  [[ "$output" =~ "G-TEST alignment" ]]
  [[ "$output" =~ "REQ ID not found" ]]
}
