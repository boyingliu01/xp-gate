#!/usr/bin/env bats
# @test REQ-730
# @intent #730: when .xp-gate-config.json exists (written at init), languages
#         added afterwards must still be gated incrementally. G-VERSION must union
#         the config languages with those detected from the STAGED change set —
#         never from unstaged files — and dedupe the result.
# @covers AC-730-INC-01, AC-730-INC-02, AC-730-INC-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE_0_ENTRY="$REPO_ROOT/githooks/gate-entries/gate-0-entry.sh"
  FIXTURE_REPO="$(mktemp -d)"
  (
    cd "$FIXTURE_REPO" || exit 1
    git init -q -b master
    git config user.email t@t.com
    git config user.name T
    echo seed > seed.txt
    git add -A && git commit --no-verify -q -m seed
  )
}

teardown() { rm -rf "$FIXTURE_REPO"; }

# Writes a harness that runs gate_0_run with a controlled CHANGED_FILES.
# $1 = staged file list (space-separated), $2 = "with-config" | "no-config"
run_gate_0_with() {
  local changed="$1" cfg="$2"
  cd "$FIXTURE_REPO" || return 1
  if [ "$cfg" = "with-config" ]; then
    printf '{"version":1,"languages":{"typescript":{"name":"TypeScript"}},"lastDetected":"2026-01-01T00:00:00Z"}\n' > .xp-gate-config.json
  else
    rm -f .xp-gate-config.json
  fi
  cat > harness.sh <<HARNESS
set +u
gate_start_ms() { echo 0; }
record_gate_audit() { :; }
gate_enabled() { return 0; }
gate_selection_active() { return 1; }
export_staged_acm_cache() { :; }
jscpd_is_build_output() { return 1; }
detect_docs_only_commit() { cat >/dev/null; echo false; }
_detect_ext_lang() { echo ""; }
_detect_subdir() { echo ""; }
_cmake_multi_module_root() { return 1; }
_gradle_multi_module_root() { return 1; }
now_ms() { echo 0; }
xp_gate_build_context() { RAW_CHANGED_FILES="$changed"; CHANGED_FILES="$changed"; return 0; }
source "$GATE_0_ENTRY"
gate_0_run >/dev/null 2>&1
printf 'LANGS=%s\n' "\$PROJECT_LANGS"
HARNESS
  export GATE_0_ENTRY
  run bash harness.sh
}

@test "AC-730-INC-01: config typescript + staged .cs adds csharp incrementally" {
  printf 'package com.acme;\n' > "$FIXTURE_REPO/Foo.cs"
  run_gate_0_with "Foo.cs" "with-config"
  printf '%s\n' "$output" | grep -q 'LANGS=.*typescript'
  printf '%s\n' "$output" | grep -q 'LANGS=.*csharp'
}

@test "AC-730-INC-02: config typescript + staged .ts stays typescript (deduped)" {
  printf 'export const x = 1;\n' > "$FIXTURE_REPO/a.ts"
  run_gate_0_with "a.ts" "with-config"
  local langs
  langs=$(printf '%s\n' "$output" | sed -n 's/^LANGS=//p')
  [ "$(printf '%s\n' "$langs" | grep -o 'typescript' | wc -l)" -eq 1 ]
}

@test "AC-730-INC-03: config typescript + staged .go adds go" {
  printf 'package main\n' > "$FIXTURE_REPO/main.go"
  run_gate_0_with "main.go" "with-config"
  printf '%s\n' "$output" | grep -q 'LANGS=.*typescript'
  printf '%s\n' "$output" | grep -q 'LANGS=.*go'
}
