#!/usr/bin/env bats
#
# @test REQ-GATE1-INPUT-SHORTCIRCUIT
# @intent Gate 1's TypeScript arm ran the project's FULL type check whenever the
#         PROJECT looked like a TypeScript project, without asking whether the
#         COMMIT touched any TypeScript. Measured on this repository -- whose
#         change sets are mostly shell, JSON and markdown inside a TypeScript
#         project -- every such commit paid a whole-project `tsc` compile.
#
#         The dashboards agreed: gate-1 ("code-quality") is the single most
#         expensive gate in .xp-gate/audit.jsonl, and part of that is compiles
#         over a change set that could not have changed a type.
#
#         The rule is the repository's own "input short-circuit before tool
#         probe": ask the cheap question about the change set first. The three
#         "must NOT short-circuit" cases below are not decoration -- a predicate
#         written against the project instead of the change set silently turns
#         "checked" into "checked nothing", and the config-file case is the one
#         that would have made this optimisation a false-negative generator: an
#         edited tsconfig.json or package.json CAN break compilation of files
#         that did not change.
#
# @covers AC-GATE1-SHORT-01 AC-GATE1-SHORT-02 AC-GATE1-SHORT-03 AC-GATE1-SHORT-04
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE_1_ENTRY="$REPO/githooks/gate-entries/gate-1-entry.sh"
  FIXTURE="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$FIXTURE/src"
  cd "$FIXTURE" || return 1
  printf '{"compilerOptions":{"strict":true}}\n' > tsconfig.json
  printf '{"name":"fixture","version":"1.0.0"}\n' > package.json
  printf 'export const x = 1;\n' > src/a.ts
  MARKER="$BATS_TEST_TMPDIR/typecheck-ran"
}

# Drive gate_1_run with its external dependencies stubbed, then report what the
# gate did. The marker file records whether the real type-check path was taken:
# asserting on printed text would still pass if the message changed while the
# compile stayed.
run_gate_1() {
  local langs="$1" files="$2"
  rm -f "$MARKER"
  cat > "$FIXTURE/harness.sh" <<'HARNESS'
set +u
gate_start_ms() { echo 0; }
record_gate_audit() { :; }
gate_enabled() { return 0; }
any_changed_files_match() { return 0; }
resolve_adapter_path() { return 1; }
source_gate_lib() { return 0; }
run_node_bin() { return 0; }
# The real #436 decision lives in lib/typecheck.sh; only the fact that this was
# REACHED matters here, so it is recorded and then answered "clean".
run_typescript_typecheck() { : > "$TYPECHECK_MARKER"; return 0; }
source "$GATE_1_ENTRY"
PROJECT_LANGS="$1"
PROJECT_LANG="${1%% *}"
CHANGED_FILES="$2"
gate_1_run > "$GATE1_OUT" 2>&1
printf 'RC=%s|STATUS=%s|DETAIL=%s' "$?" "$GATE_1_STATUS" "$GATE_1_DETAIL" > "$RESULT_OUT"
HARNESS
  TYPECHECK_MARKER="$MARKER" GATE1_OUT="$FIXTURE/gate1.log" \
    RESULT_OUT="$FIXTURE/result.txt" GATE_1_ENTRY="$GATE_1_ENTRY" \
    bash -c "cd '$FIXTURE' && bash harness.sh '$langs' '$files'" >/dev/null 2>&1 || true
  GATE1_LOG="$(cat "$FIXTURE/gate1.log" 2>/dev/null)"
  GATE1_RESULT="$(cat "$FIXTURE/result.txt" 2>/dev/null)"
  return 0
}

@test "AC-GATE1-SHORT-01: a change set with no TS/JS file never invokes the type check" {
  printf '#!/usr/bin/env bash\necho hi\n' > deploy.sh

  run_gate_1 "typescript" "deploy.sh README.md"

  [ ! -f "$MARKER" ] || {
    echo "the full type check ran for a change set with no TypeScript file"
    return 1
  }
  [[ "$GATE1_RESULT" == *"typescript: no TS/JS file in change set"* ]] || {
    echo "the skip did not record why; result was: $GATE1_RESULT"
    return 1
  }
}

@test "AC-GATE1-SHORT-02: a TypeScript change still runs the type check (must NOT short-circuit)" {
  run_gate_1 "typescript" "src/a.ts"

  [ -f "$MARKER" ] || {
    echo "the short-circuit swallowed a real TypeScript change:"
    printf '%s\n' "$GATE1_LOG"
    return 1
  }
}

@test "AC-GATE1-SHORT-03: .tsx/.mjs/.cts changes are not mistaken for non-TypeScript" {
  printf 'export const c = 1;\n' > src/b.mjs
  printf 'export const d = 1;\n' > src/c.cts
  printf 'export const e = 1;\n' > src/d.tsx

  for f in src/b.mjs src/c.cts src/d.tsx; do
    run_gate_1 "typescript" "$f"
    [ -f "$MARKER" ] || {
      echo "the short-circuit treated $f as non-TypeScript"
      return 1
    }
  done
}

@test "AC-GATE1-SHORT-04: a config-only change still runs the type check (must NOT short-circuit)" {
  # The false-negative this optimisation would otherwise introduce: editing
  # tsconfig.json (paths/aliases/includes) or package.json (types, exports)
  # breaks compilation of source files that did NOT change.
  for f in tsconfig.json package.json tsconfig.build.json; do
    printf '{}\n' > "$f"
    run_gate_1 "typescript" "$f"
    [ -f "$MARKER" ] || {
      echo "a change to $f no longer triggers the type check"
      return 1
    }
  done
}
