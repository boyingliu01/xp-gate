#!/usr/bin/env bats
# @test REQ-GATE9-INPUT-SHORTCIRCUIT
# @intent G-BUILD's TypeScript half spawned the build-integrity checker whenever the
#         PROJECT had package.json + tsconfig.json, without looking at the CHANGE
#         SET. Measured on this repository's own audit journal: of 1047 gate-9
#         rows, the rows whose change set carried no TypeScript file either wait
#         out a full `tsx` run for nothing, or -- when the checker is skipped --
#         produce no verdict at all for files that were never TypeScript.
#         The rule this pins is the repository's "input short-circuit before tool
#         probe": ask the cheap question about the change set first. The
#         companion assertions exist because that predicate is one keystroke away
#         from "check nothing, always": a `.ts` change must still run the checker,
#         and a failing checker must still record BLOCK.
# @covers AC-GATE9-SHORT-01 AC-GATE9-SHORT-02 AC-GATE9-SHORT-03 AC-GATE9-SHORT-04

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-9-entry.sh"
  PROJ="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$PROJ/src/build-integrity"
  cd "$PROJ" || return 1
  : > package.json
  : > tsconfig.json
  : > src/build-integrity/gate-10.ts
  TSX_MARKER="$BATS_TEST_TMPDIR/tsx-ran"
}

# Drive gate_9_run with the toolchain stubbed. The marker file records whether the
# checker was really spawned -- asserting on printed text alone would pass if the
# message changed while the work stayed.
#   $1 = CHANGED_FILES, $2 = checker exit code, $3 = PROJECT_LANGS
run_gate9() {
  local changed="$1" tsx_rc="$2" langs="${3:-typescript}"
  rm -f "$TSX_MARKER"
  G9_CHANGED="$changed" G9_TSX_RC="$tsx_rc" G9_LANGS="$langs" \
  G9_MARKER="$TSX_MARKER" G9_PROJ="$PROJ" G9_ENTRY="$ENTRY" bash -c '
    source "$G9_ENTRY" 2>/dev/null
    PROJECT_LANG=typescript
    PROJECT_LANGS="$G9_LANGS"
    DOCS_ONLY_COMMIT=false
    PROJECT_ROOT="$G9_PROJ"
    CHANGED_FILES="$G9_CHANGED"
    gate_enabled() { return 0; }
    to_native_path() { printf "%s" "$1"; }
    gate_start_ms() { date +%s%3N; }
    record_gate_audit() { :; }
    run_tsx() { : > "$G9_MARKER"; return "$G9_TSX_RC"; }
    gate_9_run
    echo "GATE9_RC=$?"
  ' 2>&1
}

@test "AC-GATE9-SHORT-01: a change set with no TypeScript file never spawns the checker" {
  # .java is a language G-BUILD has a separate (Java) half for; it must not be
  # routed into the TypeScript checker to be compiled as a .ts graph.
  run run_gate9 "src/Main.java README.md" 0

  [ ! -f "$TSX_MARKER" ] || {
    echo "the build-integrity checker ran for a change set with no TypeScript file"
    return 1
  }
}

@test "AC-GATE9-SHORT-02: a TypeScript change still runs the checker (must NOT short-circuit)" {
  run run_gate9 "src/a.ts" 0

  [ -f "$TSX_MARKER" ] || {
    echo "the short-circuit swallowed a real TypeScript change:"
    printf '%s\n' "$output"
    return 1
  }
  [[ "$output" == *"GATE9_RC=0"* ]]
}

@test "AC-GATE9-SHORT-03: a failing checker on a TypeScript change still blocks" {
  run run_gate9 "src/a.ts" 1

  [ -f "$TSX_MARKER" ]
  [[ "$output" == *"GATE9_RC=1"* ]] || {
    echo "a failing build integrity check no longer blocks:"
    printf '%s\n' "$output" | tail -5
    return 1
  }
}

@test "AC-GATE9-SHORT-04: the skip reason names the TypeScript half, not a language G-BUILD never checks" {
  # When no half applies, the recorded reason must not imply that TypeScript was
  # built. This is the "not checked must never read as checked" rule, applied to
  # the short-circuit's own announcement.
  local audit="$BATS_TEST_TMPDIR/audit.txt"
  : > "$audit"
  G9_AUDIT="$audit" G9_PROJ="$PROJ" G9_ENTRY="$ENTRY" bash -c '
    source "$G9_ENTRY" 2>/dev/null
    PROJECT_LANG=typescript
    PROJECT_LANGS="typescript"
    DOCS_ONLY_COMMIT=false
    PROJECT_ROOT="$G9_PROJ"
    CHANGED_FILES="src/Main.java"
    gate_enabled() { return 0; }
    to_native_path() { printf "%s" "$1"; }
    gate_start_ms() { date +%s%3N; }
    record_gate_audit() { printf "%s|%s\n" "$3" "${6:-}" >> "$G9_AUDIT"; }
    run_tsx() { return 0; }
    gate_9_run >/dev/null 2>&1
  '

  grep -q '^SKIP|' "$audit" || {
    echo "expected a SKIP row; journal was:"
    cat "$audit"
    return 1
  }
  grep -q 'typescript:no_ts_in_change_set' "$audit" || {
    echo "the journal did not say why the TypeScript half was skipped; it said:"
    cat "$audit"
    return 1
  }
}
