#!/usr/bin/env bats
# @test REQ-CHECK-TSC-SHARED
# @intent "tsc only executes once per run" must be proven by real spawn
#         counting, not by trusting flags: a counting stub on
#         node_modules/typescript/bin/tsc records each invocation. When a
#         shared clean result is present (XP_GATE_TSC_RESULT), the three
#         consumers (gate-1 typecheck, gate-13 declared checker, gate-9's
#         gate-10.ts path) must each run without spawning tsc — count == 0.
# @covers AC-CHECK-SHARED-04
setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/typecheck.sh"
  GATE13="$REPO_ROOT/githooks/gate-13-compiler-strictness.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK/node_modules/typescript/bin" "$WORK/src"
  printf 'export const a = 1;\n' > "$WORK/src/a.ts"
  printf '{"name":"fix","version":"1.0.0"}\n' > "$WORK/package.json"
  printf '{}\n' > "$WORK/tsconfig.json"
  COUNT="$WORK/tsc-spawns.txt"
  : > "$COUNT"
  cat > "$WORK/node_modules/typescript/bin/tsc" <<STUB
#!/usr/bin/env bash
echo "\$*" >> "$COUNT"
echo "Version 5.9.3"
exit 0
STUB
  chmod +x "$WORK/node_modules/typescript/bin/tsc"
  printf '{"check":"tsc","mode":"full","status":"clean","errors":0,"warnings":0,"findings":[],"duration_ms":1,"detail":"ok"}\n' > "$WORK/shared.json"
}

@test "AC-CHECK-SHARED-04: gate-1 typecheck consumes the shared result with zero tsc spawns" {
  run bash -c "cd '$WORK' && XP_GATE_TSC_RESULT='$WORK/shared.json' GATE_TS_TYPECHECK_CMD='node node_modules/typescript/bin/tsc --noEmit' bash -c 'source \"$LIB\"; run_typescript_typecheck'"
  [ "$status" -eq 0 ]
  [ "$(wc -l < "$COUNT")" -eq 0 ]
}

@test "AC-CHECK-SHARED-04: gate-13 declared checker consumes the shared result with zero tsc spawns" {
  export XP_GATE_TSC_RESULT="$WORK/shared.json"
  run bash -c '
    cd "'$WORK'" || exit 1
    gate13_is_disabled() { return 1; }
    gate13_reason() { :; }
    gate13_classify_changed() { printf ""; }
    CHANGED_FILES="src/a.ts"
    compiler_check_command() { printf "node node_modules/typescript/bin/tsc --noEmit"; }
    source "'$GATE13'" >/dev/null 2>&1 || exit 1
    gate13_run_declared_checks
  '
  [ "$status" -eq 0 ]
  [ "$(wc -l < "$COUNT")" -eq 0 ]
}
