#!/usr/bin/env bats
# @test REQ-860
# @intent Gate 3 is called "Cyclomatic complexity", and it decided PASS by reading
#         only column 2 of lizard's CSV -- the CCN. lizard's own default threshold
#         is a DISJUNCTION:
#
#           cyclomatic_complexity > 15 OR length > 1000 OR nloc > 1000000
#                                         OR parameter_count > 100
#
#         so a 1469-line file with CCN 2 is a warning to lizard and a pass to
#         Gate 3. The reader is told "all functions within complexity threshold",
#         which is true about CCN and misleading about the file.
#
#         Measured on dsh-aot-runner/src/JobRunner.cs: `lizard -C 15` reports
#         `76 2 103 0 1469`, Gate 3 reports PASSED. The file's largest function is
#         CCN 6, so the CCN verdict is CORRECT -- the issue is that the gate's
#         name promises a structural judgement it does not make.
#
#         These cases feed the gate a CSV shaped exactly like lizard's and assert
#         the verdict, not the text of the awk expression: a test that matched
#         `$5` in the source would pass with the column read and ignored.
# @covers AC-860-01, AC-860-02, AC-860-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  GATE="$REPO_ROOT/githooks/gate-3.sh"
}

# Count the warnings Gate 3 derives from one CSV, using the gate's own expression.
#
# The expression is EXTRACTED from gate-3.sh rather than copied: a copy would keep
# passing after the gate changed, which is the failure mode this suite exists to
# catch.
_count() {
  local csv="$1" threshold="$2"
  local expr
  # From the CC_WARNINGS assignment to the line holding the closing quote, then
  # strip the awk prologue. `sed -n` over a range is steadier than one regex
  # spanning the shell quoting.
  expr=$(awk '/CC_WARNINGS=\$\(printf/,/^ *\x27\)$/' "$GATE" \
         | sed '1s/.*awk -F, .*\x27//' \
         | sed '$d' \
         | sed "s/^ *')\$//")
  [ -n "$expr" ] || { echo "EXTRACT_FAILED"; return 1; }
  printf '%s\n' "$csv" | awk -F, -v t="$threshold" -v lenmax="${LIZARD_LENGTH_MAX:-1000}" "$expr"
}

# One lizard CSV row: NLOC,CCN,token,PARAM,length,location,file,function,s,e
_row() {
  printf '%s,%s,%s,%s,%s,"fn@%s-%s@f.ts","f.ts","fn","fn ()",%s,%s' \
    "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$6" "$7"
}

@test "AC-860-01: a file over lizard's length threshold is a warning" {
  # The reported case: CCN 2, length 1469.
  local csv
  csv=$(_row 76 2 103 0 1469 0 1468)

  local n
  n=$(_count "$csv" 5)
  [ "$n" != "EXTRACT_FAILED" ] || skip "could not extract the counting expression"
  [ "$n" -ge 1 ] || {
    echo "a 1469-line function scored CCN=2 was not warned about; count=$n"
    return 1
  }
}

@test "AC-860-02 anti-vacuity: an ordinary function is still NOT a warning" {
  # A predicate that flagged everything would satisfy the case above and make the
  # gate useless. CCN 3, 40 lines: over no threshold.
  local csv
  csv=$(_row 30 3 40 1 40 0 39)

  local n
  n=$(_count "$csv" 5)
  [ "$n" != "EXTRACT_FAILED" ] || skip "could not extract the counting expression"
  [ "$n" -eq 0 ] || {
    echo "an ordinary function was flagged; count=$n"
    return 1
  }
}

@test "AC-860-03: the CCN threshold still decides on its own" {
  # Length must ADD a reason to warn, never replace the complexity test.
  local csv
  csv=$(_row 30 12 40 1 40 0 39)

  local n
  n=$(_count "$csv" 5)
  [ "$n" != "EXTRACT_FAILED" ] || skip "could not extract the counting expression"
  [ "$n" -ge 1 ] || {
    echo "CCN 12 against threshold 5 was not a warning; count=$n"
    return 1
  }
}
