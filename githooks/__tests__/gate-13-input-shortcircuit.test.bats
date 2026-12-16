#!/usr/bin/env bats
#
# @test REQ-GATE13-INPUT-SHORTCIRCUIT
# @intent Gate 13 ("compiler strictness") is the most expensive gate in this
#         repository's audit journal -- median 5.8 s, 56% of measured gate time --
#         and the bulk of it is `gate13_run_declared_checks` invoking the
#         TypeScript adapter's `tsc --noEmit --skipLibCheck` on EVERY commit,
#         including commits whose change sets contain no TypeScript at all.
#
#         The gate already knows how to ask "is there anything here for this arm?"
#         -- gate13_run_cpp_analysis and gate13_run_analyzer both short-circuit on
#         an empty change set before probing a toolchain. The declared-check arm
#         never got the same treatment because an adapter declaration says WHAT to
#         run, not WHAT IT READS.
#
#         So the adapter gains one more declaration, `compiler_check_inputs`, an
#         ERE matched against the change set. That keeps the repository rule
#         ("declare capabilities on the adapter, never enumerate language names" --
#         a list here can only contain what someone remembered) while letting the
#         gate skip work it can prove is unnecessary.
#
#         The default is the safe side: an adapter that declares no inputs has its
#         checker run, exactly as before. AC-GATE13-SHORTCIRCUIT-04 pins that, because
#         "no inputs declared" quietly becoming "never runs" is the failure mode
#         this whole repository keeps having to remove.
#
# @covers AC-GATE13-SHORTCIRCUIT-03 AC-GATE13-SHORTCIRCUIT-04 AC-GATE13-SHORTCIRCUIT-05 AC-GATE13-SHORTCIRCUIT-06 AC-GATE13-SHORTCIRCUIT-07
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO/githooks/adapters/gate-13-compiler-strictness.sh"
  WORK="$BATS_TEST_TMPDIR/w"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
}

# Source the gate with stubs, then run the declared-check arm. $1 is the change
# set; $2.. are extra definitions to evaluate before the arm runs.
run_declared() {
  local changed="$1" extra="${2:-}"
  run bash -c '
    cd "$1" || exit 1
    set -u
    gate13_is_disabled() { return 1; }
    gate13_reason() { printf "REASON:%s\n" "$1" >&2; }
    gate13_classify_changed() { printf ""; }
    CHANGED_FILES="$2"
    eval "$3"
    source "$4" >/dev/null 2>&1 || exit 1
    gate13_run_declared_checks
  ' _ "$WORK" "$changed" "$extra" "$GATE"
}

@test "AC-GATE13-SHORTCIRCUIT-03: a declared checker with no input in the change set never runs" {
  # The marker proves the COMMAND was not executed; asserting on the printed
  # reason alone would still pass if the message changed while the compile ran.
  local marker="$WORK/ran"
  rm -f "$marker"

  run_declared "docs/guide.md deploy.sh" "compiler_check_command() { printf 'sh -c \"touch $marker\"'; }; compiler_check_inputs() { printf '%s' '\.(ts|tsx)$'; }"

  [ -f "$marker" ] && {
    echo "the declared checker ran for a change set it declares no input for"
    return 1
  }
  [ "$status" -eq 4 ] || {
    echo "expected SKIP (4), got $status -- \"nothing to check\" must not read as a pass"
    printf '%s\n' "$output"
    return 1
  }
}

@test "AC-GATE13-SHORTCIRCUIT-04: a checker whose adapter declares NO inputs still runs (safe default)" {
  # The conservative direction. A new declaration that silently disabled every
  # adapter which had not adopted it would be the same defect as a predicate
  # written against the project instead of the change set.
  local marker="$WORK/ran2"
  rm -f "$marker"

  run_declared "docs/guide.md" "compiler_check_command() { printf 'sh -c \"touch $marker\"'; }"

  [ -f "$marker" ] || {
    echo "an adapter that declares no inputs had its checker skipped -- the safe default was inverted"
    printf '%s\n' "$output"
    return 1
  }
  [ "$status" -eq 0 ]
}

@test "AC-GATE13-SHORTCIRCUIT-05: a declared input in the change set still runs the checker" {
  local marker="$WORK/ran3"
  rm -f "$marker"

  run_declared "src/app.ts" "compiler_check_command() { printf 'sh -c \"touch $marker\"'; }; compiler_check_inputs() { printf '%s' '\.(ts|tsx)\$'; }"

  [ -f "$marker" ] || {
    echo "the short-circuit swallowed a change set the adapter declares as its input"
    printf '%s\n' "$output"
    return 1
  }
  [ "$status" -eq 0 ]
}

@test "AC-GATE13-SHORTCIRCUIT-06: the skip reason distinguishes 'no input' from 'no checker'" {
  # The two silences are different facts and used to collapse into one sentence.
  # The first implementation of this short-circuit did exactly that: the reason
  # was assigned inside `cmd=$(gate13_declared_checker)`, a command substitution,
  # so it died with the subshell and the gate reported "no compile-time checker
  # declared by this project's language adapter" while an adapter had declared
  # one. Asserting only the status let that through, so the text is pinned here.
  run_declared "docs/guide.md" "compiler_check_command() { printf 'true'; }; compiler_check_inputs() { printf '%s' '\\.(ts|tsx)$'; }"

  [[ "$output" == *"no input in this change set"* ]] || {
    echo "the skip did not say the checker had no input; output was:"
    printf '%s\n' "$output"
    return 1
  }
  [[ "$output" != *"No compile-time checker declared"* ]] || {
    echo "the skip claimed NO checker was declared, but one was:"
    printf '%s\n' "$output"
    return 1
  }
}

@test "AC-GATE13-SHORTCIRCUIT-07: the shipped TypeScript adapter declares what it reads" {
  # Without this declaration the gate keeps compiling on every commit and the
  # optimisation is inert. The pattern must cover the files that can break `tsc`
  # WITHOUT being sources: tsconfig.json and package.json.
  local adapter="$REPO/githooks/adapters/typescript.sh"
  grep -q '^compiler_check_inputs()' "$adapter" || {
    echo "the TypeScript adapter does not declare compiler_check_inputs"
    return 1
  }

  local pattern
  pattern=$(bash -c "source '$REPO/githooks/adapters/adapter-common.sh' 2>/dev/null; source '$adapter' >/dev/null 2>&1; compiler_check_inputs" 2>/dev/null)
  [ -n "$pattern" ] || { echo "compiler_check_inputs printed nothing"; return 1; }

  local f
  for f in src/a.ts src/b.tsx src/c.mts src/d.cts src/e.js src/f.mjs tsconfig.json package.json; do
    printf '%s\n' "$f" | grep -qE "$pattern" || {
      echo "the declared pattern does not treat $f as input: $pattern"
      return 1
    }
  done
  for f in README.md deploy.sh src/gate.ts.bak; do
    if printf '%s\n' "$f" | grep -qE "$pattern"; then
      echo "the declared pattern wrongly treats $f as input: $pattern"
      return 1
    fi
  done
}
