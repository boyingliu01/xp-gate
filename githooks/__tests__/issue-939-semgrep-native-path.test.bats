#!/usr/bin/env bats

# @test REQ-939 A ruleset path must be in the form the semgrep binary can open.
# @intent Under Git-Bash/MSYS, `semgrep` is a NATIVE Windows executable. It resolves
#         a leading `/` to `<current drive>:\`, so a POSIX ruleset path becomes
#
#             unable to find a config; path `\c\Users\...` does not exist
#
#         Both `--config` arguments then fail to load, semgrep exits 7, and Gate 10
#         can only report "nothing to judge" — on EVERY commit, for EVERY language.
#         Measured in the issue on a .NET repository: every push was
#         `SKIPPED - SAST (semgrep runtime error)`.
#
#         `lib/native-path.sh` decides conversion by reading the consumer binary's
#         magic bytes (ELF vs MZ). That is the only evidence separating "this host
#         is WSL" from "this consumer is a Windows binary", and it is why the fix
#         reuses it rather than guessing from `uname`.
# @covers AC-939-01, AC-939-02, AC-939-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO_ROOT/githooks/adapters/gate-10.sh"
}

@test "AC-939-01: both --config arguments go through the converter" {
  # Counting is what makes this a guard: one converted call site and one raw one
  # reproduces the defect for the languages that take the second path.
  run grep -c 'gate10_native_ruleset_path' "$GATE"
  # definition + two call sites
  [ "$output" -eq 3 ]

  run bash -c "grep -c 'SEMGREP_RULES.*--config=\"\$(gate10_resolve_ruleset' '$GATE'"
  [ "$output" -eq 0 ]
}

@test "AC-939-02: the helper leaves a path unchanged when no converter is loaded" {
  # Degradation must be "today's behaviour", never an empty argument: an empty
  # --config is a different failure that would hide the real one.
  run bash -c '
    set -u
    SEMGREP_CMD=/bin/true
    # shellcheck disable=SC1090
    eval "$(sed -n "/^gate10_native_ruleset_path()/,/^}/p" "'"$GATE"'")"
    gate10_native_ruleset_path "/c/Users/x/rules.yml"
  '
  [ "$status" -eq 0 ]
  [ "$output" = "/c/Users/x/rules.yml" ]
}

@test "AC-939-03: a PE consumer converts, an ELF consumer does not" {
  # The decision keys on the CONSUMER's magic bytes, not on the host name: a
  # Windows semgrep under WSL still needs Windows paths, and a Linux semgrep under
  # MSYS would not. Asserting the decision rather than the resulting spelling
  # keeps this independent of which converter the host provides.
  # Supply a deterministic converter: Linux CI has neither wslpath nor cygpath.
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  cat > "$BATS_TEST_TMPDIR/bin/cygpath" <<'SH'
#!/usr/bin/env bash
printf 'converted:%s' "$2"
SH
  chmod +x "$BATS_TEST_TMPDIR/bin/cygpath"
  # `run` receives this PATH only for this test; keep the override out of the
  # test shell so no sibling can inherit it.
  local converter_path="$BATS_TEST_TMPDIR/bin:$PATH"
  local pe="$BATS_TEST_TMPDIR/semgrep.exe"
  local elf="$BATS_TEST_TMPDIR/semgrep-elf"
  printf 'MZ\x90\x00' > "$pe"; chmod +x "$pe"
  printf '\x7fELF\x02\x01' > "$elf"; chmod +x "$elf"

  run env PATH="$converter_path" bash -c '
    set -u
    source "'"$REPO_ROOT"'/githooks/lib/native-path.sh"
    NATIVE_PATH_CONSUMER="'"$pe"'" to_native_path "/c/Users/x/rules.yml"
  '
  [ "$status" -eq 0 ]
  # Converted: the POSIX form must not survive verbatim.
  [ "$output" != "/c/Users/x/rules.yml" ]

  run env PATH="$converter_path" bash -c '
    set -u
    source "'"$REPO_ROOT"'/githooks/lib/native-path.sh"
    NATIVE_PATH_CONSUMER="'"$elf"'" to_native_path "/c/Users/x/rules.yml"
  '
  [ "$status" -eq 0 ]
  # Not converted: conversion is what would corrupt this path.
  [ "$output" = "/c/Users/x/rules.yml" ]
}
