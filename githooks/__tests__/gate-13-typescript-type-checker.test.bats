#!/usr/bin/env bats
# @test REQ-G13-TS-DECLARES-TYPE-CHECKER
#
# @intent Gate 13 checked nothing on TypeScript projects. The adapter declared no
# `compiler_check_command`, so on every .ts change the gate printed
#
#     i  No compile-time checker declared by this project's language adapter.
#     Gate 13 (SKIP) completed in 0s
#
# Measured 2026-11-22 in a fixture that shipped a tsconfig with `"strict": true`
# and a parameter with no type: `tsc --noEmit` reported TS7006, and the gate
# recorded SKIP without invoking it. TypeScript is the language this repository is
# written in, so the gate was blind to type errors in the code that defines it.
#
# The fix is a declaration, not a special case: the contract at
# gate-13-compiler-strictness.sh:1132 is "an adapter may declare a command, or
# declare nothing", and nothing makes the gate record SKIP with a reason. These
# tests pin both halves -- the command exists, and its silence is deliberate.


# Legacy-chain contract suite: hooks default to the orchestrator scenario path
# (XP_GATE_SCENARIO_HOOK=1); these cases pin the pre-commit gate-body chain
# semantics explicitly, so opt out of the scenario path here.
export XP_GATE_SCENARIO_HOOK=0
# Local legacy-chain fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO_ROOT/githooks/adapters/typescript.sh"
}

# Load the adapter's functions without running its dispatch.
load_adapter() {
  # shellcheck disable=SC1090
  source "$ADAPTER"
}

# @covers the adapter declares a type checker at all
@test "the typescript adapter declares compiler_check_command" {
  run grep -qE '^compiler_check_command\(\)' "$ADAPTER"
  [ "$status" -eq 0 ]
}

# @covers the declared command is tsc --noEmit, the type checker and not a bundler
@test "the declared command is tsc --noEmit" {
  # `compiler_check_command` answers from what is INSTALLED: it prefers
  # node_modules/.bin/tsc, falls back to `tsc` on PATH, and returns nothing when
  # neither exists. Run from an empty temp dir, neither did on this machine --
  # `tsc` is in node_modules here, not on PATH -- so the case silently measured
  # the "nothing installed" branch while its name promised the other one. CI has
  # tsc on PATH and passed, which is why the difference never showed.
  #
  # The fixture supplies the binary the branch is about, rather than relying on
  # whatever the machine happens to have.
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/bin/sh\n' > "$BATS_TEST_TMPDIR/bin/tsc"
  chmod +x "$BATS_TEST_TMPDIR/bin/tsc"
  run bash -c "cd '$BATS_TEST_TMPDIR' && touch tsconfig.json && PATH=\"$BATS_TEST_TMPDIR/bin:\$PATH\" && source '$ADAPTER' && compiler_check_command"
  [ "$status" -eq 0 ]
  [[ "$output" == *"tsc"* ]] || { echo "not a tsc command: [$output]"; return 1; }
  [[ "$output" == *"--noEmit"* ]] || { echo "missing --noEmit: [$output]"; return 1; }
}

# @covers the shell-quote helper uses bash builtins only; a gate command must not
# depend on sed or any other PATH-resolved tool in a minimal environment.
@test "the declared command survives a path with a single quote without external commands" {
  run bash -c '
    source "$1"
    PATH=/nonexistent
    item="a b$(printf "\047")c"
    quoted=$(_xp_gate_shell_quote "$item")
    eval "result=$quoted"
    printf "%s" "$result"
  ' _ "$ADAPTER"
  [ "$status" -eq 0 ]
  [ "$output" = "a b'c" ]
}

# @covers the gate resolves the adapters shipped BESIDE it, not the host's install
#
# Measured: an isolated install whose hook lives in <repo>/.git/hooks (CI, a
# worktree, a test fixture) resolved $HOME/.config/xp-gate/adapters, i.e. the
# HOST's adapters -- a different xp-gate version -- or nothing at all on a clean
# machine. <repo>/githooks does not exist in that layout, so neither the project
# nor the global tier can match, and #798's "script dir" doc comment described a
# tier the table never had.
@test "the gate resolves adapters shipped beside the hook" {
  local inst="$BATS_TEST_TMPDIR/isolated/.git/hooks"
  mkdir -p "$inst/adapters"
  cp "$REPO_ROOT/githooks/pre-commit" "$REPO_ROOT/githooks/hook-module-resolution.sh" \
     "$REPO_ROOT/githooks/adapter-common.sh" "$inst/"
  cp "$REPO_ROOT/githooks/adapters/typescript.sh" "$inst/adapters/typescript.sh"

  run bash -c '
    SCRIPT_DIR="'"$inst"'"
    GLOBAL_ADAPTER_DIR="/nonexistent-global-adapters"
    PROJECT_GITHOOKS="'"$BATS_TEST_TMPDIR"'/isolated/githooks"
    . "$SCRIPT_DIR/hook-module-resolution.sh"
    eval "$(sed -n "/^_hook_tier_base()/,/^}/p;/^_hook_resolve()/,/^}/p" "$SCRIPT_DIR/pre-commit")"
    ADAPTER_DIR="$( _hook_resolve adapter-common HOOK_ADAPTER_DIR_TIERS )"
    ADAPTER_DIR="${ADAPTER_DIR%/adapter-common.sh}"
    _hook_resolve typescript HOOK_ADAPTER_TIERS
  '
  [ "$status" -eq 0 ]
  [ "$output" = "$inst/adapters/typescript.sh" ]
}

# @covers SILENCE when there is no tsconfig -- the important half
#
# tsc without a config applies its own defaults, which are not the project's
# strictness setting. Running it would report on a configuration nobody chose, and
# inventing a command is the exact defect this repository keeps fixing: a verdict
# the gate did not compute. Empty output makes the gate record SKIP with a reason.
@test "no tsconfig means no command, so the gate reports SKIP rather than PASS" {
  local empty="$BATS_TEST_TMPDIR/no-tsconfig"
  mkdir -p "$empty"
  run bash -c "cd '$empty' && source '$ADAPTER' && compiler_check_command"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

# @covers the command never installs what it was asked to detect
#
# `npx tsc` would download a compiler during a gate. A gate must never wait on the
# network, and a probe must not install the thing it is probing for.
@test "the declared command does not use npx" {
  run bash -c "cd '$BATS_TEST_TMPDIR' && touch tsconfig.json && source '$ADAPTER' && compiler_check_command"
  [[ "$output" != *"npx"* ]]
}

# @covers a broken fixture is a probe bug, not a gate verdict
#
# The probe once truncated a multi-line second file with `read`, which takes one
# line, so tsconfig.json became a bare "{". tsc then reported TS1005 and the probe
# read that as the gate refusing clean code. The helper that writes probe files has
# to preserve multi-line content.
@test "the probe helper preserves multi-line second files" {
  run grep -qF 'xcontent=${extra#*"$TAB"}' "$REPO_ROOT/scripts/gate-language-probe.sh"
  [ "$status" -eq 0 ]
  # And it must not go back to `read`, which consumes a single line.
  run grep -c 'IFS=\$TAB read -r xpath xcontent' "$REPO_ROOT/scripts/gate-language-probe.sh"
  [ "$output" = "0" ]
}
