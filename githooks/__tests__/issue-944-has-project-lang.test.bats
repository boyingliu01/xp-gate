#!/usr/bin/env bats

# @test REQ-944 A helper other gates depend on cannot live in one gate's body.
# @intent `has_project_lang` was defined inside `gate-0-entry.sh`, at a line gate 0
#         only reaches on a full run. When gate 0 short-circuits — doc-only
#         changes, an empty change set, a version-only commit — it returns BEFORE
#         that definition, and every later gate calling the helper gets
#
#             gate-5-entry.sh: line 2223: has_project_lang: command not found
#
#         The `if` it guards then reads false, so the new-file coverage check never
#         runs and nothing says why. Measured (#944): a commit touching only docs
#         and VERSION produced exactly that.
#
#         It now lives in `lib/project-lang.sh`, loaded by the driver before any
#         entry and again (guarded) by the two entries that use it, so "defined"
#         no longer depends on which gate ran first.
# @covers AC-944-01, AC-944-02, AC-944-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/project-lang.sh"
}

@test "AC-944-01: the helper is defined once, in the library" {
  run grep -c '^has_project_lang()' "$LIB"
  [ "$output" -eq 1 ]

  # And no gate entry defines it again — two definitions is how the ordering bug
  # would come back under a different name.
  run bash -c "grep -l '^has_project_lang()' '$REPO_ROOT'/githooks/gate-entries/*.sh 2>/dev/null | wc -l"
  [ "$output" -eq 0 ]
}

@test "AC-944-02: it answers from PROJECT_LANGS, positively and negatively" {
  run bash -c "source '$LIB'; PROJECT_LANGS='typescript python'; has_project_lang typescript"
  [ "$status" -eq 0 ]

  run bash -c "source '$LIB'; PROJECT_LANGS='typescript'; has_project_lang python"
  [ "$status" -ne 0 ]
}

@test "AC-944-03: an unset PROJECT_LANGS answers no, and does not error" {
  # A gate that has not been told the languages must not claim one is present, and
  # must not blow up either — with `set -u` a bare $PROJECT_LANGS would abort.
  run bash -c "set -u; source '$LIB'; has_project_lang typescript"
  [ "$status" -ne 0 ]
  [[ "$output" != *"unbound variable"* ]]
}

@test "AC-944-04: both consuming entries load the library themselves" {
  # So a standalone `xp-gate check 5` works without the driver.
  # S6: gate-6-entry.sh was deleted (TS/scenario gate 6); gate-5-entry.sh and
  # gate-0-entry.sh are the surviving entry loaders of project-lang.sh.
  for entry in gate-5-entry gate-0-entry; do
    run grep -c 'project-lang.sh' "$REPO_ROOT/githooks/gate-entries/$entry.sh"
    [ "$output" -ge 1 ]
  done
}

@test "AC-944-05: the driver loads it before any entry" {
  run bash -c "grep -n 'project-lang.sh' '$REPO_ROOT/githooks/gate-driver.sh' | head -1 | cut -d: -f1"
  local lib_line="$output"
  run bash -c "grep -n '_xp_gate_load_entries()' '$REPO_ROOT/githooks/gate-driver.sh' | head -1 | cut -d: -f1"
  local loader_line="$output"
  [ "$lib_line" -lt "$loader_line" ]
}
