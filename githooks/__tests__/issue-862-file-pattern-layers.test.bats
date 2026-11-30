#!/usr/bin/env bats
#
# @test REQ-862 a layer pattern naming a FILE classifies that file
# @intent A layer boundary can be declared over directories OR over individual
#         files, and both are natural:
#
#             layers:
#               routing:
#                 patterns: ["src/router.js"]      # a file
#               bridge:
#                 patterns: ["src/bridge.js"]      # a file
#
#         The scanner derives the imported module's path with the EXTENSION
#         STRIPPED (`./router` from `'./router'`), then matches that against the
#         configured patterns. A directory pattern ends in `/**`, so the missing
#         extension never mattered; a FILE pattern keeps it, so `src/router.js`
#         never equalled `src/router` and the target layer stayed unclassified.
#
#         An unclassified target is not a violation, so the check reported
#         "0 violations" over a real forbidden edge -- the silent-pass shape this
#         gate exists to remove, one level down.
#
#         Measured 2026-11-29 on a two-file fixture: rc=0, "2 file(s)
#         classified, 0 violations", while bridge.js imported router.js.
#
# @covers AC-862-01 a file pattern is a layer boundary the scanner enforces
# @covers AC-862-02 the allowed edge is still allowed (anti-vacuity)
# @covers AC-862-03 directory patterns are unaffected (anti-vacuity)
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  CHECKER="$REPO/githooks/gate-6-layers.sh"
  WORK="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$WORK/src"
  cd "$WORK" || return 1
  git init -q
  git config user.email t@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
  echo 'export const r = 1;' > src/router.js
  printf "import { r } from './router';\nexport const b = r;\n" > src/bridge.js
  git add -A
}

teardown() {
  cd / || return 0
  rm -rf "$WORK"
}

run_checker() {
  run env XP_GATE_LAYER_CONFIG=architecture.yaml \
      XP_GATE_LAYER_BASELINE="$BATS_TEST_TMPDIR/.lb.json" \
      bash "$CHECKER"
}

@test "AC-862-01: an import across a file-level boundary is a violation" {
  cat > architecture.yaml <<'YAML'
layers:
  routing:
    patterns: ["src/router.js"]
  bridge:
    patterns: ["src/bridge.js"]
    allowedImports: []
YAML
  run_checker
  [ "$status" -eq 1 ] || {
    echo "bridge.js imports router.js across a declared boundary, but the checker"
    echo "reported no violation. A file pattern keeps its extension while the"
    echo "import target has it stripped, so the target never classified:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-862-02 anti-vacuity: an allowed file-level edge is not a violation" {
  cat > architecture.yaml <<'YAML'
layers:
  routing:
    patterns: ["src/router.js"]
  bridge:
    patterns: ["src/bridge.js"]
    allowedImports: ["routing"]
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "an explicitly allowed file-level edge was blocked:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-862-03 anti-vacuity: directory patterns behave as before" {
  mkdir -p src/lib
  echo 'export const l = 1;' > src/lib/l.js
  printf "import { l } from './lib/l';\nexport const b = l;\n" > src/bridge.js
  git add -A
  cat > architecture.yaml <<'YAML'
layers:
  lib:
    patterns: ["src/lib/**"]
  bridge:
    patterns: ["src/bridge.js"]
YAML
  run_checker
  [ "$status" -eq 1 ] || {
    echo "a directory-pattern boundary stopped being enforced:"
    printf '%s\n' "$output"
    false
  }
}
