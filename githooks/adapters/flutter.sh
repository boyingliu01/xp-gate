#!/usr/bin/env bash

run_static_analysis() {
  if command -v flutter &>/dev/null; then
    flutter analyze 2>&1 | sed -n '1,30p; 30q'
    return "${PIPESTATUS[0]}"
  else
    echo "XP_G1_REASON: flutter: Flutter SDK not installed -- nothing was checked"
    echo "Flutter SDK not available"
    return 3
  fi
}

run_lint() {
  if command -v flutter &>/dev/null; then
    flutter format --output=none --set-exit-if-changed . 2>&1 | sed -n '1,30p; 30q'
    return "${PIPESTATUS[0]}"
  else
    echo "XP_G1_REASON: flutter: Flutter SDK not installed -- nothing was checked"
    echo "Flutter SDK not available"
    return 3
  fi
}

run_tests() {
  if command -v flutter &>/dev/null; then
    flutter test 2>&1 | tail -20
    return "${PIPESTATUS[0]}"
  else
    echo "XP_G1_REASON: flutter: Flutter SDK not installed -- nothing was checked"
    echo "Flutter SDK not available"
    return 3
  fi
}

# `flutter test --coverage` RUNS THE SUITE and then reads the coverage output it
# just produced. G-TEST/G-COVERAGE called run_tests first and run_coverage second, so every
# Flutter commit ran the same test suite twice -- the same defect measured on
# python (23676/21890/29722 ms combined, roughly half of it the second start).
#
# Undeclared adapters keep the conservative double-run default on purpose: an
# adapter that does not state this gets checked twice, which costs time, while
# assuming it does costs verification. See adapter-common.sh.
coverage_runs_tests() { return 0; }
run_coverage() {
  if command -v flutter &>/dev/null; then
    flutter test --coverage 2>&1 | tail -10
    return "${PIPESTATUS[0]}"
  else
    echo "XP_G1_REASON: flutter: Flutter SDK not installed -- nothing was checked"
    echo "Flutter SDK not available"
    return 3
  fi
}

# G-COMPILER capability: type-check with `dart analyze`.
#
# Added 2026-11-19 after the matrix showed the dart dirty row as G13=SKIP even
# though dart.sh declares exactly this. The cause was the LANGUAGE NAME, not the
# adapter: a project with a pubspec.yaml is detected as `flutter` (measured:
# `xp-gate detect-languages` prints "Flutter (flutter), Config files: pubspec.yaml"),
# so G-COMPILER asked flutter.sh for the declaration and found none.
#
#   lib/a.dart : int f() { return "not an int"; }
#   dart analyze: error - A value of type 'String' can't be returned ... - return_of_invalid_type
#   gate 13     : SKIPPED (no compiler declared) -> commit ALLOWED
#
# The same Dart source was type-checked or not depending on which of two adapters
# the detector picked for it. `dart analyze` is the same command either way, and a
# Flutter project is a Dart project with a UI framework on top -- so the capability
# belongs to both, declared in both, rather than to whichever name won detection.
#
# G-LINT for Flutter keeps using `flutter analyze` (it understands widget files);
# this is G-COMPILER's compile-time question, which `dart analyze` answers for both.
compiler_check_command() { printf "%s" "dart analyze"; }
