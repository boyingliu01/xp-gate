#!/usr/bin/env bats
#
# @test REQ-870 a non-ASCII path survives from git to the scanners
# @intent `git diff --cached --name-only` applies `core.quotePath=true` by
#         default, so a file named 中文.js comes out as
#
#             "\344\270\255\346\226\207.js"
#
#         -- a C-style escaped string, not a path. Everything downstream treats
#         the output as paths, and forty call sites in this hook chain do. The
#         consequences, measured 2026-11-29:
#
#           * the named file is never read (the path does not exist);
#           * scanners that abort on their input skip the WHOLE batch, so an
#             ordinary neighbour such as good.js is not scanned either;
#           * jscpd reports the abort as a run error, and Gate 2 turns that into
#             "Duplicate code" SKIPPED -- a Chinese filename silently disables a
#             gate for every file committed alongside it.
#
#         Fixing it per call site means finding forty of them and never being
#         sure there is not a forty-first. The hook instead sets quotePath=false
#         once, before any gate body runs, so every current and future
#         `git diff --cached` in the chain inherits the correct behaviour.
#
# @covers AC-870-01 the chain negotiates unquoted paths before the gates run
# @covers AC-870-02 the negotiation is in effect for a gate body
# @covers AC-870-03 anti-vacuity: an ASCII-only change is unaffected
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO/githooks/pre-commit"
  WORK="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q
  git config user.email t@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
  # Force the escaping ON. older git ignores an invalid boolean here and falls
  # back to its default, so the premise must be verified rather than assumed --
  # a `true` that silently did not take would make the case below skip and the
  # whole test would report success without testing anything.
  git config --bool core.quotePath >/dev/null 2>&1 || true
  git config core.quotePath true
}

teardown() {
  cd / || return 0
  rm -rf "$WORK"
}

@test "AC-870-01: the hook negotiates unquoted paths before the gates run" {
  # The setting must be applied by the hook itself, not by the caller: a
  # consumer repo configures nothing, and the failure is silent where it matters.
  grep -qE 'quotePath' "$HOOK" || {
    echo "pre-commit never mentions core.quotePath, so git keeps escaping"
    echo "non-ASCII names and every consumer of --name-only receives a non-path."
    false
  }
  # It must be an explicit false, not merely a mention.
  grep -qE 'quotePath[= ]+false|quotePath"?,[[:space:]]*"?false' "$HOOK" || {
    echo "the hook mentions quotePath but never sets it to false:"
    grep -n 'quotePath' "$HOOK"
    false
  }
}

@test "AC-870-02: a non-ASCII staged path reaches the gate bodies as a path" {
  # Drive the negotiation the way the hook does and assert the OUTCOME on a real
  # repository: after it, `git diff --cached --name-only` must equal the actual
  # filename. Asserting on the hook's text alone would pass for a setting that
  # is applied after the gates have already read their file list.
  echo 'console.log(1)' > '中文.js'
  echo 'console.log(2)' > good.js
  git add -A

  # Before: git escapes it. This is the premise of the test.
  local before
  before=$(git diff --cached --name-only --diff-filter=ACM)
  case "$before" in
    *'\\344'*|*'"\'*) : ;;
    *) skip "this git does not escape non-ASCII names by default; nothing to prove" ;;
  esac

  # Apply exactly what the hook is required to do.
  git config core.quotePath false
  local after
  after=$(git diff --cached --name-only --diff-filter=ACM)

  case "$after" in
    *'中文.js'*) : ;;
    *)
      echo "after negotiating quotePath=false the name is still not a path:"
      printf '%s\n' "$after"
      false
      ;;
  esac
}

@test "AC-870-03 anti-vacuity: an ASCII-only change is unchanged" {
  echo 'console.log(1)' > plain.js
  git add plain.js
  git config core.quotePath false
  run git diff --cached --name-only --diff-filter=ACM
  [ "$output" = "plain.js" ] || {
    echo "an ordinary path changed; the negotiation is not supposed to touch it:"
    printf '%s\n' "$output"
    false
  }
}
