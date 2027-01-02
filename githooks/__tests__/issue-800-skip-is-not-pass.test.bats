#!/usr/bin/env bats
#
# @test REQ-800 a gate that measured nothing must not record PASS
# @intent When a project's language is not covered, or its test runner is not
#         installed, every gate SKIPs -- and the report still said PASS.
#
#         The clearest instance is G-TEST/G-COVERAGE on a repo with no runner:
#
#             Running TypeScript tests...
#             SKIP - No test runner installed locally (node_modules/.bin has no vitest or jest)
#             ...
#             G-TEST/G-COVERAGE: Tests + Coverage    PASS (coverage: N/A%)
#
#         The gate body even printed the SKIP; the verdict channel simply did not
#         carry it. TESTS_SKIPPED was set and then consumed ONLY by the coverage
#         stage -- nothing promoted it to the gate's own status, so the epilogue's
#         "empty status means PASS" default scored "nothing was measured" as a
#         clean result.
#
#         This is the repository's most repeated defect family and its own stated
#         rule: "not checked" must never be reachable as "passed". A reader of
#         the report cannot tell an uncovered language from a passing one.
#
# @covers AC-800-01 a skipped test run records SKIP, never PASS
# @covers AC-800-02 the SKIP carries a reason (a bare SKIP reads as a pass)
# @covers AC-800-03 anti-vacuity: a real passing run still records PASS
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-5-entry.sh"
}

@test "AC-800-01: a skipped test run cannot reach the PASS default" {
  # The status is decided near the end of gate_5_run. Assert on the decision
  # region rather than on a line number: the file is long and edited often, and
  # a line-anchored assertion would rot into a false green.
  local region
  region=$(awk '/^gate_5_run\(\) \{/,/^}/' "$ENTRY" | grep -n 'GATE_5_STATUS="PASS"')
  [ -n "$region" ] || { echo "the PASS default is gone; this test is stale"; false; }

  # The demotion must exist AND must SET the status. Matching only the mention of
  # TESTS_SKIPPED would pass against the coverage-stage guard, which reads the
  # flag but never touches GATE_5_STATUS -- the first draft of this test did
  # exactly that and went green on the broken file.
  local demoted
  demoted=$(awk '/^gate_5_run\(\) \{/,/^}/' "$ENTRY" \
    | grep -A4 'TESTS_SKIPPED:-false.*=.*true' \
    | grep 'GATE_5_STATUS="SKIP"' | head -1)
  [ -n "$demoted" ] || {
    echo "TESTS_SKIPPED is consulted but never sets the gate's status."
    echo "It is consumed by the coverage stage only, so a repo with no test"
    echo "runner records PASS on a check that never ran."
    false
  }
}

@test "AC-800-02: the demoted verdict carries a reason" {
  # A SKIP with no reason is only marginally better than a PASS: the reader
  # cannot tell whether the tool was missing, the language unsupported, or the
  # gate never ran. Every demotion in this gate must name itself.
  local demotion
  demotion=$(awk '/^gate_5_run\(\) \{/,/^}/' "$ENTRY" | grep -A3 'TESTS_SKIPPED:-false.*=.*true')
  case "$demotion" in
    *GATE_5_DETAIL*|*xp_gate_detail_append*) : ;;
    *)
      echo "the TESTS_SKIPPED demotion records no reason:"
      printf '%s\n' "$demotion"
      false
      ;;
  esac
}

@test "AC-800-03 anti-vacuity: a genuine passing run still records PASS" {
  # Without this, "always SKIP" would satisfy the cases above while destroying
  # the gate's ability to report success at all.
  awk '/^gate_5_run\(\) \{/,/^}/' "$ENTRY" | grep -q 'GATE_5_STATUS="PASS"' || {
    echo "the gate can no longer record PASS; a real passing run would be"
    echo "indistinguishable from a skipped one in the other direction."
    false
  }
}
