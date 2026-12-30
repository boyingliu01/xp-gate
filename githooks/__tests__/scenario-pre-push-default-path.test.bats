#!/usr/bin/env bats
# @test REQ-CHECK-HOOK-SCENARIO
# @intent Default path (orchestrator scenario) for pre-push: `xp-gate check
#         --scenario pre-push` must evaluate the push-only gates and report each
#         verdict with a reason (SKIP reasons reachable, not reason_not_recorded).
#         AR-01 (walkthrough): default-path behaviour needs hook-level coverage
#         equivalent to the legacy contract suites.
# @covers AC-CHECKSCENARIO-REPORT-01
setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  CLI="$REPO_ROOT/src/npm-package/bin/xp-gate.js"
  HASH=$(node -e 'console.log(require(process.argv[1]).computeManifestHash())' \
    "$REPO_ROOT/src/npm-package/lib/gate-manifest-integrity.js")
  TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q
  git config user.email t@test.example
  git config user.name Test
  mkdir -p .xp-gate src
  echo '{}' > .xp-gate/lint-baseline.json
  echo 'export const a = 1;' > src/a.ts
  git add .
  git commit -q --no-verify -m init
  mkdir -p .git/hooks
  cp -r "$REPO_ROOT/githooks/." .git/hooks/
  rm -rf .git/hooks/__tests__
  rm -f .git/hooks/*.md
}

teardown() {
  cd /
  rm -rf "$TEST_DIR"
}

@test "AC-CHECKSCENARIO-REPORT-01: scenario pre-push evaluates push-only gates and reports reasons" {
  run env XP_GATE_CLI="$CLI" XP_GATE_ONLY_GATE=MP,ML,UI,S,MW \
    node "$CLI" check --scenario pre-push --manifest-hash "$HASH" .
  # MW fails without walkthrough evidence in this fixture, so the run exits
  # non-zero — assert the status explicitly rather than discarding it.
  [ "$status" -ne 0 ]
  local out="$output"
  [[ "$out" == *"gate G-MIRROR-HOOK = "* ]]
  [[ "$out" == *"gate G-MOCK = "* ]]
  [[ "$out" == *"gate G-UI = "* ]]
  [[ "$out" == *"gate G-PREPUSH-SPRINT = "* ]]
  [[ "$out" == *"gate G-WALKTHROUGH = "* ]]
  # The push-only gates must carry a real reason (the legacy body did not get
  # pushed files on a root commit before the --root fix).
  [[ "$out" != *"reason_not_recorded"* ]]
  [[ "$out" == *"gate G-MOCK = SKIP (module_not_found)"* || "$out" == *"gate G-MOCK = PASS"* ]]
}
