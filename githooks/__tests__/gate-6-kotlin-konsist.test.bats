#!/usr/bin/env bats
# @test REQ-700
# @intent ARCH-15: Kotlin architecture via Konsist must be detected from build
#         files, and the project must ship Konsist test snippets for layer
#         dependency + naming conventions.
# @covers AC-700-01, AC-700-02, AC-700-04, AC-700-05

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE6="$REPO/githooks/gate-entries/gate-6-entry.sh"

setup() {
  WORK="$(mktemp -d)"
  cd "$WORK"
}

teardown() {
  cd /
  rm -rf "$WORK"
}

@test "AC-700-01: Konsist declared in build.gradle.kts is detected" {
  printf 'testImplementation("com.lemonappdev:konsist:0.16.0")\n' > build.gradle.kts
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_declared' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
}

@test "AC-700-02: no Konsist declaration is not detected (no false report)" {
  printf 'plugins { kotlin("jvm") }\n' > build.gradle.kts
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_declared' _ "$WORK" "$GATE6"
  [ "$status" -ne 0 ]
}

@test "AC-700-01: Konsist declared in pom.xml is detected" {
  printf '<dependency><groupId>com.lemonappdev</groupId><artifactId>konsist</artifactId></dependency>\n' > pom.xml
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_declared' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
}

@test "AC-700-04: Konsist templates for layer dependency + naming ship" {
  [ -f "$REPO/templates/konsist/layer-dependency.kt.txt" ]
  [ -f "$REPO/templates/konsist/naming.kt.txt" ]
  grep -q 'Konsist' "$REPO/templates/konsist/layer-dependency.kt.txt"
  grep -q 'resideInPackage' "$REPO/templates/konsist/layer-dependency.kt.txt"
  grep -q 'endsWith' "$REPO/templates/konsist/naming.kt.txt"
}

@test "AC-700-05: gate-6-entry.sh mirror is byte-identical" {
  cmp -s "$REPO/githooks/gate-entries/gate-6-entry.sh" "$REPO/src/npm-package/hooks/gate-entries/gate-6-entry.sh"
}

@test "AC-700-01: declared + tests + gradlew pass -> PASS" {
  printf 'testImplementation("com.lemonappdev:konsist:0.16.0")\n' > build.gradle.kts
  mkdir -p src/test/kotlin/com/acme
  printf 'class AArchitectureTest\n' > src/test/kotlin/com/acme/AArchitectureTest.kt
  printf '#!/bin/sh\nexit 0\n' > gradlew
  chmod +x gradlew
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_check; echo "verdict=$GATE6_KOTLIN_VERDICT reason=$GATE6_KOTLIN_REASON"' _ "$WORK" "$GATE6"
  [[ "$output" == *"verdict=PASS"* ]]
}

@test "AC-700-01: declared + tests + gradlew fail -> FAIL" {
  printf 'testImplementation("com.lemonappdev:konsist:0.16.0")\n' > build.gradle.kts
  mkdir -p src/test/kotlin/com/acme
  printf 'class AArchitectureTest\n' > src/test/kotlin/com/acme/AArchitectureTest.kt
  printf '#!/bin/sh\nexit 1\n' > gradlew
  chmod +x gradlew
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_check; echo "verdict=$GATE6_KOTLIN_VERDICT reason=$GATE6_KOTLIN_REASON"' _ "$WORK" "$GATE6"
  [[ "$output" == *"verdict=FAIL"* ]]
  [[ "$output" == *"reason=architecture_tests_failed"* ]]
}

@test "AC-700-02: declared + no tests -> SKIP" {
  printf 'testImplementation("com.lemonappdev:konsist:0.16.0")\n' > build.gradle.kts
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_check; echo "verdict=$GATE6_KOTLIN_VERDICT reason=$GATE6_KOTLIN_REASON"' _ "$WORK" "$GATE6"
  [[ "$output" == *"verdict=SKIP"* ]]
  [[ "$output" == *"reason=architecture_not_configured"* ]]
}

@test "AC-700-01: declared + tests + no runner -> SKIP (not FAIL)" {
  printf 'testImplementation("com.lemonappdev:konsist:0.16.0")\n' > build.gradle.kts
  mkdir -p src/test/kotlin/com/acme
  printf 'class AArchitectureTest\n' > src/test/kotlin/com/acme/AArchitectureTest.kt
  # Restricted PATH: only essentials, no gradle/mvn/mvnw.
  local bin="$WORK/minbin"; mkdir -p "$bin"
  for t in find grep tail bash; do ln -s "$(command -v "$t")" "$bin/$t"; done
  run env PATH="$bin" bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_check; echo "verdict=$GATE6_KOTLIN_VERDICT reason=$GATE6_KOTLIN_REASON"' _ "$WORK" "$GATE6"
  [[ "$output" == *"verdict=SKIP"* ]]
  [[ "$output" == *"reason=architecture_tool_missing"* ]]
}

@test "AC-700-01: pom.xml alone with no mvn -> SKIP (not FAIL 127)" {
  printf '<dependency>com.lemonappdev:konsist</dependency>\n' > pom.xml
  mkdir -p src/test/kotlin/com/acme
  printf 'class AArchitectureTest\n' > src/test/kotlin/com/acme/AArchitectureTest.kt
  local bin="$WORK/minbin2"; mkdir -p "$bin"
  for t in find grep tail bash; do ln -s "$(command -v "$t")" "$bin/$t"; done
  run env PATH="$bin" bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_kotlin_konsist_check; echo "verdict=$GATE6_KOTLIN_VERDICT reason=$GATE6_KOTLIN_REASON"' _ "$WORK" "$GATE6"
  [[ "$output" == *"verdict=SKIP"* ]]
  [[ "$output" == *"reason=architecture_tool_missing"* ]]
}
