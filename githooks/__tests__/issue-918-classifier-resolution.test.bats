#!/usr/bin/env bats

# #918: a gate fragment must find its helper library from EVERY entry point.
#
# The fragment resolves `lib/file-classifier.sh` from a hard-coded candidate
# list. Two entries, in two files, had drifted apart:
#
#   gate-10.sh  checked  <dir>/lib/  AND  <dir>/hooks/lib/  AND  <repo>/githooks/lib/
#   gate-3.sh   checked  <dir>/lib/  AND                        <repo>/githooks/lib/
#
# `<dir>` is `<package>/` when the fragment is run from the package root (which
# is what `$XP/gate-3.sh` is). There the library lives at `<package>/hooks/lib/`,
# so gate-3 found nothing -- while gate-10, one file away, found it.
#
# What made it WORSE than "no output": the fragment's own refusal path is
#
#     if [ ! -f "$XP_FC_LIB" ]; then
#       echo "BLOCKED - source classifier missing ...; refusing to grade"
#       return 1
#     fi
#
# and `return` outside a function is a runtime error in a script that is
# EXECUTED rather than SOURCED. So the refusal did not refuse: bash printed
# `return: can only 'return' from a function or sourced script`, carried on with
# the library unset, and `xp_gate_ext_regex` expanded to the empty string --
# leaving `grep -E ""` to match NOTHING and the gate to report
#
#     ⏭️  SKIPPED - Complexity: no changed source files in this run
#
# for a project full of source files. A broken gate reported "nothing to check"
# instead of "I am broken", which is the shape this repository treats as P0.

setup() {
  REPO_ROOT="$BATS_TEST_DIRNAME/../.."
  # The PACKAGE-ROOT layout, which is what the issue actually ran: the script
  # sits beside `hooks/`, so its library is at `hooks/lib/` and NOT at `lib/`.
  # Testing the `adapters/` twin would not reproduce anything -- `../lib/` is
  # right there and the old candidate list finds it either way.
  FRAGMENT="$REPO_ROOT/githooks/gate-3.sh"
  FIXTURE=$(mktemp -d)
}

teardown() {
  rm -rf "$FIXTURE"
}

# A project with source files but no githooks/ of its own, which is every
# consumer repo. `git init` needs no hooks here: nothing is committed.
_make_project() {
  git -C "$FIXTURE" init -q
  mkdir -p "$FIXTURE/src"
  printf 'class A { int f() { return 1; } }\n' > "$FIXTURE/src/A.cs"
}

# Run the fragment the way the PACKAGE ROOT is executed: as a script, with
# GATE_DIR unset, from a directory that is neither the package nor a repo with
# githooks/. The library must still be found via the package's hooks/lib/.
_run_from_package_root() {
  # The fragment is designed to be SOURCED into the pre-commit hook, which
  # pre-defines a few helpers. This harness supplies the minimum the fragment
  # touches before it reaches the classifier -- otherwise the test measures the
  # harness's missing preamble instead of the resolution it is about (#660 is
  # the same seam on the CLI side).
  bash -c "
    cd '$FIXTURE'
    unset GATE_DIR
    now_ms() { node -e 'console.log(Date.now())'; }
    gate_start_ms() { now_ms; }
    record_gate_audit() { :; }
    xp_gate_detail_append() { :; }
    gate_enabled() { return 0; }
    export CHANGED_FILES='src/A.cs'
    source '$FRAGMENT'
  "
}

# ---------------------------------------------------------------------------
# AC-918-01: the library resolves from the package-root entry point.
# ---------------------------------------------------------------------------

@test "#918 AC-918-01: gate-3 resolves its helper library in an INSTALLED layout" {
  # Reproduce the reported environment exactly: an installed package has
  #     <pkg>/gate-3.sh
  #     <pkg>/hooks/lib/file-classifier.sh
  # and NO <pkg>/lib/. Pointing the test at the repository's own `githooks/`
  # would not reproduce it -- `githooks/lib/` is one level up and the old
  # candidate list finds it there, so the bug hides behind the developer layout.
  mkdir -p "$FIXTURE/pkg/hooks/lib"
  cp "$REPO_ROOT/githooks/gate-3.sh" "$FIXTURE/pkg/gate-3.sh"
  cp "$REPO_ROOT/githooks/lib/file-classifier.sh" "$FIXTURE/pkg/hooks/lib/file-classifier.sh"
  cp "$REPO_ROOT/githooks/lib/require-lib.sh" "$FIXTURE/pkg/hooks/lib/require-lib.sh"
  _make_project

  run bash -c "
    cd '$FIXTURE'
    unset GATE_DIR
    now_ms() { node -e 'console.log(Date.now())'; }
    gate_start_ms() { now_ms; }
    record_gate_audit() { :; }
    xp_gate_detail_append() { :; }
    gate_enabled() { return 0; }
    export CHANGED_FILES='src/A.cs'
    source '$FIXTURE/pkg/gate-3.sh'
  "

  [[ "$output" != *"command not found"* ]]
  [[ "$output" != *"No such file or directory"* ]]
  [[ "$output" != *"classifier missing"* ]]
}

# ---------------------------------------------------------------------------
# AC-918-02: a missing library refuses, it does not report "nothing to check".
# ---------------------------------------------------------------------------

@test "#918 AC-918-02: a missing classifier is a refusal, never a clean skip" {
  _make_project
  # Point GATE_DIR somewhere empty AND hide the package copy by running the
  # fragment through a temp copy whose sibling lib/ does not exist.
  mkdir -p "$FIXTURE/isolated"
  cp "$FRAGMENT" "$FIXTURE/isolated/gate-3.sh"

  run bash -c "
    cd '$FIXTURE'
    export GATE_DIR='$FIXTURE/nowhere'
    export CHANGED_FILES='src/A.cs'
    source '$FIXTURE/isolated/gate-3.sh'
    gate_3_run
  "

  # Either it refuses loudly, or it found the library legitimately. What must
  # NEVER happen is a substantive skip that blames the project's file set.
  if [[ "$output" == *"no changed source files"* ]]; then
    [[ "$output" == *"classifier missing"* || "$output" == *"BLOCKED"* ]]
  fi
}

# ---------------------------------------------------------------------------
# AC-918-03: every fragment that needs the library agrees on where it lives.
# ---------------------------------------------------------------------------

@test "#918 AC-918-03: every fragment uses the ONE shared resolver" {
  # The duplication WAS the defect: six copies of a candidate list, two of which
  # had drifted (gate-3 and gate-4 never looked in hooks/lib/). Asserting "the
  # hooks/lib string appears" was not enough -- gate-10's COMMENT quotes the
  # path, which satisfied a naive grep while proving nothing.
  #
  # The invariant now is structural: no fragment builds its own candidate list.
  # A new fragment either uses require-lib.sh or fails here.
  local offenders=""
  for f in "$REPO_ROOT"/githooks/adapters/gate-*.sh "$REPO_ROOT"/githooks/gate-*.sh; do
    [ -f "$f" ] || continue
    grep -q 'file-classifier' "$f" || continue
    # A hand-rolled candidate list is a line that ASSIGNS XP_FC_LIB from a path.
    if grep -qE '^[[:space:]]*XP_FC_LIB=.*file-classifier' "$f"; then
      offenders="$offenders $(basename "$f")"
    fi
    grep -q 'xp_gate_require_lib' "$f" || offenders="$offenders $(basename "$f"):no-shared-resolver"
  done

  [ -z "$offenders" ] || {
    echo "fragments not using the shared resolver:$offenders"
    return 1
  }
}

@test "#918 AC-918-03b: anti-vacuity — the scan actually examined fragments" {
  local n
  n=$(grep -l 'file-classifier\.sh' "$REPO_ROOT"/githooks/adapters/gate-*.sh 2>/dev/null | wc -l)
  [ "$n" -ge 2 ] || {
    echo "expected at least 2 fragments to reference the classifier, found $n"
    return 1
  }
}
