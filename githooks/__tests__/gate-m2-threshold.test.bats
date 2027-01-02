#!/usr/bin/env bats
# Default orchestrator scenario path (S6 migration): the fixture copies the
# shared hook-orchestrator library and pins the checkout's CLI, so pre-push runs
# through `xp-gate check --scenario pre-push` (the gate ML body is the same).
# Do not set XP_GATE_SCENARIO_HOOK=0 — the legacy chain is being removed.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI

# @test REQ-TDD-004
# @intent Verify G-MUTATION2 threshold adjustment behavior
# @covers AC-TDD-002-01 through AC-TDD-002-10
#
# Test matrix:
#   - Mock density 29% → PASS (below 30% threshold)
#   - Mock density 35% without annotation → WARNING (Phase 1)
#   - Mock density 35% with @mock-justified → PASS
#   - Mock density 55% without annotation → WARNING (Phase 1)
#   - .mockpolicyrc custom threshold 40% → uses 40%
#   - No test files in push → SKIPPED
#   - @mock-justified with short reason (< 10 chars) → WARNING
#   - Mock density exactly at threshold (30%) → PASS
#   - Multiple test files, one over threshold → WARNING for that file
#   - Phase 1 mode — no blocking even at high density

# Resolve source repo
SOURCE_GITHOOKS="${XP_GATE_GITHOOKS:-$(cd "$BATS_TEST_DIRNAME/.." && pwd)}"

setup() {
  export TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q -b test-branch
  git config user.email "test@test.com"
  git config user.name "Test"
  git config core.hooksPath .git/hooks

  # Isolate HOME/XDG_CONFIG_HOME (#636). G-WALKTHROUGH falls back to the machine-wide
  # ~/.config/xp-gate/.delphi-config.json when the fixture has no project config,
  # so the model-a/b/c evidence built below would otherwise be checked against
  # whatever seats the developer has installed — the suite would pass or fail by
  # machine. The project config further down names those same models.
  export HOME="$TEST_DIR/home"
  export USERPROFILE="$TEST_DIR/home"
  unset XDG_CONFIG_HOME
  mkdir -p "$HOME"

  # Create mock jscpd so G-DUPLICATE doesn't block on missing tool
  mkdir -p "$TEST_DIR/bin"
  cat > "$TEST_DIR/bin/jscpd" << 'MOCK'
#!/bin/bash
echo '{"duplicates":[]}'
exit 0
MOCK
  chmod +x "$TEST_DIR/bin/jscpd"
  export PATH="$TEST_DIR/bin:$PATH"

  # Copy pre-push hook
  mkdir -p .git/hooks
  cp "$SOURCE_GITHOOKS/pre-push" .git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  mkdir -p .git/hooks/lib
  cp "$SOURCE_GITHOOKS/lib/validate-code-walkthrough.cjs" .git/hooks/lib/validate-code-walkthrough.cjs
  # The shared scenario startup: pre-push now fails closed without it (the
  # legacy opt-out stays available only when the library can be sourced).
  cp "$SOURCE_GITHOOKS/lib/hook-orchestrator.sh" .git/hooks/lib/hook-orchestrator.sh
  # Scenario startup needs the registry (GATE_MANIFEST_SHA256) and the gate entries.
  cp "$SOURCE_GITHOOKS/gate-registry.sh" .git/hooks/gate-registry.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/gate-driver.sh" .git/hooks/gate-driver.sh 2>/dev/null || true
  cp -R "$SOURCE_GITHOOKS/gate-entries" .git/hooks/gate-entries 2>/dev/null || true
  # #569/#580: the pre-push journal needs the scorer, and its absence is
  # fail-CLOSED (pre-push `return 1`). Without this copy every case in THIS file
  # hit "❌ G-MUTATION journal: prepush-score.py not found" — and because pre-push
  # still exits 0 there, every assertion passed while the journal had produced
  # nothing. Measured without the copy: the failure text appears and
  # `status -eq 0` still holds, so the suite reported coverage it did not have.
  cp "$SOURCE_GITHOOKS/lib/prepush-score.py" .git/hooks/lib/prepush-score.py 2>/dev/null || true
  # G-COVERAGE sources these two before it runs the suite (pre-push:1673). Without
  # them EVERY case in this file died at "githooks/lib/gate-status.sh is missing
  # from this install" -- before reaching the mock-density decision under test.
  # Measured 2026-12-09 on main: all 9 cases red for this reason, none for the
  # behaviour they claim to check. The copies are silent-failure-prone on the
  # same pattern as the line above, so each is asserted.
  cp "$SOURCE_GITHOOKS/lib/gate-status.sh" .git/hooks/lib/gate-status.sh
  cp "$SOURCE_GITHOOKS/lib/stage-split.sh" .git/hooks/lib/stage-split.sh
  # stage-split.sh runs the suite through `xp_gate_without_git_context` (#949), a
  # helper that lives in lib/git-context.sh and is sourced lazily when absent.
  # Without the copy the lazily-sourced function is undefined, `npm run test:coverage`
  # returns 127, and G-COVERAGE reports "full suite failed" for a suite that measured
  # 100%. Measured: all 9 cases red with the helper missing, 100% coverage restored
  # by this one copy.
  cp "$SOURCE_GITHOOKS/lib/git-context.sh" .git/hooks/lib/git-context.sh
  # adapter-common.sh is sourced by pre-push at G-MUTATION
  cp "$SOURCE_GITHOOKS/adapter-common.sh" .git/hooks/adapter-common.sh 2>/dev/null || true
  cp "$SOURCE_GITHOOKS/hook-module-resolution.sh" .git/hooks/hook-module-resolution.sh 2>/dev/null || true

  # The seats the evidence below claims. Declaring them keeps the fixture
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

  # G-COVERAGE runs the project's own `npm run test:coverage` and enforces an 80%
  # floor. A fixture with NO runner reports 0% and blocks at G-COVERAGE -- AFTER the
  # mock-density decision under test has already been printed, so the case failed
  # for a reason unrelated to what it checks (measured 2026-12-09: "coverage %
  # is below the 80% floor" on every case whose density was correct).
  #
  # The honest fix is a real runner with real coverage, not a skip: the fixture
  # must exercise the same path a consumer would. `test:coverage` is scanned for
  # a number by xp_gate_run_full_suite_with_coverage.
  cat > package.json << 'PKG'
{
  "name": "gate-m2-fixture",
  "private": true,
  "scripts": { "test:coverage": "node -e \"console.log('All files | 100 | 100 | 100 | 100 |')\"" }
}
PKG

  # Create initial commit (no test files — clean baseline for diff-tree)
  echo "init" > README.md
  git add . && git commit --no-verify -q -m "init"

  # Create walkthrough result file so Delphi validator doesn't block
  # This is required by the pre-push hook's code-walkthrough section (lines 516-537)
  local current_sha
  current_sha="$(git rev-parse HEAD)"
  # One base for both fields: the validator requires expires - timestamp to be
  # exactly one hour, and two separate `date` calls would straddle seconds.
  local evidence_base
  evidence_base="$(date -u +%s)"
  cat > .code-walkthrough-result.json << EOF
{
  "mode": "code-walkthrough",
  "commit": "$current_sha",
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
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# Helper: create a test file with specific mock density
# Generates non-comment code lines + mock lines so that
# mock_count / (code_lines + mock_lines) = mock_lines / total_lines
# Comments and empty lines are excluded from the denominator by the hook.
create_test_file_with_density() {
  local file=$1
  local mock_lines=$2
  local total_lines=$3
  local code_lines=$((total_lines - mock_lines))
  mkdir -p "$(dirname "$file")"
  # Generate non-mock code lines (not comments — comments are excluded from denominator)
  local i
  for i in $(seq 1 "$code_lines"); do
    echo "const code_line_$i = $i;" >> "$file"
  done
  # Generate mock lines (each contains exactly one mock keyword match)
  for i in $(seq 1 "$mock_lines"); do
    echo "jest.mock('module$i');" >> "$file"
  done
}

# Helper: run pre-push with simulated ref info (new-branch scenario)
# Pipes stdin so the hook's `while read` loop gets valid ref data.
# Creates a fresh .code-walkthrough-result.json matching current HEAD
# so the Delphi validator doesn't block (required by lines 516-537 of pre-push).
run_pre_push() {
  local local_sha
  local_sha="$(git rev-parse HEAD)"
  local zeros="0000000000000000000000000000000000000000"
  # Write walkthrough result with current HEAD so Delphi validator passes.
  # timestamp/expires share one base because the validator demands a gap of
  # exactly one hour (#497).
  local evidence_base
  evidence_base="$(date -u +%s)"
  cat > .code-walkthrough-result.json << EOF
{
  "mode": "code-walkthrough",
  "commit": "$local_sha",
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
  run bash -c "echo 'refs/heads/main $local_sha refs/heads/main $zeros' | .git/hooks/pre-push origin https://example.com"
}

# ── AC-TDD-002-01: Mock density 29% → PASS ───────────────────────────

@test "mock density 29% PASSES (below 30% threshold)" {
  create_test_file_with_density "src/foo.test.ts" 29 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]
  [[ "$output" == *"within"* ]] || [[ "$output" == *"acceptable"* ]] || [[ "$output" == *"29."* ]]
}

# ── AC-TDD-002-02: Mock density 35% without annotation → WARNING ─────

@test "mock density 35% without annotation WARNS in Phase 1" {
  create_test_file_with_density "src/foo.test.ts" 35 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]  # Phase 1: WARNING only, no block
  [[ "$output" == *"WARNING"* ]]
}

# ── AC-TDD-002-03: Mock density 35% with @mock-justified → PASS ──────

@test "mock density 35% with @mock-justified PASSES" {
  create_test_file_with_density "src/foo.test.ts" 35 100
  echo "// @mock-justified: This test requires extensive mocking of external APIs and services" >> "src/foo.test.ts"
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]
  [[ "$output" == *"justified"* ]]
}

# ── AC-TDD-002-04: Mock density 55% without annotation → WARNING ─────

@test "mock density 55% without annotation WARNS in Phase 1" {
  create_test_file_with_density "src/foo.test.ts" 55 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]  # Phase 1: WARNING only
  [[ "$output" == *"WARNING"* ]]
}

# ── AC-TDD-002-05: .mockpolicyrc custom threshold 40% ────────────────

@test ".mockpolicyrc mock-threshold: 40 changes threshold to 40%" {
  echo '{"mock-threshold": 40}' > .mockpolicyrc
  create_test_file_with_density "src/foo.test.ts" 35 100
  git add .mockpolicyrc src/foo.test.ts && git commit --no-verify -q -m "add config and test"
  run_pre_push
  [ "$status" -eq 0 ]
  # 35% is within the custom 40% threshold → should show within/pass
  [[ "$output" == *"40%"* ]] || [[ "$output" == *"within"* ]] || [[ "$output" == *"35."* ]]
}

# ── AC-TDD-002-06: No test files in push → SKIPPED ───────────────────

@test "no test files in push SKIPS mock density check" {
  # Only add a non-test source file
  mkdir -p src
  echo "export const x = 1;" > src/foo.ts
  git add src/foo.ts && git commit --no-verify -q -m "add source"
  run_pre_push
  # G-MUTATION2 should be skipped (no test files)
  [[ "$output" == *"SKIPPED"* ]] || [[ "$output" == *"no test files"* ]]
}

# ── AC-TDD-002-07: @mock-justified with short reason → WARNING ───────

@test "@mock-justified with short reason still WARNS" {
  create_test_file_with_density "src/foo.test.ts" 35 100
  # Reason < 10 chars — does NOT satisfy the min-length requirement
  echo "// @mock-justified: short" >> "src/foo.test.ts"
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]
  [[ "$output" == *"WARNING"* ]]
}

# ── AC-TDD-002-08: Mock density exactly at threshold (30%) → PASS ────

@test "mock density exactly 30% PASSES (threshold is >)" {
  create_test_file_with_density "src/foo.test.ts" 30 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]
  # 30% is NOT > 30%, so it passes
  [[ "$output" == *"within"* ]] || [[ "$output" == *"acceptable"* ]] || [[ "$output" == *"30."* ]] || [[ "$output" == *"30%"* ]]
}

# ── AC-TDD-002-09: Multiple test files, one over threshold ───────────

@test "multiple test files with one over threshold WARNS for that file" {
  create_test_file_with_density "src/foo.test.ts" 10 100
  create_test_file_with_density "src/bar.test.ts" 40 100
  git add src/foo.test.ts src/bar.test.ts && git commit --no-verify -q -m "add tests"
  run_pre_push
  [ "$status" -eq 0 ]
  [[ "$output" == *"bar.test.ts"* ]]
  [[ "$output" == *"WARNING"* ]]
}

# ── AC-TDD-002-10: Phase 1 — no blocking even at high density ────────

@test "Phase 1 WARNING mode does NOT block even at 80% density" {
  create_test_file_with_density "src/foo.test.ts" 80 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]  # Must NOT block in Phase 1
  [[ "$output" == *"WARNING"* ]]
  [[ "$output" != *"BLOCKED"* ]]
}

@test "AC-CHECKSCENARIO-REPORT-01: pre-push runs through the scenario orchestrator (default path)" {
  create_test_file_with_density "src/foo.test.ts" 29 100
  git add src/foo.test.ts && git commit --no-verify -q -m "add test"
  run_pre_push
  [ "$status" -eq 0 ]
  # The scenario runner writes its own report with a scenario marker; the
  # legacy EXIT trap writes no such field.
  local report
  report=$(ls -t .xp-gate/reports/pre-push/*.json 2>/dev/null | head -1)
  [ -n "$report" ]
  grep -q '"scenario": "pre-push"' "$report"
}
