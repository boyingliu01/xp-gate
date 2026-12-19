#!/usr/bin/env bats
# @test REQ-730
# @intent Multi-manifest projects must not collapse to ONE language. The
#         manifest fallback in gate-0 used an `elif` chain with `=` assignment,
#         so a repo with package.json + pyproject.toml + go.mod (no staged
#         source files) registered only "typescript" — the other languages
#         were invisible to doctor/check-tools/init (#730).
# @covers AC-730-MM
# ASCII test names only.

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

# Drive gate_0_run with external helpers stubbed so no source is detected and
# the manifest fallback runs; echo PROJECT_LANGS afterward.
run_gate_0_langs() {
  cd "$FIXTURE_REPO" || return 1
  cat > harness.sh <<'HARNESS'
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
xp_gate_build_context() { RAW_CHANGED_FILES="docs/readme.md"; CHANGED_FILES="docs/readme.md"; return 0; }
source "$GATE_0_ENTRY"
gate_0_run >/dev/null 2>&1
printf 'LANGS=%s\n' "$PROJECT_LANGS"
HARNESS
  export GATE_0_ENTRY
  run bash harness.sh
}

@test "AC-730-MM: multi-manifest repo registers all languages, not just first" {
  cd "$FIXTURE_REPO" || return 1
  printf '{"name":"x"}\n' > package.json
  printf '[project]\nname="x"\n' > pyproject.toml
  printf 'module x\n' > go.mod
  run_gate_0_langs
  printf '%s\n' "$output" | grep -q 'LANGS=.*typescript'
  printf '%s\n' "$output" | grep -q 'LANGS=.*python'
  printf '%s\n' "$output" | grep -q 'LANGS=.*go'
}

@test "AC-730-MM: single manifest still registers exactly one language" {
  cd "$FIXTURE_REPO" || return 1
  printf '[project]\nname="x"\n' > pyproject.toml
  run_gate_0_langs
  printf '%s\n' "$output" | grep -q 'LANGS=python'
  printf '%s\n' "$output" | grep -qE 'LANGS=python *$'
}

@test "AC-730-MM: no duplicate language entries" {
  cd "$FIXTURE_REPO" || return 1
  printf '{"name":"x"}\n' > package.json
  printf 'module x\n' > go.mod
  run_gate_0_langs
  local langs
  langs=$(printf '%s\n' "$output" | sed -n 's/^LANGS=//p')
  local ts_count go_count
  ts_count=$(printf '%s\n' "$langs" | grep -o 'typescript' | wc -l)
  go_count=$(printf '%s\n' "$langs" | grep -o 'go' | wc -l)
  [ "$ts_count" -eq 1 ]
  [ "$go_count" -eq 1 ]
}
