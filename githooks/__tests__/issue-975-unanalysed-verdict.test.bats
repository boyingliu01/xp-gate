#!/usr/bin/env bats
# @test REQ-975 An unanalysed language must not be reported as a PASS.
#
# @intent Measured on xp-gate 0.41.140 with a single PHP file:
#
#             $ xp-gate principles application/models/Token.php
#             ✓ No violations found in the files that were analysed
#             ⚠️  NOT ANALYSED: php — an adapter exists ... These files were not
#                 checked; their absence from the list above is not a pass.
#             Files checked: 1
#             Rules run: 21
#             (exit 0)
#
#         The notice is honest, and the CONCLUSION contradicts it: exit 0, and the
#         hook path records
#
#             {"name":"Clean Code + SOLID","status":"PASS","reason":"unanalysed:php"}
#
#         A PHP-only project is therefore a project Gate 4 never evaluates while CI
#         shows green. Same family as every other entry in this repository: "not
#         checked" must not be indistinguishable from "passed".
#
#         The distinction the verdict layer needs is: SOME files analysed (a PASS
#         that covers the rest is true) vs NO file analysed (nothing was measured).
#         The fix counts unanalysed FILES in the summary and turns the all-unanalysed
#         case into a not-measured verdict -- SKIP in the gate, exit 2 from the
#         checker -- while a mixed run keeps PASS with the reason.
#
# @covers AC-975-01, AC-975-02, AC-975-03, AC-975-04, AC-975-05
#
# ASCII only.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  FIX="$BATS_TEST_TMPDIR/fix"
  mkdir -p "$FIX"
}

teardown() {
  rm -rf "$FIX" 2>/dev/null || true
}

# Source gate-4.sh with a stubbed run_tsx so the verdict is driven purely by the
# payload and exit status we choose, independent of whether tsx works here.
run_gate_with_exit() {
  local exit_status="$1" payload="$2"
  (
    set -u
    gate_start_ms() { echo 0; }
    record_gate_audit() { :; }
    PROJECT_LANG="typescript"
    CHANGED_FILES="src/test.ts"
    GATE_4_STATUS=""
    GATE_4_REASON=""
    WARNING_COUNT=0
    PRINCIPLES_FILES="src/test.ts"
    PRINCIPLES_DIR="src/principles"
    run_tsx() {
      printf '%s' "$payload" > "${PRINCIPLES_JSON:?gate set no output path}"
      return "$exit_status"
    }
    # shellcheck disable=SC1091
    source "$REPO_ROOT/githooks/gate-4.sh"
    printf 'STATUS=%s\nREASON=%s\n' "$GATE_4_STATUS" "${GATE_4_REASON:-}"
  )
}

PAYLOAD_PHP_ONLY='{
  "violations": [],
  "summary": {
    "totalViolations": 0, "errorCount": 0, "warningCount": 0, "infoCount": 0,
    "filesChecked": 1, "rulesRun": 21,
    "unanalysedLanguages": ["php"],
    "unanalysedFiles": 1
  }
}'

PAYLOAD_MIXED='{
  "violations": [],
  "summary": {
    "totalViolations": 0, "errorCount": 0, "warningCount": 0, "infoCount": 0,
    "filesChecked": 2, "rulesRun": 21,
    "unanalysedLanguages": ["php"],
    "unanalysedFiles": 1
  }
}'

PAYLOAD_CLEAN='{
  "violations": [],
  "summary": {
    "totalViolations": 0, "errorCount": 0, "warningCount": 0, "infoCount": 0,
    "filesChecked": 1, "rulesRun": 21,
    "unanalysedLanguages": [],
    "unanalysedFiles": 0
  }
}'

@test "AC-975-01: the summary counts unanalysed files" {
  printf '<?php\nfunction f($a) { return $a; }\n' > "$FIX/token.php"
  run bash -c "cd '$REPO_ROOT/src/npm-package' && node '$REPO_ROOT/src/npm-package/bin/xp-gate.js' principles '$FIX/token.php' --format json 2>&1"
  # JSON on stdout (stderr may carry warnings): find the summary object.
  local summary
  summary=$(printf '%s' "$output" | tr -d '\n' | sed -n 's/.*"summary":\([^}]*}\).*/\1/p')
  [ -n "$summary" ] || {
    echo "no summary in output: $output"
    return 1
  }
  printf '%s' "$summary" | grep -q '"unanalysedFiles": *1' || {
    echo "summary does not count the unanalysed PHP file: $summary"
    return 1
  }
}

@test "AC-975-02: a PHP-only run does not exit as a pass" {
  printf '<?php\nfunction f($a) { return $a; }\n' > "$FIX/token.php"
  run bash -c "cd '$REPO_ROOT/src/npm-package' && node '$REPO_ROOT/src/npm-package/bin/xp-gate.js' principles '$FIX/token.php' --format json 2>&1"
  [ "$status" -ne 0 ] || {
    echo "a run where no rule could read any file exited 0 (a pass):"
    printf '%s' "$output" | tail -5
    return 1
  }
}

@test "AC-975-03: gate-4 records all-unanalysed as SKIP, not PASS" {
  run run_gate_with_exit 2 "$PAYLOAD_PHP_ONLY"
  [[ "$output" == *"STATUS=SKIP"* ]] || {
    echo "expected STATUS=SKIP for an all-unanalysed run, got: $output"
    return 1
  }
  [[ "$output" == *"php"* ]] || {
    echo "the reason/notice must name the unanalysed language: $output"
    return 1
  }
  [[ "$output" != *"PASSED"* ]] || {
    echo "an all-unanalysed run still printed PASSED: $output"
    return 1
  }
}

@test "AC-975-04: a mixed run keeps PASS and names the unanalysed language (reverse judgement)" {
  run run_gate_with_exit 0 "$PAYLOAD_MIXED"
  [[ "$output" == *"STATUS=PASS"* ]] || {
    echo "a run that analysed one of two files must still PASS: $output"
    return 1
  }
  [[ "$output" == *"php"* ]] || {
    echo "the unanalysed language must still be named: $output"
    return 1
  }
}

@test "AC-975-05: a fully analysed clean run still PASSES (reverse judgement)" {
  run run_gate_with_exit 0 "$PAYLOAD_CLEAN"
  [[ "$output" == *"STATUS=PASS"* ]] || {
    echo "a fully analysed clean run must PASS: $output"
    return 1
  }
}
