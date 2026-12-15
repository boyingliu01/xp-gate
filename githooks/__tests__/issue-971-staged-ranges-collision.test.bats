#!/usr/bin/env bats
# @test REQ-971 Two libraries in one shell must not define the same function name.
# @intent Measured on 0.41.139 and still true on main: `assertion-quality.sh` and
#         `diff-coverage.sh` both define `staged_added_line_ranges` with DIFFERENT
#         contracts --
#
#             assertion-quality.sh:214  "start-end"            one file's added ranges
#             diff-coverage.sh:171      "<path> <start> <end>" every ACM file
#
#         `pre-commit` sources assertion-quality.sh first (line 807) and
#         diff-coverage.sh second (line 812), so the second definition wins and the
#         Gate 5d caller at gate-5-entry.sh:373 -- which splits the answer on `-` --
#         receives `tests/test_a.py 2 2` and reads start="tests/test_a.py 2",
#         end="2". Every line of the file then looks newly added, so a test file that
#         merely CONTAINS the text `catch (Exception e) { }` in a docstring or a
#         string literal is blocked for a swallowed-error it never touched.
#
#         This is the "same fact written twice" family (#937/#951/#956) in its most
#         literal form: two functions, one name, in one shell.
# @covers AC-971-01, AC-971-02, AC-971-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  AQ="$REPO_ROOT/githooks/lib/assertion-quality.sh"
  DC="$REPO_ROOT/githooks/lib/diff-coverage.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q -b feat/x .
  git config user.email test@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
  mkdir -p tests
  # The issue's fixture: a docstring line is edited, and a raw `catch {}` literal
  # sits on a line that is NOT touched.
  printf 'def test_x():\n    """sample."""\n    snippet = "try { x } catch (Exception e) { }"\n    assert snippet\n' > tests/test_a.py
  git add -A
  git commit -q --no-verify -m init
  sed -i 's/sample./sample (edited)./' tests/test_a.py
  git add -A
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

@test "AC-971-01: sourcing both libraries keeps both behaviours available" {
  # Reverse judgement: the fix must not delete either capability -- both call sites
  # need their own contract.
  run bash -c "source '$AQ'; source '$DC'; declare -F staged_added_line_ranges >/dev/null && echo per-file; declare -F diff_coverage_added_ranges >/dev/null && echo per-tree"
  [ "$status" -eq 0 ]
  [[ "$output" == *"per-file"* ]]
  [[ "$output" == *"per-tree"* ]]
}

@test "AC-971-02: the per-file contract survives being sourced after diff-coverage" {
  # The defect itself: after both files are sourced, the per-file caller received the
  # per-tree format. It must now receive "start-end" for the file it asked about.
  run bash -c "source '$AQ'; source '$DC'; staged_added_line_ranges tests/test_a.py"
  [ "$status" -eq 0 ]
  # Line 2 was edited; lines 1, 3 and 4 were not.
  # Trailing space is the contract: the function emits "%d-%d " per hunk so several
  # hunks stay separable, and callers word-split on it. Compare trimmed, but assert
  # the separator still exists so a caller cannot end up with "2-22-3".
  [ "${output% }" = "2-2" ]
  [[ "$output" == *"-"*" " || "$output" == *" " ]]
}

@test "AC-971-03: the per-tree contract still lists every changed file with its range" {
  # The other half of the reverse judgement: renaming must not empty the function the
  # diff-coverage caller depends on, because an empty list makes every diff coverage
  # result vacuously 100%.
  run bash -c "source '$AQ'; source '$DC'; diff_coverage_added_ranges"
  [ "$status" -eq 0 ]
  [ "$output" = "tests/test_a.py 2 2" ]
}
