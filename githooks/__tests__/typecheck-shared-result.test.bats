#!/usr/bin/env bats
# @test REQ-CHECK-TSC-SHARED
# @intent One run must compile the TypeScript program at most once. The
#         orchestrator's `tsc` check may already have run; gate-1 reuses that
#         result through XP_GATE_TSC_RESULT instead of spawning tsc again.
#         A missing/invalid/error shared result falls back to a real run and
#         never becomes a silent pass.
# @covers AC-CHECK-SHARED-01 AC-CHECK-SHARED-02
setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/typecheck.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK/src/__tests__"
  printf 'export const a = 1;\n' > "$WORK/a.ts"
  printf '{}\n' > "$WORK/package.json"
}

@test "AC-CHECK-SHARED-01: a clean shared result is reused without spawning tsc" {
  printf '{"check":"tsc","mode":"full","status":"clean","errors":0,"warnings":0,"findings":[],"duration_ms":1,"detail":"ok"}\n' > "$WORK/clean.json"
  run bash -c "cd '$WORK' && XP_GATE_TSC_RESULT='$WORK/clean.json' bash -c 'source \"$LIB\"; run_typescript_typecheck'"
  [ "$status" -eq 0 ]
  [[ "$output" == *"shared run result"* ]]
}

@test "AC-CHECK-SHARED-02: findings result blocks; error/missing result falls back (never clean)" {
  printf '{"check":"tsc","mode":"full","status":"findings","errors":1,"warnings":0,"findings":[{"file":"a.ts","line":1,"severity":"error","message":"bad"}],"duration_ms":1,"detail":"bad"}\n' > "$WORK/find.json"
  run bash -c "cd '$WORK' && XP_GATE_TSC_RESULT='$WORK/find.json' bash -c 'source \"$LIB\"; run_typescript_typecheck'"
  [ "$status" -eq 1 ]

  printf '{"check":"tsc","mode":"full","status":"error","errors":0,"warnings":0,"findings":[],"duration_ms":1,"detail":"boom"}\n' > "$WORK/err.json"
  run bash -c "cd '$WORK' && XP_GATE_TSC_RESULT='$WORK/err.json' bash -c 'source \"$LIB\"; run_typescript_typecheck'"
  [[ "$output" == *"not usable"* ]]

  run bash -c "cd '$WORK' && XP_GATE_TSC_RESULT='$WORK/absent.json' bash -c 'source \"$LIB\"; run_typescript_typecheck'"
  [[ "$output" != *"shared run result"* ]]
}
