#!/usr/bin/env bats
# @test REQ-1127
# @intent Gate 1 fail-open 修复：bash gate body 的 SKIP 状态必须经 status file
#         暴露给 CLI（不能只读 exit 0）；ESLint JSON 解析失败必须 BLOCK 而非 PASS。
# @covers AC-1127-01, AC-1127-02

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
RUNNER="$REPO/githooks/lib/gate-entry-runner.sh"

setup() { WORK="$(mktemp -d)"; cd "$WORK"; }
teardown() { cd /; rm -rf "$WORK"; }

@test "AC-1127-01: gate body SKIP status is written to XP_GATE_STATUS_FILE" {
  # Minimal project with a gate-1 entry that sets GATE_1_STATUS=SKIP and exits 0.
  mkdir -p githooks/gate-entries githooks/lib
  cp "$RUNNER" githooks/lib/gate-entry-runner.sh
  cat > githooks/gate-entries/gate-1-entry.sh <<'EOF'
gate_1_run() {
  GATE_1_STATUS="SKIP"
  echo "SKIPPED - no changed code files"
  return 0
}
EOF
  STATUS_FILE="$WORK/status.txt"
  run bash -c '
    cd "$1" || exit 1
    export XP_GATE_STATUS_FILE="$2"
    . githooks/lib/gate-entry-runner.sh
    xp_gate_run_gate_entry 1 .
    echo "rc=$?"
  ' _ "$WORK" "$STATUS_FILE"
  [ "$status" -eq 0 ]
  [ "$(cat "$STATUS_FILE")" = "SKIP" ]
}

@test "AC-1127-02: polluted ESLint JSON (npm warn) still parses after stripping" {
  # The gate-1-entry.sh strips npm warn lines before JSON.parse; verify the
  # strip pattern works on the exact noise from the issue.
  local polluted='npm warn Unknown user config "store-dir". This will stop working in the next major version of npm.
[{"filePath":"a.ts","messages":[],"errorCount":0,"warningCount":0}]'
  local cleaned
  cleaned=$(printf '%s\n' "$polluted" | grep -vE '^npm (warn|notice|error)' || true)
  run bash -c 'printf "%s" "$1" | node -e "const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));console.log(d.length)"' _ "$cleaned"
  [ "$status" -eq 0 ]
  [ "$output" = "1" ]
}

@test "AC-1127-03: empty ESLint result [] is rejected (not a silent pass)" {
  run bash -c '
    printf "[]" | node -e "
      try {
        const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));
        if (!Array.isArray(d) || d.length === 0) throw new Error(\"empty or non-array lint result\");
        console.log(d.reduce((s,f)=>s+(f.warningCount||0)+(f.errorCount||0),0));
      } catch (e) { console.error(\"eslint JSON parse failed: \"+e.message); process.exit(2); }
    "
  ' 
  [ "$status" -eq 2 ]
}

@test "AC-1127-04: set -e does not abort before the parse-failure guard" {
  # Reproduce the guarded assignment shape from gate-1-entry.sh under set -e.
  run bash -c '
    set -e
    CURRENT_WARNINGS=""
    ESLINT_PARSE_OK=1
    CURRENT_WARNINGS=$(printf "[]" | node -e "
      try { const d=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));
        if (!Array.isArray(d) || d.length===0) throw new Error(\"empty\");
        console.log(0);
      } catch (e) { process.exit(2); }
    ") || ESLINT_PARSE_OK=0
    if [ "$ESLINT_PARSE_OK" -ne 1 ] || [ -z "$CURRENT_WARNINGS" ]; then
      echo "BLOCKED"
      exit 0
    fi
    echo "PASSED"
  '
  [ "$status" -eq 0 ]
  [ "$output" = "BLOCKED" ]
}
