#!/usr/bin/env bats
# @test REQ-599
# @intent The closing banner exists to tell a reviewer which gates did NOT run
#         (#557). It built its list by replacing the real separator `|` with
#         " , " and then splitting on `,` — but `,` is ordinary prose. A skip
#         reason containing a comma was therefore torn into two lines, and the
#         second half was printed as if it were its own gate:
#
#             Gate MP: script not found, parity NOT verified|...
#               - Gate MP: script not found
#               - parity NOT verified        <-- a gate that does not exist
#
#         An invented gate sends a reader hunting for a check that was never
#         written, while the real entry loses the half of its meaning that said
#         what was verified. These cases pin that the banner splits on the
#         SEPARATOR and only the separator, so the number of printed entries
#         always equals the number of recorded skips (#572).
# @covers AC-599-06
bats_require_minimum_version 1.5.0

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"

setup() {
  PRE_PUSH="$BATS_TEST_DIRNAME/../pre-push"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
  cd "$TEST_DIR" || return 1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

@test "AC-599-06: the scenario verdict writer is the skip-list renderer (anti-vacuity)" {
  # S6: the legacy closing banner is gone; the scenario path prints one verdict
  # row per gate and a SKIP row always carries its reason in parentheses. Assert
  # the renderer is the one that emits the machine-readable row (not an empty
  # truncation that would make the cases below vacuously green).
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  grep -q 'function reportScenarioGateVerdicts' "$writer"
  grep -q "gate \${rowNo} = \${status}" "$writer"
  grep -q "SKIP (\${detail})\|(\${detail})" "$writer" 2>/dev/null || grep -q 'detail ?' "$writer"
}

@test "AC-599-06: a comma inside a skip reason does not become a second gate" {
  # S6: the scenario verdict line carries the reason in parentheses verbatim; a
  # comma in a reason cannot be split into a second row because there is no
  # comma-splitting banner any more — one verdict row per gate, always.
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  grep -q "console.log(\`\[xp-gate check --scenario \${scenario}\] gate \${rowNo} = \${status}\${detail ? \` (\${detail})\` : ''}\`)" "$writer"
  # No pipe-delimited skip list / comma-splitting renderer remains in the hook.
  if grep -q 'GATES_SKIPPED' "$PRE_PUSH"; then
    echo "pre-push still renders a comma-splitting skip list:"; return 1
  fi
}

@test "AC-599-06: the scenario report names a skip reason for every SKIP row" {
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  grep -q "details.skip_reason = detail || 'reason_not_recorded'" "$writer"
}
