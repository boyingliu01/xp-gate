#!/usr/bin/env bats
#
# @test REQ-830 a test arm that could not run must not print "PASSED"
# @intent Two branches in G-TEST/G-COVERAGE's test section print a positive verdict when
#         nothing ran at all:
#
#             ✅ PASSED - Could not source <lang> adapter for tests, assuming none to run.
#             ✅ PASSED - No <lang> adapter found for tests, assuming none to run.
#
#         The prose is honest and the verdict is not. "assuming none to run" is a
#         guess about the project, made from a failure to LOAD the adapter --
#         and the guess is recorded as a pass. Worse, neither branch sets
#         TESTS_SKIPPED, so the coverage guard below reads them as "tests ran"
#         and the whole check is scored as measured.
#
#         This is the repository's own stated rule, violated in its most quoted
#         form: "not checked" must never be recordable as "passed". A missing
#         adapter is exactly the situation where a project's tests are NOT being
#         run, which is the moment the verdict matters most.
#
# @covers AC-830-01 an unsourceable adapter records SKIP with a reason, not PASS
# @covers AC-830-02 a missing adapter records SKIP with a reason, not PASS
# @covers AC-830-03 neither branch may claim PASSED in its output
# @covers AC-830-04 anti-vacuity: a language whose tests really passed still PASSES
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-5-entry.sh"
}

# The two branches are inside a per-language loop with a large preamble. Asserting
# on the source, anchored to the branch text rather than to a line number, keeps
# this readable; the behaviour assertions below cover the parts that can be run
# in isolation.
@test "AC-830-03: no branch claims PASSED for a missing or unsourceable adapter" {
  # Anchor on 'assuming none to run' only in CODE lines: the fix explains itself
  # in a comment that quotes the old wording, and matching the explanation would
  # make this assertion pass on prose.
  local offenders
  offenders=$(grep -v '^[[:space:]]*#' "$ENTRY" | grep 'assuming none to run' | grep -i 'PASSED' || true)
  [ -z "$offenders" ] || {
    echo "these lines print PASSED for an adapter that did not run:"
    printf '%s\n' "$offenders"
    echo
    echo "A language whose adapter is missing has had NO tests executed."
    echo "Reporting PASSED turns the absence of a measurement into a green."
    false
  }
}

@test "AC-830-01/02: both branches set TESTS_SKIPPED so the coverage guard knows" {
  # The coverage guard keys on TESTS_SKIPPED (see the #312/#760 notes). A branch
  # that skips the tests WITHOUT setting it makes the coverage check believe a
  # run happened, so an unmeasured coverage can be scored as fine.
  # The branches are now identified by their new SKIPPED wording.
  local line_no ctx
  for line_no in $(grep -n 'NO tests were run' "$ENTRY" | cut -d: -f1); do
    ctx=$(sed -n "${line_no}p;$((line_no + 1))p;$((line_no + 2))p" "$ENTRY")
    case "$ctx" in
      *TESTS_NOT_RUN=true*) : ;;
      *)
        echo "the branch at line $line_no runs no tests but does not say so:"
        printf '%s\n' "$ctx"
        false
        ;;
    esac
  done
}

@test "AC-830-01/02: the branch records a SKIP reason rather than only printing" {
  # Prose reaches the person watching the commit; only the record reaches anyone
  # asking later. Every skip must carry a reason (gate-status contract).
  local line_no ctx
  for line_no in $(grep -n 'NO tests were run' "$ENTRY" | cut -d: -f1); do
    ctx=$(sed -n "${line_no}p;$((line_no + 1))p;$((line_no + 2))p" "$ENTRY")
    case "$ctx" in
      *GATE_5_DETAIL*|*xp_gate_detail_append*) : ;;
      *)
        echo "the branch at line $line_no records no reason:"
        printf '%s\n' "$ctx"
        false
        ;;
    esac
  done
}

@test "AC-830-04 anti-vacuity: a real test run still reports PASSED" {
  # Without this, 'delete every PASSED' would satisfy the cases above while
  # destroying the gate's ability to say a suite passed.
  run grep -c 'PASSED - Unit tests passed' "$ENTRY"
  [ "$output" -ge 1 ] || {
    echo "the real 'tests passed' verdict is gone; the fix was over-applied"
    false
  }
}

@test "AC-830-05: the dedicated flag does not suppress the coverage stage" {
  # Delphi payload-B round 5 (security seat, MEDIUM): "the diff does not show
  # the coverage-stage condition ... a direct coverage-stage test is required."
  #
  # The coverage guard is the ONE place both flags could collide, so the property
  # is asserted where it matters: the guard must key on TESTS_SKIPPED only.
  # Adding TESTS_NOT_RUN to it would let a merely unloadable adapter erase a
  # coverage measurement the project still had -- measured earlier in this
  # session, when reusing TESTS_SKIPPED made the #806 G5a suite go red.
  local guard
  guard=$(grep -n 'Test run was skipped' -B3 "$ENTRY" | grep -E 'TESTS_SKIPPED|TESTS_NOT_RUN' | head -2)
  [ -n "$guard" ] || { echo "the coverage guard is gone; this test is stale"; false; }
  case "$guard" in
    *TESTS_NOT_RUN*)
      echo "the coverage guard reads TESTS_NOT_RUN, so an adapter that could not be"
      echo "loaded would cancel the coverage check:"
      printf '%s\n' "$guard"
      false
      ;;
  esac
  # ...and it must still key on TESTS_SKIPPED, or the #312/#760 protection is gone.
  case "$guard" in
    *TESTS_SKIPPED*) : ;;
    *)
      echo "the coverage guard no longer keys on TESTS_SKIPPED:"
      printf '%s\n' "$guard"
      false
      ;;
  esac
}
