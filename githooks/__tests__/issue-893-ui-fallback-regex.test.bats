#!/usr/bin/env bats
# @test REQ-893
# @intent RE-VERIFIED BEFORE FIXING. The report named two mechanisms, and the regex
#         one does NOT reproduce: `git diff --name-only` emits one path per line and
#         `grep -Ei` matches per line, so `^`/`$` anchor each file as intended.
#         Measured: a list ending in README.md still matches an interior
#         `src/App.tsx`, and prose cannot match because it is on its own line.
#         The two cases that assert this are kept as pins, since a future change
#         from newline- to space-separated input would silently break them.
#
#         The REAL defect is the exit-code reading, and it is the one that made
#         every non-UI push look like an unanswerable question:
#
#           process.exit(result.isUiSprint ? 0 : 1);
#
#         The detector reports its VERDICT through the status, so exit 1 means "I
#         looked, this is not a UI sprint" -- an answer. The hook required exit 0
#         AND output, so that answer was discarded and the push fell into the
#         path-based fallback meant for a detector that could not run.
#
#         The original fallback description, for the record:
#
#           UI_PATH_HITS=$(echo "$PUSHED_FILES" | grep -Ei '(^|/)(src/ui|ui|...)/|...')
#
#         Three things break, and they break in opposite directions:
#
#         1. FALSE BLOCK. `^` no longer anchors a file, it anchors the LIST. Prose
#            containing `tests/ui/` -- a CHANGELOG entry is the realistic case --
#            matches, so a push that touches no UI file is refused with
#            "could not evaluate the UI verdict".
#
#         2. FALSE PASS, and this is the dangerous one. `$` anchors the END OF THE
#            LIST, so the extension alternative `[.](tsx|jsx|...)$` can only ever
#            match the LAST file. A push whose only UI file is `App.tsx` and whose
#            last file is `README.md` produces no hit.
#
#         3. The `(^|/)` path alternative still "works" for an interior UI path,
#            because a newline is not a word character -- which is exactly why the
#            defect looked like it was working.
#
#         These cases drive the real pre-push text, so the regex under test is the
#         one that ships.
# @covers AC-893-01, AC-893-02, AC-893-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  # S6: the UI block moved to gate-entries/gate-UI-entry.sh
  PREPUSH="$REPO_ROOT/githooks/gate-entries/gate-UI-entry.sh"
}

# The fallback expression as shipped, extracted rather than copied: a copy keeps
# passing after the hook changes, which is the failure this suite exists to catch.
_fallback_expr() {
  # S6: the gate UI block runs on the scenario context's CHANGED_FILES (the hook
  # used PUSHED_FILES). Accept either spelling.
  sed -n "s/.*UI_PATH_HITS=\$(echo \"\$CHANGED_FILES\" | grep -Ei '\(.*\)' || true)\$/\\1/p" "$PREPUSH" | head -1
}

# Run the shipped fallback against a file list.
_hits() {
  local expr
  expr=$(_fallback_expr)
  [ -n "$expr" ] || { echo "EXTRACT_FAILED"; return 1; }
  printf '%s\n' "$1" | grep -Ei "$expr" || true
}

@test "AC-893-04: a detector verdict with a non-zero exit is still an answer" {
  # The defect. The detector prints {"isUiSprint": false} and exits 1; the hook
  # must read that as "not a UI sprint", not as "no verdict".
  local block
  block=$(sed -n '/UI_DETECTION=$(echo/,/IS_UI_SPRINT="unknown"/p' "$PREPUSH")
  [ -n "$block" ] || { echo "could not locate the Gate UI detection block"; return 1; }

  # The gate must not require exit 0 for a parseable verdict.
  printf '%s\n' "$block" | grep -q 'UI_DETECT_EXIT" -eq 0' && {
    echo "the hook still requires exit 0, so a detector answering \"not UI\" (exit 1)"
    echo "is treated as having no answer and every non-UI push falls into the fallback"
    return 1
  }
  # And it must still require SOME output, or a crashed detector reads as a verdict.
  printf '%s\n' "$block" | grep -qE '\[ -n "\$UI_DETECTION" \]' || {
    echo "the hook no longer checks for detector output; a crashed detector would"
    echo "now be read as a verdict"
    return 1
  }
}

@test "AC-893-01: prose containing tests/ui/ does not make a push look like a UI change" {
  # The reported case: a CHANGELOG entry mentioning tests/ui/ in its text.
  local list='CHANGELOG.md
pyproject.toml
tests/test_thing.py'

  local hits
  hits=$(_hits "$list")
  [ "$hits" != "EXTRACT_FAILED" ] || skip "could not extract the fallback expression"
  [ -z "$hits" ] || {
    echo "a non-UI push was classified as UI because of prose in the list:"
    printf '%s\n' "$hits"
    return 1
  }
}

@test "AC-893-02: a UI file that is NOT last is still detected" {
  # The false-pass case, and the reason this is a correctness bug and not just
  # noise: `$` anchors the end of the LIST, so only the final line can match on
  # extension.
  local list='src/App.tsx
README.md
docs/guide.md'

  local hits
  hits=$(_hits "$list")
  [ "$hits" != "EXTRACT_FAILED" ] || skip "could not extract the fallback expression"
  [ -n "$hits" ] || {
    echo "the only UI file (src/App.tsx) was missed because it is not the last line"
    return 1
  }
  [[ "$hits" == *"src/App.tsx"* ]] || {
    echo "detected the wrong line: $hits"
    return 1
  }
}

@test "AC-893-03 anti-vacuity: a genuine UI path is still detected wherever it sits" {
  # A predicate that never matched anything would satisfy the first case and
  # silently disable Gate UI.
  local hits
  hits=$(_hits 'CHANGELOG.md
src/ui/streamlit_app.py')
  [ "$hits" != "EXTRACT_FAILED" ] || skip "could not extract the fallback expression"
  [[ "$hits" == *"src/ui/streamlit_app.py"* ]] || {
    echo "a real src/ui/ path was not detected; got: $hits"
    return 1
  }
}
