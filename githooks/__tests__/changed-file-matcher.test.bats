#!/usr/bin/env bats


# Default orchestrator scenario path (S6 migration): pin the checkout CLI so
# the hook routes through xp-gate check --scenario pre-commit.
XP_GATE_CLI="${XP_GATE_CLI:-$BATS_TEST_DIRNAME/../../src/npm-package/bin/xp-gate.js}"
export XP_GATE_CLI
# Local fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
setup() {
  TEST_DIR=$(mktemp -d)

  cd "$TEST_DIR"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"

  # #798: pre-commit is now an entry point that sources gate-driver.sh and
  # gate-entries/*.sh, so running the repo's pre-commit from inside a temp
  # project needs the whole set installed next to it. Install into the fixture's
  # own hook directory and run THAT copy -- which is also closer to what a user
  # actually executes.
  # shellcheck source=/dev/null
  . "$BATS_TEST_DIRNAME/helpers/install-hook-set.bash"
  install_hook_set "$BATS_TEST_DIRNAME/.." "$TEST_DIR/.git/hooks"
  HOOK_PATH="$TEST_DIR/.git/hooks/pre-commit"
  # Scenario path needs the Boy Scout lint baseline (fail-closed policy).
  mkdir -p "$TEST_DIR/.xp-gate"
  echo '{}' > "$TEST_DIR/.xp-gate/lint-baseline.json"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

run_hook_for() {
  local file_path="$1"

  mkdir -p "$(dirname -- "$file_path")"
  printf '%s\n' "fixture" > "$file_path"
  git add -- "$file_path"
  run env SKIP_VERSION_CHECK=1 XP_GATE_LANG=documentation-only bash "$HOOK_PATH"
}

assert_matcher_available() {
  [[ ! "$output" =~ "any_changed_files_match: command not found" ]]
}

@test "doc-only staged files skip code, IaC, and SAST gates" {
  run_hook_for "docs/policy notes.md"

  assert_matcher_available
  # Scenario verdict rows replace the legacy gate-body prose: a docs-only commit
  # leaves the code/SAST gates SKIPPED with a reason, never PASS.
  [[ "$output" == *"gate G-LINT = SKIP (no_matching_files)"* ]]
  [[ "$output" == *"gate G-SAST = SKIP (no supported language files changed)"* ]]
  # #800 / SC-01: no IaC file in the change set is a SKIP with a reason, never
  # a PASS (the TS handler now agrees with the shell twin).
  [[ "$output" == *"gate G-IAC = SKIP (no_iac_files_changed)"* ]]
  [[ "$output" == *"gate G-TEST = SKIP (docs_only_change)"* ]]
}

@test "JavaScript staged files activate code and SAST but skip IaC" {
  run_hook_for "src/-entry file.js"

  assert_matcher_available
  [[ "$output" != *"gate G-LINT = SKIP (no_matching_files)"* ]]
  [[ "$output" != *"gate G-SAST = SKIP (no supported language files changed)"* ]]
  # A .js file is not IaC: the IaC gate has nothing to scan -> SKIP with reason.
  [[ "$output" == *"gate G-IAC = SKIP (no_iac_files_changed)"* ]]
}

@test "YAML staged files activate lint and IaC but skip SAST" {
  run_hook_for "infra/-deployment file.yaml"

  assert_matcher_available
  [[ "$output" == *"gate G-SAST = SKIP (no supported language files changed)"* ]]
  [[ "$output" == *"gate G-IAC = PASS"* ]]
}
