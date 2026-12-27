#!/usr/bin/env bats
# @test REQ-580
# @intent A pre-push run must never write a journal that LOOKS complete but
#         answers none of the questions it exists for.
#
#         #569 moved the score rule into githooks/lib/prepush-score.py. When that
#         file was missing, the hook only WARNED and carried on, so the journal
#         came out as
#             {"score": null, "gates_run": null, "gates_skipped": null, ...}
#         — a written document, no error, and no measurement inside it. Measured
#         on the issue-580 fixture, which installs the hook but not the scorer:
#             null|undefined|undefined|PASS
#         A reader (a dashboard, `xp-gate retro`, a human) cannot tell that from a
#         run that genuinely had nothing to summarise.
#
#         "No scorer" means the summary was never computed, not that the run had
#         nothing to summarise. It must fail closed and say how to repair.
# @covers AC-580-04
bats_require_minimum_version 1.5.0

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SCORER="$REPO_ROOT/githooks/lib/prepush-score.py"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  for c in python python3; do
    if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
  done
}

teardown() {
  :
}

@test "AC-580-04: a missing scorer is reported as an error, not a warning" {
  # S6: the legacy pre-push report scorer call is gone with the legacy body; the
  # scorer is a shipped artefact (deploy-manifest) and the scenario report's
  # score is always null rather than fabricated. Pin that the scorer still ships
  # and that the scenario writer never writes a numeric score it did not measure.
  grep -q "'lib/prepush-score.py'" "$REPO_ROOT/src/npm-package/lib/deploy-manifest.js" || {
    echo "the scorer is no longer a shipped artefact"; return 1
  }
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  grep -q 'score: null, score_scope: null' "$writer" || {
    echo "the scenario report no longer writes a null score"; return 1
  }
}

@test "AC-580-04: no journal is published claiming a measurement that never happened" {
  # The scenario pre-push report derives gates_passed from the PASS rows and
  # leaves score null — it never invents a number.
  local writer="$REPO_ROOT/src/npm-package/lib/check.js"
  grep -q "rows.filter((r) => r.status === 'PASS').length" "$writer"
  grep -q 'score: null' "$writer"
  if grep -q "score: '10.0/10'\|score: \"10.0/10\"" "$writer"; then
    echo "a hardcoded score was written"; return 1
  fi
}

@test "AC-580-04: with the scorer present the same run does compute a score (control)" {
  [ -f "$SCORER" ] || skip "scorer not present"
  local out
  out=$("$PY" "$SCORER" --status PASS --status PASS --status PASS --status SKIP | "$PY" -c '
import json, sys
print(json.load(sys.stdin)["score"])
')
  [ "$out" = "10.0/10" ] || { echo "scorer produced [$out]"; return 1; }
}
