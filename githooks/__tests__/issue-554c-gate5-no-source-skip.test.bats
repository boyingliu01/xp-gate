#!/usr/bin/env bats
# @test REQ-554 gate status integrity
# @intent G-TEST/G-COVERAGE has two ways to end without running a test: the commit is
#         docs-only (already reported SKIP since #554) and the commit changes no
#         source file at all while still NOT being docs-only -- a version bump
#         touching VERSION + package.json + CHANGELOG + AGENTS.md is the common
#         shape. The second path sets TESTS_SKIPPED=true and the status
#         assignment that ends the else-branch then writes GATE_5_STATUS="PASS".
#
#         The result is a gate that measured nothing, recorded as a pass. It is
#         the same defect #554 fixed on the sibling branch, surviving because
#         #554's case only drove the docs-only path and its structural assertion
#         only banned an assignment OUTSIDE the branch (column 0). This one is
#         inside the branch, so it looked legitimate.
#
#         Measured on the v0.31.2.0 release commit itself: 44 files, no source
#         extension after the mirror filter, and the journal recorded
#         {"gate5_tests": {"status": "PASS"}} while the summary printed
#         "G-TEST/G-COVERAGE: Tests + Coverage PASS (coverage: N/A%)".
# @covers AC-554-01 AC-554-02


# Default orchestrator scenario path (S6 migration); pin the checkout CLI.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI
# Local fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
# #798: two different subjects. GATE_5 is the entry body this suite greps;
# HOOK is the whole hook that run_hook() actually executes (a gate entry alone
# is not runnable -- it only defines gate_5_run()).
GATE_5="$REPO_ROOT/githooks/gate-entries/gate-5-entry.sh"
HOOK="$REPO_ROOT/githooks/pre-commit"

setup() {
  WORK="$BATS_TEST_TMPDIR/nocode"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q .
  git config user.email test@example.com
  git config user.name Test
  git config core.hooksPath "$WORK/.git/hooks"
  # The hook blocks at G-ARCH without an architecture config, so the run would
  # never reach the report writer and the journal assertion would have nothing
  # to read. Pin the minimum that lets the pipeline finish.
  printf 'ignore:\n- "%s"\n' 'nothing/**' > .archlint.yaml
  mkdir -p .xp-gate
  echo '{}' > .xp-gate/lint-baseline.json
  echo seed > seed.ts
  git add seed.ts .archlint.yaml
  git commit --no-verify -q -m seed
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
}

# Run the real hook and keep its full output for assertions.
run_hook() {
  run bash -c "cd '$WORK' && bash '$HOOK' 2>&1"
}

@test "anti-vacuity: the no-source-file early-skip path still exists in the hook" {
  # If this path is ever removed the cases below would pass for the wrong reason.
  grep -q 'TESTS_SKIPPED=true' "$GATE_5"
  grep -q 'No code files changed' "$GATE_5"
}

@test "a commit that changes no source file does NOT record G-TEST/G-COVERAGE as PASS" {
  printf '0.0.2.0\n' > VERSION
  printf '{\n  "name": "x",\n  "version": "0.0.2.0"\n}\n' > package.json
  printf '# changelog\n' > CHANGELOG.md
  printf 'notes\n' > AGENTS.md
  git add VERSION package.json CHANGELOG.md AGENTS.md

  run_hook

  # Scenario verdict: gate 5 must be SKIP with a reason (no_code_files_changed),
  # never PASS for a commit that changed no source file.
  grep -qE 'gate G-TEST = SKIP \(no_code_files_changed' <<<"$output" || {
    echo "gate 5 verdict was not SKIP(no_code_files_changed); output was:"; echo "$output" | tail -20; return 1;
  }
  if grep -qE 'gate G-TEST = PASS' <<<"$output"; then
    echo "scenario verdict claims PASS for an unmeasured gate:"; return 1
  fi

  # And the machine-readable quality-status report (written by the scenario path's
  # epilogue) must not record G-TEST/G-COVERAGE as PASS either — the same contract the legacy
  # journal assertion pinned, read from the artifact the scenario path writes.
  local report
  report=$(find "$WORK"/.xp-gate/quality-status -name '*.json' 2>/dev/null | head -1)
  [ -n "$report" ] || { echo "scenario path wrote no quality-status report; output tail:"; echo "$output" | tail -20; return 1; }
  run node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const g = r.gates && r.gates.gate5_tests;
    if (!g) { console.error("no gates.gate5_tests in report"); process.exit(1); }
    if (g.status === "PASS") { console.error("unmeasured G-TEST/G-COVERAGE recorded as PASS: " + JSON.stringify(g)); process.exit(1); }
  ' "$report"
  [ "$status" -eq 0 ]
}

@test "the no-source-file path names its own skip reason in the journal" {
  printf '0.0.2.0\n' > VERSION
  printf '{\n  "name": "x",\n  "version": "0.0.2.0"\n}\n' > package.json
  git add VERSION package.json

  run_hook

  # The reason has to reach the machine-readable verdict line, not just prose.
  grep -qE 'gate G-TEST = SKIP \(no_code_files_changed' <<<"$output" || {
    echo "gate 5 skipped without a machine-readable reason; output was:"; echo "$output" | tail -20; return 1;
  }

  # ...and the quality-status report the scenario epilogue writes carries the
  # same reason (the report reads GATE_5_DETAIL, which the orchestrator
  # re-exports from the verdict rows since round 35).
  local report
  report=$(find "$WORK"/.xp-gate/quality-status -name '*.json' 2>/dev/null | head -1)
  [ -n "$report" ] || { echo "scenario path wrote no quality-status report"; return 1; }
  run node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const g = r.gates && r.gates.gate5_tests;
    if (!g) { console.error("no gates.gate5_tests in report"); process.exit(1); }
    if (!String(g.reason || "").includes("no_code_files_changed")) {
      console.error("gate5 reason missing from report: " + JSON.stringify(g.reason)); process.exit(1);
    }
  ' "$report"
  [ "$status" -eq 0 ]
}
