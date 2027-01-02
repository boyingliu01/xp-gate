#!/usr/bin/env bats
# @test REQ-1063
# @intent G-COMPILER must not SKIP a compiled-language repository just because
#         `check --all` has no changed-file language context. When PROJECT_LANGS
#         is empty, build manifests (pom.xml, build.gradle, go.mod, ...) are the
#         authority for which adapters to consult for a declared compiler.
# @covers AC-1063-01, AC-1063-02, AC-1063-03

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE="$REPO/githooks/gate-13-compiler-strictness.sh"
ADAPTERS="$REPO/githooks/adapters"

setup() {
  WORK="$(mktemp -d)"
  cd "$WORK"
}

teardown() {
  cd /
  rm -rf "$WORK"
}

# stub helpers the resolver expects, so the test isolates language inference
stub_helpers() {
  gate13_is_disabled() { return 1; }
  gate13_reason() { :; }
  gate13_change_set_matches() { return 0; }
  gate13_declared_inputs() { printf '\\.java$'; }
}

@test "AC-1063-01: pom.xml infers java with empty PROJECT_LANGS" {
  printf '<project></project>' > pom.xml
  run bash -c '
    cd "$1" || exit 1
    gate13_infer_langs_from_build_files() { :; }  # overridden below by real source
    source "$2" >/dev/null 2>&1 || exit 1
    PROJECT_LANGS=""
    ADAPTER_DIR="$3"
    gate13_infer_langs_from_build_files
  ' _ "$WORK" "$GATE" "$ADAPTERS"
  [ "$status" -eq 0 ]
  [[ "$output" == *"java"* ]]
}

@test "AC-1063-02: empty PROJECT_LANGS + pom.xml resolves the java checker" {
  printf '<project></project>' > pom.xml
  mkdir -p src/main/java/com/acme
  printf 'package com.acme; public class A {}\n' > src/main/java/com/acme/A.java
  run bash -c '
    cd "$1" || exit 1
    gate13_is_disabled() { return 1; }
    gate13_reason() { :; }
    gate13_change_set_matches() { return 0; }
    gate13_declared_inputs() { printf "\\\\.java$"; }
    source "$2" >/dev/null 2>&1 || exit 1
    PROJECT_LANGS=""
    ADAPTER_DIR="$3"
    CHANGED_FILES=""
    gate13_resolve_declared_checker
    rc=$?
    printf "rc=%s cmd=%s\\n" "$rc" "$GATE13_DECLARED_CMD"
  ' _ "$WORK" "$GATE" "$ADAPTERS"
  [ "$status" -eq 0 ]
  [[ "$output" == *"rc=0"* ]]
  [[ "$output" == *"javac"* ]]
}

@test "AC-1063-03: build.gradle + .kt sources infers kotlin" {
  printf 'plugins {}' > build.gradle.kts
  mkdir -p src/main/kotlin
  printf 'class A\n' > src/main/kotlin/A.kt
  run bash -c '
    cd "$1" || exit 1
    source "$2" >/dev/null 2>&1 || exit 1
    gate13_infer_langs_from_build_files
  ' _ "$WORK" "$GATE"
  [[ "$output" == *"kotlin"* ]]
}

@test "AC-1063-01: no build files infers nothing (honest empty)" {
  run bash -c '
    cd "$1" || exit 1
    source "$2" >/dev/null 2>&1 || exit 1
    gate13_infer_langs_from_build_files
  ' _ "$WORK" "$GATE"
  [ -z "$output" ]
}

@test "AC-1063-01: go.mod infers go; package.json+tsconfig infers typescript" {
  printf 'module x' > go.mod
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && gate13_infer_langs_from_build_files' _ "$WORK" "$GATE"
  [[ "$output" == *"go"* ]]
  rm -f go.mod
  printf '{}' > package.json
  printf '{}' > tsconfig.json
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && gate13_infer_langs_from_build_files' _ "$WORK" "$GATE"
  [[ "$output" == *"typescript"* ]]
}
