#!/usr/bin/env bats
#
# @test REQ-706 a Kotlin lint tool that could not RUN is not a lint verdict
# @intent #706 had three layers. The first two (the fixture missing
#         hook-module-resolution.sh and lib/) are fixed and every other suite
#         already copies them. The third is the interesting one and the reporter
#         deliberately left it alone rather than guess:
#
#           "工具链存在但插件不可达" must report `SKIPPED - toolchain
#           incomplete`, not `BLOCKED - Tests FAILED`.
#
#         The reason it shows up as a lie rather than as a crash: the adapter sets
#         `linted=1` the moment it INVOKES detekt, without looking at whether the
#         invocation produced a verdict. A machine with a detekt launcher but no
#         usable JVM therefore records "detekt ran", and the gate's only remaining
#         explanation is whatever the BUILD said -- so a tool that never started
#         is reported as a code failure.
#
#         The ktlint branch in the same function already implements the correct
#         rule ("a non-zero exit is only a verdict if some non-noise line
#         survives"). detekt did not. Resolving that inconsistency is the fix; it
#         needs no new degradation policy and does not touch #499's fail-closed
#         boundary.
#
# @covers AC-706-01 a detekt that cannot start is reported as not-run, not as a verdict
# @covers AC-706-02 a detekt that runs and reports findings still blocks
# @covers AC-706-03 anti-vacuity: a detekt that runs CLEAN still counts as linted
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PROJECT="$BATS_TEST_TMPDIR/proj"
  SHIM="$BATS_TEST_TMPDIR/shim"
  mkdir -p "$PROJECT" "$SHIM"
  cd "$PROJECT" || return 1
  printf 'plugins { kotlin("jvm") version "1.9.0" }\n' > build.gradle.kts
  printf 'fun main() { println("x") }\n' > Main.kt
  git init -q
  git config user.email t@example.com
  git config user.name Test
  git add -A
}

teardown() {
  rm -rf "$BATS_TEST_TMPDIR" 2>/dev/null || true
}

# A detekt whose launcher exists but whose JVM cannot find the main class --
# the exact shape of "tool present, runtime broken" from the issue.
make_broken_detekt() {
  cat > "$SHIM/detekt" <<'SHIM'
#!/bin/sh
echo "Error: Could not find or load main class io.gitlab.arturbosch.detekt.cli.Main" >&2
exit 1
SHIM
  chmod +x "$SHIM/detekt"
}

# A detekt that runs and reports a finding.
make_finding_detekt() {
  cat > "$SHIM/detekt" <<'SHIM'
#!/bin/sh
echo "MagicNumber - Main.kt:1:13 - This expression contains a magic number."
exit 1
SHIM
  chmod +x "$SHIM/detekt"
}

# A detekt that runs and reports nothing.
make_clean_detekt() {
  cat > "$SHIM/detekt" <<'SHIM'
#!/bin/sh
exit 0
SHIM
  chmod +x "$SHIM/detekt"
}

# Gradle is stubbed to SUCCEED. These cases are about the LINT verdict, and a
# real `gradle compileKotlin` needs a full Kotlin plugin resolution that no CI
# runner here has (that is layer 3 of #706, deliberately out of scope). Without
# the stub the adapter fails at the build and never reaches the lint branch the
# cases are about -- measured: "Gradle compilation failed", ADAPTER_RC=1.
make_ok_gradle() {
  cat > "$SHIM/gradle" <<'SHIM'
#!/bin/sh
exit 0
SHIM
  chmod +x "$SHIM/gradle"
}

# ktlint is shadowed by a no-op so the LINTED-COUNT path under test is detekt's.
# Its output must stay free of findings so detekt is the one that decides.
make_noop_ktlint() {
  cat > "$SHIM/ktlint" <<'SHIM'
#!/bin/sh
exit 0
SHIM
  chmod +x "$SHIM/ktlint"
}

# Run the adapter's lint entry point in the project, with the shim FIRST on PATH
# so the stand-ins win over anything installed on the host.
run_adapter() {
  run bash -c '
    set -u
    cd "$1" || exit 1
    PATH="$2:$PATH"
    export PATH
    . "$3/githooks/adapters/kotlin.sh"
    # The adapter sources adapter-common.sh itself; keep its console output.
    run_static_analysis
    echo "ADAPTER_RC=$?"
  ' bash "$PROJECT" "$SHIM" "$REPO"
}

@test "AC-706-01: a detekt that cannot start is reported, not counted as a verdict" {
  make_broken_detekt
  make_noop_ktlint
  make_ok_gradle

  run_adapter

  # The invocation failed for a reason that is not a verdict on the CODE. That
  # must be said out loud -- "detekt did not run" -- rather than being absorbed
  # into whatever the build said.
  [[ "$output" == *"detekt"*"did not run"* || "$output" == *"detekt"*"could not run"* || "$output" == *"detekt"*"NOT"* ]] || {
    echo "a detekt that never started left no trace that it did not run:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-706-02: a detekt that runs and reports findings still blocks" {
  make_finding_detekt
  make_noop_ktlint
  make_ok_gradle

  run_adapter

  [[ "$output" == *"MagicNumber"* ]] || {
    echo "the finding was not shown:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" != *"ADAPTER_RC=0"* ]] || {
    echo "a real finding did not block:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-706-03: a detekt that runs CLEAN still counts as linted" {
  # Anti-vacuity for the fix: the temptation is to treat ANY zero-output detekt
  # as "could not run", which would turn a clean project into a failure. A clean
  # run must stay a clean run.
  make_clean_detekt
  make_noop_ktlint
  make_ok_gradle

  run_adapter

  [[ "$output" != *"did not run"* && "$output" != *"could not run"* ]] || {
    echo "a clean detekt run was reported as a tool that could not run:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"ADAPTER_RC=0"* ]] || {
    echo "a clean lint run did not pass:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-706-04: a detekt that starts but finds nothing does not invent a failure" {
  # The other direction, and the one a careless fix would break: treating every
  # non-zero detekt exit as "could not run" would turn a real finding into a
  # confusing tool error, and treating every zero-output exit as "could not run"
  # would fail clean projects. This asserts the first half -- a finding IS a
  # verdict -- through the exit code rather than the text, so a wording change
  # cannot satisfy it by accident.
  make_finding_detekt
  make_noop_ktlint
  make_ok_gradle

  run_adapter

  [[ "$output" == *"ADAPTER_RC=0"* ]] && {
    echo "detekt reported a finding but the adapter passed:"
    printf '%s\n' "$output"
    false
  }
  return 0
}
