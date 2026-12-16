#!/usr/bin/env bats
# @test REQ-TYPECHECK-TESTFILE-PROBE
# @intent Gate 1's #293 test-file pass first asks "does tsconfig.json already
#         type-check test files?" and only runs the extra pass when the answer is
#         no. It asked that by running a FULL `tsc --listFiles` compile and
#         grepping the file list -- a second whole-project compile on every commit,
#         paid only to learn a fact about the config. `tsc --showConfig` answers the
#         same question from the resolved config in ~0.1 s instead of ~4-9 s.
#         This test pins the cheap enumeration AND the two things it must not
#         break: a config whose `include` covers test files still skips the extra
#         pass (over-applying the pass is the pre-existing bug this guard exists
#         for), and a config that excludes them still gets them checked.
# @covers AC-TYPECHECK-PROBE-01 AC-TYPECHECK-PROBE-02 AC-TYPECHECK-PROBE-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/typecheck.sh"
  WORK="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$WORK/src/app/__tests__"
  cd "$WORK" || return 1
  printf '{}\n' > "$WORK/package.json"
}

# The assertions are about WHICH tsc invocation the lib chooses, so a stub
# compiler is enough and keeps the suite independent of the machine's TypeScript.
# It answers the two enumerations the lib may use and records its argv.
#
# The --showConfig branch reproduces tsc's REAL document rather than a bare file
# path. That shape is the point: the resolved config echoes `include` and
# `exclude` too, and `exclude` is where a project writes "src/**/__tests__/**".
# A probe that greps the whole document therefore finds the word __tests__ in the
# config that EXCLUDES those files and answers "already covered" -- which is how
# this optimisation first shipped broken, and why AC-436-09c sets STUB_TS_EXCLUDE
# to exactly that pattern.
install_stub_tsc() {
  mkdir -p "$WORK/node_modules/typescript/bin"
  cat > "$WORK/node_modules/typescript/bin/tsc.sh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TSC_CALLS"
case " $* " in
  *" --showConfig "*)
    printf '{\n    "compilerOptions": {\n        "noEmit": true\n    },\n'
    printf '    "files": ['
    if [ -n "${STUB_TS_FILES:-}" ]; then printf '\n%s\n    ' "$STUB_TS_FILES"; fi
    printf '],\n'
    printf '    "include": [\n        "src/**/*"\n    ],\n'
    printf '    "exclude": [\n        "%s"\n    ]\n}\n' "${STUB_TS_EXCLUDE:-node_modules}"
    ;;
  *" --listFiles "*)
    printf '%s\n' "${STUB_TS_FILES:-}"
    ;;
esac
exit 0
SH
  chmod +x "$WORK/node_modules/typescript/bin/tsc.sh"
  # The lib prefers the LOCAL compiler (`node node_modules/typescript/bin/tsc`),
  # so a shell script there would be handed to node. The real TypeScript CLI is a
  # JS entry point, so the shim is one too.
  cat > "$WORK/node_modules/typescript/bin/tsc" <<'JS'
const { spawnSync } = require("node:child_process");
process.exit(spawnSync(process.env.STUB_TS_CLI, process.argv.slice(2), { stdio: "inherit" }).status ?? 1);
JS
  export STUB_TS_CLI="$WORK/node_modules/typescript/bin/tsc.sh"
  export TSC_CALLS="$WORK/calls.txt"
  : > "$TSC_CALLS"
}

run_pass() {
  run bash -c "cd '$WORK' && source '$LIB' && run_test_file_pass"
}

@test "AC-TYPECHECK-PROBE-01: coverage is read via --showConfig, never a full --listFiles compile" {
  install_stub_tsc
  export STUB_TS_FILES='        "./src/app/__tests__/answer.test.ts",'
  export STUB_TS_EXCLUDE='src/**/__tests__/**'

  run_pass
  [ "$status" -eq 0 ]

  run grep -c -- '--listFiles' "$TSC_CALLS"
  [ "$output" = "0" ]
  grep -q -- '--showConfig' "$TSC_CALLS"
}

@test "AC-TYPECHECK-PROBE-02: a tsconfig already covering test files does not trigger the extra pass" {
  install_stub_tsc
  export STUB_TS_FILES='        "./src/app/__tests__/answer.test.ts",'
  export STUB_TS_EXCLUDE='src/**/__tests__/**'

  run_pass
  [ "$status" -eq 0 ]
  [[ "$output" != *"Checking test files"* ]]
}

@test "AC-TYPECHECK-PROBE-02: a tsconfig whose EXCLUDE names __tests__ still gets them checked" {
  install_stub_tsc
  export STUB_TS_FILES='        "./src/app/answer.ts",'
  export STUB_TS_EXCLUDE='src/**/__tests__/**'

  run_pass
  [ "$status" -eq 0 ]
  [[ "$output" == *"Checking test files"* ]]
  # The extra pass must be a real compile, not another enumeration.
  run grep -c -- '--project' "$TSC_CALLS"
  [ "$output" -ge 1 ]
}

@test "AC-TYPECHECK-PROBE-03: a type error in an excluded test file still blocks" {
  install_stub_tsc
  export STUB_TS_FILES='        "./src/app/answer.ts",'
  export STUB_TS_EXCLUDE='src/**/__tests__/**'
  cat > "$WORK/node_modules/typescript/bin/tsc.sh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TSC_CALLS"
case " $* " in
  *" --project "*)
    echo 'src/app/__tests__/answer.test.ts(1,7): error TS2322: Type string is not assignable to type number.'
    exit 1
    ;;
esac
exit 0
SH
  chmod +x "$WORK/node_modules/typescript/bin/tsc.sh"

  run_pass
  [ "$status" -eq 1 ]
  [[ "$output" == *"TYPE ERRORS in test files"* ]]
}

@test "AC-TYPECHECK-PROBE-03: a rejected generated config is reported as a skip, not as type errors" {
  install_stub_tsc
  export STUB_TS_FILES='        "./src/app/answer.ts",'
  export STUB_TS_EXCLUDE='src/**/__tests__/**'
  cat > "$WORK/node_modules/typescript/bin/tsc.sh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TSC_CALLS"
case " $* " in
  *" --project "*)
    echo "error TS5010: File specification cannot end in a recursive directory wildcard."
    exit 1
    ;;
esac
exit 0
SH
  chmod +x "$WORK/node_modules/typescript/bin/tsc.sh"

  run_pass
  # Contract: 2 = checker could not evaluate. 1 is reserved for real findings.
  [ "$status" -eq 2 ]
  [[ "$output" == *"test files NOT checked"* ]]
}
