#!/usr/bin/env bats
# @test REQ-811
# @intent `gate-6-layers.sh` only understood ONE spelling of `layers:`. Its awk parser skips
#         any line at the layer indent that starts with `- `, so the sequence form --
#         which is what most YAML authors write, and what `architecture.yaml` in the
#         reporter's repo used -- parsed to zero layers:
#
#           layers:
#             - name: shared
#               paths: ["src/shared/**"]
#
#         and the gate then reported
#
#           ❌ BLOCKED - architecture.yaml exists but declares no usable layers.
#                  reason: layer_config_unparsable
#           exit 2
#
#         on a repository whose 119 TypeScript files had ZERO violations. The same gate
#         PASSes the equivalent map form, so the verdict depended on how the config was
#         spelled rather than on the code.
#
# @intent WHY BOTH FORMS MUST STAY. The map form is not wrong and existing configs use it;
#         accepting only the sequence form would be the same defect pointing the other
#         way. And the fail-closed behaviour must survive: a config that genuinely has no
#         layers still has to BLOCK, or "unparsable" becomes a silent pass.
# @covers AC-811-11, AC-811-12, AC-811-13

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  CHECKER="$REPO_ROOT/src/npm-package/lib/gate-6-layers.js"
  WORK="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$WORK/src/shared" "$WORK/src/canary"
  cd "$WORK" || return 1
  git init -q . 2>/dev/null || true
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Run the checker against a given architecture.yaml body and echo its exit code.
_run_with_config() {
  local body="$1"
  mkdir -p "$WORK/.xp-gate"
  printf '%s\n' "$body" > "$WORK/architecture.yaml"
  ( cd "$WORK" && node "$CHECKER" >/dev/null 2>&1 ); echo $?
}

@test "AC-811-11: the SEQUENCE form declares layers instead of failing closed" {
  local rc
  rc=$(_run_with_config 'layers:
  - name: shared
    paths: ["src/shared/**"]
    allowed_imports: [shared]
  - name: canary
    paths: ["src/canary/**"]
    allowed_imports: [shared]')

  # 2 means "config present but unparsable" -- the defect. A clean project should be 0,
  # and a violation would be 1; both are answers, which is the point.
  [ "$rc" -ne 2 ] || {
    echo "the standard sequence form was reported as unparsable (rc=2)"
    echo "the verdict now depends on how the config is written, not on the code (#811)"
    return 1
  }
}

@test "AC-811-12 anti-vacuity: the MAP form still works" {
  local rc
  rc=$(_run_with_config 'layers:
  shared:
    paths: ["src/shared/**"]
    allowed_imports: [shared]
  canary:
    paths: ["src/canary/**"]
    allowed_imports: [shared]')

  [ "$rc" -ne 2 ] || {
    echo "the map form broke; this would be the same defect pointing the other way"
    return 1
  }
}

@test "AC-811-13 fail-closed: a config with NO layers still BLOCKs" {
  # The fix must not turn "I could not find any layers" into a pass.
  local rc
  rc=$(_run_with_config 'not_layers:
  - name: shared
    paths: ["src/shared/**"]')

  [ "$rc" -eq 2 ] || {
    echo "a config with no usable layers exited $rc, expected 2 (fail-closed)"
    return 1
  }
}
