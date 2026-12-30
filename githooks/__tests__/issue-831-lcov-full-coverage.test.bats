#!/usr/bin/env bats
#
# @test REQ-831 lcov coverage of exactly 100% is reported as MANY, not "cannot determine"
# @intent parse_lcov_coverage formats the percentage with printf "%.1f", so a fully
#         covered file yields the string "100.0". Every consumer then asks
#
#             [ "$COVERAGE_PERCENT" -ge 0 ] 2>/dev/null
#
#         test(1)'s -ge is an INTEGER comparison. "100.0" is not an integer, the
#         test fails, and its failure is indistinguishable from "the number is
#         missing" — so a project with 100% line coverage falls into the
#         "could not determine" branch and is BLOCKED.
#
#         Measured 2026-11-29 with a 100% lcov file:
#
#             parsed=[100.0]
#             [ "$v" -ge 0 ]   -> rc=2
#             [ "$v" -lt 80 ]  -> rc=2
#
#         The failure is maximal where the fix is cheapest: full coverage is the
#         BEST possible result and it is the one result that cannot be expressed.
#         Dart/Flutter projects are hit hardest because that arm has no other
#         coverage source.
#
# @covers AC-831-01 100% coverage parses to a value consumers accept
# @covers AC-831-02 the parsed value is usable in the SAME integer tests the gate uses
# @covers AC-831-03 anti-vacuity: 85.5% is still parsed, and still below 100
# @covers AC-831-04 a 0% measurement stays data, not "could not determine"
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO/githooks/lib/gate-body-helpers.sh"
  WORK="$BATS_TEST_TMPDIR"
  # parse_lcov_coverage lives in the shared gate-body helpers.
  awk '/^parse_lcov_coverage\(\) \{/,/^\}/' "$HOOK" > "$WORK/parse.sh"
  if [ ! -s "$WORK/parse.sh" ]; then
    echo "parse_lcov_coverage was not found in pre-commit; the extraction is empty" >&2
  fi
  # shellcheck source=/dev/null
  . "$WORK/parse.sh"
}

# $1 = lines found, $2 = lines hit
write_lcov() {
  {
    printf 'TN:\n'
    printf 'SF:lib/example.dart\n'
    printf 'LF:%s\n' "$1"
    printf 'LH:%s\n' "$2"
    printf 'end_of_record\n'
  } > "$BATS_TEST_TMPDIR/lcov.info"
}

@test "AC-831-01: a fully covered file parses to 100" {
  write_lcov 120 120
  run parse_lcov_coverage "$BATS_TEST_TMPDIR/lcov.info"
  [ "$status" -eq 0 ]
  [ "$output" = "100" ] || {
    echo "expected 100, got [$output]"
    echo "A float here is what makes every integer comparison in the gate fail."
    false
  }
}

@test "AC-831-02: the parsed value survives the gate's own integer tests" {
  write_lcov 120 120
  local pct
  pct=$(parse_lcov_coverage "$BATS_TEST_TMPDIR/lcov.info")

  # Exactly the predicates gate-5-entry.sh uses, including the 2>/dev/null that
  # hid the failure: the test below must SUCCEED, so 100% reaches the threshold
  # comparison instead of being folded into "could not determine".
  [ -n "$pct" ] && [ "$pct" -ge 0 ] 2>/dev/null || {
    echo "[ \"$pct\" -ge 0 ] failed, so 100% coverage is treated as unmeasurable."
    false
  }
  [ "$pct" -lt 80 ] 2>/dev/null && {
    echo "100% was judged below the 80% floor."
    false
  }
  return 0
}

@test "AC-831-03 anti-vacuity: a fractional percentage is still parsed and still compared" {
  # Integer truncation must not turn 85.5 into 86 and push a repo over the floor.
  # Truncation is the safe direction: it can only ever report LESS coverage.
  write_lcov 200 171
  run parse_lcov_coverage "$BATS_TEST_TMPDIR/lcov.info"
  [ "$status" -eq 0 ]
  [ "$output" = "85" ] || {
    echo "expected 85 (truncated from 85.5), got [$output]"
    false
  }
  [ "$output" -lt 80 ] 2>/dev/null && {
    echo "85% was judged below the 80% floor"
    false
  }
  return 0
}

@test "AC-831-04: a measured 0% stays data" {
  # #570 established that 0% is a measurement, not an absence. Truncation must
  # keep it representable, otherwise this fix would regress that one.
  write_lcov 50 0
  run parse_lcov_coverage "$BATS_TEST_TMPDIR/lcov.info"
  [ "$status" -eq 0 ]
  [ "$output" = "0" ]
}

@test "AC-831-05: a missing lcov file is still reported as 0, not as an error" {
  run parse_lcov_coverage "$BATS_TEST_TMPDIR/does-not-exist.info"
  [ "$status" -eq 0 ]
  [ "$output" = "0" ]
}
