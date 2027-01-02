#!/usr/bin/env bash

_detect_kotlin_build() {
  if [ -f "pom.xml" ]; then
    echo "maven"
  elif [ -f "build.gradle" ] || [ -f "build.gradle.kts" ]; then
    echo "gradle"
  else
    echo "none"
  fi
}

run_static_analysis() {
  local build_system
  build_system=$(_detect_kotlin_build)

  # (#706) A failed BUILD must not swallow a lint tool that works on its own.
  #
  # This used to `return 1` the moment Gradle/Maven failed to compile, so detekt
  # -- which reads .kt sources directly and needs no build at all -- never ran.
  # Measured on a machine whose Gradle cannot resolve the Kotlin plugin
  # (`Failed to query the value of property 'buildFlowServiceProperty'`): the
  # hook reported "SKIPPED - Code quality (tools unavailable or failed)" while
  # `detekt --input .` on the same file reported two real findings. The gate
  # blamed the toolchain for a verdict the toolchain never got to deliver.
  #
  # So: record the compilation failure, still run the standalone lint tool, and
  # let the caller decide. The failure is reported, never hidden.
  local build_failed=0
  if [ "$build_system" = "maven" ]; then
    mvn compile -q 2>&1 | grep -i "error\|fail" | sed -n '1,5p; 5q'
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
      echo "❌ Maven compilation failed"
      build_failed=1
    fi
  elif [ "$build_system" = "gradle" ]; then
    gradle compileKotlin --quiet 2>&1 | grep -i "error\|fail" | sed -n '1,5p; 5q'
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
      echo "❌ Gradle compilation failed"
      build_failed=1
    fi
  fi

  # Standalone analyzers run regardless of the build outcome: their verdict does
  # not depend on the build having succeeded.
  #
  # ktlint and detekt are tried in preference order, but a tool that is PRESENT
  # and produces NOTHING is not the same as a tool that reached a verdict. An
  # `elif` chain made the first present tool authoritative: a broken ktlint (or a
  # shim on PATH, or ktlint 1.x refusing a `**/*.kt` glob) reported "No files
  # matched" and detekt -- which works -- was never consulted. Measured here:
  # `command -v ktlint` succeeded while `ktlint **/*.kt` matched zero files, so
  # the real analyzer never ran.
  local lint_rc=0 linted=0 ktlint_out=""
  if command -v ktlint &>/dev/null; then
    ktlint_out=$(ktlint "**/*.kt" 2>&1)
    lint_rc=$?
    printf '%s\n' "$ktlint_out" | sed -n '1,20p'
    # Only an EXECUTED ktlint counts as having delivered a verdict. Four ways it
    # can fail to: the binary cannot run (127/126), the glob matches nothing
    # (ktlint 1.x: "No files matched"), it printed nothing at all, or everything
    # it printed was JVM NOISE rather than a finding.
    #
    # That last case is what CI hit. ktlint is a JVM launcher, so a modern JDK
    # prepends startup warnings to stderr:
    #   WARNING: A restricted method in java.lang.System has been called
    #   WARNING: sun.misc.Unsafe::objectFieldOffset has been called by ...
    # `2>&1` captured them, so `[ -n "$ktlint_out" ]` was true and ktlint was
    # credited with a verdict it never produced -- detekt never ran, and the gate
    # blocked on the warnings as if they were code-quality findings. Measured on
    # run 43404316674, where those four lines were the ENTIRE lint output.
    #
    # So judge ktlint by its output with those lines removed.
    #
    # The noise filter applies to BOTH exit paths. It used to guard only the
    # zero-exit branch, on the reasoning that "non-zero means ktlint rejected
    # something". CI disproved that: ktlint 1.3+ is a Gradle launcher, so when
    # the Gradle build fails ktlint exits non-zero having found NOTHING. Run
    # 43404316674: `Gradle compilation failed`, then two JVM WARNING pairs, and
    # the gate blocked on that -- detekt, installed and working, never ran, and
    # the assertion on its MagicNumber finding could never be satisfied. A
    # non-zero exit is only a verdict if some non-noise line survives.
    if [ "$lint_rc" -ne 127 ] && [ "$lint_rc" -ne 126 ] \
       && ! printf '%s\n' "$ktlint_out" | grep -q 'No files matched'; then
      if printf '%s\n' "$ktlint_out" \
           | grep -v -e '^WARNING:' -e '^warning:' -e '^[[:space:]]*$' \
                  -e '^FAILURE: Build' -e '^[0-9]*: Task failed' \
                  -e "^Failed to query the value of property" \
           | grep -q .; then
        linted=1
      fi
    fi
  fi
  if [ "$linted" -eq 0 ] && command -v detekt &>/dev/null; then
    # #706: `linted=1` used to be assigned the moment detekt was INVOKED, without
    # looking at whether it delivered a verdict. On a machine with a detekt
    # launcher but no usable JVM the launcher prints
    #   Error: Could not find or load main class io.gitlab.arturbosch.detekt.cli.Main
    # and exits 1; the gate then recorded "detekt ran", had no lint verdict of its
    # own, and reported whatever the BUILD said -- so a tool that never started
    # was presented as a code failure. The ktlint branch above already applies the
    # right rule ("a non-zero exit is only a verdict if some non-noise line
    # survives"); detekt did not, and this is that inconsistency closed.
    #
    # What counts as "ran": exit 0 (clean), or a non-zero exit whose output names
    # a real finding. 126/127 are explicitly "cannot execute".
    local detekt_out=""
    detekt_out=$(detekt --input . 2>&1)
    lint_rc=$?
    printf '%s\n' "$detekt_out" | sed -n '1,20p'
    if [ "$lint_rc" -ne 127 ] && [ "$lint_rc" -ne 126 ] \
       && ! printf '%s\n' "$detekt_out" | grep -qE 'Could not find or load main class|No such file or directory|command not found'; then
      linted=1
    else
      # Say WHY it did not count. Silence here is what let the defect hide: the
      # only remaining line in the log was the build failure.
      echo "⚠️  detekt is installed but did not run (exit $lint_rc) — no Kotlin lint verdict was produced."
    fi
  fi
  if [ "$linted" -eq 0 ]; then
    echo "No Kotlin lint tools (ktlint/detekt)"
    # A missing lint tool is a SKIP, not a pass -- but it must not manufacture a
    # failure either. Only the build result decides in that case.
    [ "$build_failed" -eq 0 ] && return 0
    return 1
  fi

  # A lint finding is a finding whether or not the build also failed.
  [ "$lint_rc" -ne 0 ] && return "$lint_rc"
  return "$build_failed"
}

run_lint() {
  run_static_analysis
}

run_tests() {
  local build_system
  build_system=$(_detect_kotlin_build)

  if [ "$build_system" = "maven" ]; then
    mvn test -q 2>&1 | tail -15
    return "${PIPESTATUS[0]}"
  elif [ "$build_system" = "gradle" ]; then
    gradle test --quiet 2>&1 | tail -15
    return "${PIPESTATUS[0]}"
  else
    echo "No build system detected"
    return 1
  fi
}

# #798 / #794: run_coverage() below re-runs the test phase itself (`mvn test` /
# `gradle jacocoTestReport` both execute the suite), so a separate run_tests()
# pass adds no verdict -- only time. Undeclared adapters keep the double-run
# default, which is slower but never skips test verification.
coverage_runs_tests() { return 0; }

run_coverage() {
  local build_system
  build_system=$(_detect_kotlin_build)

  if [ "$build_system" = "maven" ]; then
    mvn test jacoco:report -q 2>&1 | tail -10
    return "${PIPESTATUS[0]}"
  elif [ "$build_system" = "gradle" ]; then
    gradle jacocoTestReport --quiet 2>&1 | tail -10
    return "${PIPESTATUS[0]}"
  else
    echo "No build system detected"
    return 1
  fi
}

# G-COMPILER capability: type-check Kotlin sources with kotlinc.
#
# Added 2026-11-19 after the language matrix showed kotlin's dirty row as
# G1=PASS G13=SKIP: nothing in this chain looked for a Kotlin type error.
#
#   a.kt : fun intOf(v: Int): Int = v
#           fun main() { println(intOf("not an int")) }
#   kotlinc: error: argument type mismatch: actual type is 'String', but 'Int'
#            was expected.
#   gate 1 : PASSED (ktlint and detekt LINT; neither type-checks)
#   gate 13: SKIPPED (no compiler declared) -> commit ALLOWED
#
# Linting and type-checking are different questions, and for Kotlin only the
# first was being asked anywhere. Measured: 4.4s for a two-file project.
#
# kotlinc does NOT accept a directory ("error: no source files; source file or
# directory not found: ."), so the file list is expanded here. bash globstar is
# enabled in the command so the expansion works in the subshell the gate uses;
# nullglob keeps an empty tree from passing a literal `**/*.kt` to the compiler.
#
# Output directory is discarded (-d into a temp dir removed afterwards): this is a
# check, not a build, and leaving .class files in the tree would make the next
# commit's change set depend on whether the gate ran.
# shellcheck disable=SC2016  # the single-quoted body is a command to be eval'd elsewhere, not here
compiler_check_command() {
  printf '%s' 'shopt -s globstar nullglob; _kt_srcs=(**/*.kt); if [ "${#_kt_srcs[@]}" -eq 0 ]; then echo "no .kt sources found" >&2; exit 2; fi; _kt_out=$(mktemp -d); kotlinc "${_kt_srcs[@]}" -d "$_kt_out"; _kt_rc=$?; rm -rf "$_kt_out"; exit "$_kt_rc"'
}
