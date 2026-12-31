#!/usr/bin/env bats
# @test REQ-662
# @intent Under Git-Bash, native python.exe resolved POSIX paths handed to it
#         from the legacy pre-push hook against the current drive, so the Gate
#         M audit journal was never written. The S6 refactor moved the journal
#         to writeScenarioPrePushReport (Node fs/path) and the hook no longer
#         builds a temp Python body or passes lib/prepush-score.py to Python.
#         These assertions pin that the path-boundary failure cannot return:
#         no Python temp body / score_lib path conversion in pre-push, and the
#         report is written by the Node scenario writer instead.
# @covers AC-670-49, AC-670-50

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PREPUSH="$REPO_ROOT/githooks/pre-push"
  WRITER="$REPO_ROOT/src/npm-package/lib/check.js"
}

@test "AC-670-49: pre-push no longer creates a temp Python body or hands paths to Python" {
  [ -f "$PREPUSH" ]
  [ -f "$WRITER" ]
  if grep -qE 'py_script_native|mktemp.*\.py|python3?.*<<' "$PREPUSH"; then
    echo "pre-push still builds/temp-invokes a Python body"; return 1
  fi
  grep -q 'xp_gate_run_scenario_hook' "$PREPUSH" \
    || { echo "pre-push is no longer the scenario launcher"; return 1; }
  grep -q 'function writeScenarioPrePushReport' "$WRITER" \
    || { echo "the scenario report writer is missing"; return 1; }
  grep -q 'fs.writeFileSync(reportFile' "$WRITER" \
    || { echo "the report is not written by Node fs"; return 1; }
}

@test "AC-670-50: the scorer module is not passed to Python from pre-push" {
  [ -f "$REPO_ROOT/githooks/lib/prepush-score.py" ]
  if grep -qE 'score_lib_native|prepush-score' "$PREPUSH"; then
    echo "pre-push still passes the scorer module to Python"; return 1
  fi
  # The Node writer builds its output path with path.join, so Windows and
  # POSIX paths are handled natively (the old POSIX->native conversion is moot).
  grep -q 'path.join(reportDir' "$WRITER" \
    || { echo "scenario report path is not built by Node path.join"; return 1; }
}
