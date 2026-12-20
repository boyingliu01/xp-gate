#!/usr/bin/env bats
#
# @test REQ-867 the meta-gate must be able to FAIL, and must report honestly
# @intent #867 exists because nothing proved that the gates can still see the
#         defects they were built for. A meta-gate that cannot go red is not a
#         safety net -- it is a second green light with nobody behind it, which
#         is the exact defect class ("a check that did not check") the gate chain
#         keeps producing.
#
#         So this suite does not ask "does the runner pass". It asks:
#           1. does the runner EXIST and enumerate fixtures,
#           2. does a fixture that MUST block produce a MISS when its defect is
#              present,
#           3. is a SKIP with no reason counted as a MISS (not silently accepted),
#           4. is a PASS with warnings counted as CAUGHT (severity-aware),
#           5. does the corpus cover the declared defect classes.
#
#         (1)..(4) exercise the JUDGEMENT, which is pure logic and can be checked
#         without running a 13-gate chain. (5) is a structural check on the corpus.
#
# @covers AC-867-01 the corpus contains one fixture per declared defect class
# @covers AC-867-02 PASS over a defect is a MISS
# @covers AC-867-03 SKIP without a reason is a MISS; SKIP with one is CAUGHT
# @covers AC-867-04 FAIL reported with exit 0 is a MISS (the #852 shape)
# @covers AC-867-05 PASS with a non-zero warning count is CAUGHT
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  RUNNER="$REPO/tests/meta-gate/run.mjs"
  CORPUS="$REPO/tests/meta-gate/corpus"
}

@test "AC-867-01: the corpus covers the declared fail-open defect classes" {
  [ -f "$RUNNER" ] || { echo "tests/meta-gate/run.mjs is missing"; false; }

  # The four classes named by #867. A corpus that loses one of them silently
  # stops verifying that class, which looks identical to verifying it and
  # passing -- so the classes are asserted by issue number, not by count.
  local missing=""
  local want
  for want in 732 754 800 852; do
    grep -qs "\"#$want\"" "$CORPUS"/*/case.json || missing="$missing #$want"
  done
  [ -z "$missing" ] || {
    echo "no fixture covers:$missing"
    echo "Every declared defect class needs a fixture, or the class is unverified."
    false
  }
}

@test "AC-867-02: a fixture that must block, but reports PASS, is a MISS" {
  # Run the runner's own judgement against a synthetic corpus so this case does
  # not depend on a gate's current behaviour. The runner is exercised through its
  # --self-test flag, which loads the judge with supplied rows.
  run node "$RUNNER" --self-test
  [ "$status" -eq 0 ] || {
    echo "the meta-gate's own judgement failed its self-test:"
    printf '%s\n' "$output"
    false
  }
  case "$output" in
    *"PASS-over-defect: MISS as expected"*) : ;;
    *) echo "the PASS-over-defect case is not judged a MISS:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"skip-no-reason: MISS as expected"*) : ;;
    *) echo "a SKIP with no reason is not judged a MISS:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"skip-with-reason: CAUGHT as expected"*) : ;;
    *) echo "an explained SKIP is not judged CAUGHT:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"fail-with-rc0: MISS as expected"*) : ;;
    *) echo "a FAIL whose hook exited 0 is not judged a MISS (the #852 shape):"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"pass-with-warnings: CAUGHT as expected"*) : ;;
    *) echo "a PASS carrying warnings is not judged CAUGHT:"; printf '%s\n' "$output"; false ;;
  esac
}

# ============================================================================
# #897 — the corpus must GROW with every fail-open fix, or it is an archive
# ============================================================================

@test "AC-897-01: the audit classifies fail-open fixes from the WHOLE message, not the subject" {
  # The classifier must read the WHOLE message: measured when this was written,
  # 120 recent commits held 20 fail-open fixes and NOT ONE named the phrase in
  # its SUBJECT. A subject-only classifier found 0 of 20.
  #
  # The judgement is exercised through --self-test with synthetic messages, not
  # real history. A history-based probe is inherently flaky: as the repo advances
  # the fixed 120-commit window drifts, and once the fail-open fixes age out the
  # audit prints "0/0" and this test fails for a reason unrelated to the
  # classifier -- exactly the "check ran and saw nothing" failure the corpus
  # exists to prevent. The self-test pins the predicate directly and is stable.
  run node "$RUNNER" --self-test
  [ "$status" -eq 0 ] || {
    echo "the meta-gate self-test failed:"
    printf '%s\n' "$output"
    false
  }
  case "$output" in
    *"audit-body-signal: CAUGHT as expected"*) : ;;
    *) echo "a fail-open signal in the BODY is not classified as a fix:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"audit-subject-signal: CAUGHT as expected"*) : ;;
    *) echo "a fail-open signal in the SUBJECT is not classified as a fix:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"audit-non-fix: SKIPPED as expected"*) : ;;
    *) echo "a non-fix commit mentioning fail-open is wrongly classified:"; printf '%s\n' "$output"; false ;;
  esac
  case "$output" in
    *"audit-no-signal: SKIPPED as expected"*) : ;;
    *) echo "a fix without a fail-open signal is wrongly classified:"; printf '%s\n' "$output"; false ;;
  esac
}

@test "AC-897-02: a fail-open fix that DID add a fixture is not reported" {
  # The #852 fixture's own commit is the positive control: it both repaired the
  # defect and planted it. If the audit flags that one, it is flagging everything
  # and the number means nothing.
  local sha
  sha="$(git -C "$REPO" log --format=%h --all -- tests/meta-gate/corpus/01-layer-block-but-rc0/case.json | tail -1)"
  [ -n "$sha" ] || { echo "no commit found for the #852 fixture"; false; }
  run node "$RUNNER" --audit-corpus 400
  case "$output" in
    *"$sha"*) echo "a commit that planted a fixture was reported as missing one:"; printf '%s\n' "$output"; false ;;
    *) : ;;
  esac
}

@test "AC-897-03: the audit is wired into the nightly job" {
  # A report nobody runs is documentation. The step must exist and must not be
  # able to fail the job while the pre-existing backlog is being paid down --
  # a nightly that is red every night is a nightly nobody reads.
  grep -qs -- "--audit-corpus" "$REPO/.github/workflows/meta-gate.yml" || {
    echo "the nightly meta-gate job does not run --audit-corpus:"
    echo "  #897 makes growing the corpus a rule; an unwired rule is a comment."
    false
  }
}
