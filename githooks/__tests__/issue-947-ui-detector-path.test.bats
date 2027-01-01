#!/usr/bin/env bats

# @test REQ-947 Gate UI must find its detector in a CONSUMER project.
# @intent The detector was invoked as `src/npm-package/lib/ui-detector.ts` — a path
#         that only resolves inside xp-gate's own checkout. In any consumer project
#         it does not exist, so the detector could not run and Gate UI fell back to
#         the path heuristic for everyone. That fallback is explicitly the
#         conservative substitute for "the detector could not run" (#893), so the
#         two cases became indistinguishable.
# @covers AC-947-01, AC-947-02, AC-947-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # S6: the UI block moved to gate-entries/gate-UI-entry.sh
  PRE_PUSH="$REPO_ROOT/githooks/gate-entries/gate-UI-entry.sh"
}

@test "AC-947-01: the detector is not invoked by a bare project-relative path" {
  # The exact spelling that only works in this repository.
  run bash -c "grep -c 'npx -y tsx src/npm-package/lib/ui-detector.ts' '$PRE_PUSH'"
  [ "$output" -eq 0 ]
}

@test "AC-947-02: it is resolved beside the hook, with a project fallback" {
  # Beside the hook is how every other gate finds its own modules; the project path
  # stays last so this repository runs its working copy.
  run grep -c '_PRE_PUSH_GATE_DIR/lib/ui-detector.ts' "$PRE_PUSH"
  [ "$output" -ge 1 ]

  run grep -c 'XP_GATE_UI_DETECTOR' "$PRE_PUSH"
  [ "$output" -ge 1 ]
}

@test "installed CLI detector: the detector is also resolved from the installed xp-gate package via the CLI" {
  # Installed hooks live under ~/.config/xp-gate/hooks and do not ship lib/ui-detector.ts;
  # the package that owns the CLI does. Resolve it through `command -v xp-gate` so a
  # clean install does not fall back to the path heuristic (issue #1209).
  run grep -c '_xp_ui_detector_from_cli' "$PRE_PUSH"
  [ "$output" -ge 1 ]
  run grep -c 'realpathSync' "$PRE_PUSH"
  [ "$output" -ge 1 ]
}

@test "AC-947-03: a missing detector says so instead of silently degrading" {
  # The whole point of #893 was that "could not run" and "not a UI sprint" must not
  # look alike. A silent fallback recreates that.
  run grep -c 'detector not found' "$PRE_PUSH"
  [ "$output" -ge 1 ]
}
