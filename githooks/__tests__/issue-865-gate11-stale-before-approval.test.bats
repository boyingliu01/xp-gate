#!/usr/bin/env bats
# @test REQ-865 Gate 11 judges staleness before the delphi APPROVED check
# @intent A sprint that has been in_progress for a long time, with no
#         delphi-reviewed.json and no started_at/updated_at, must be SKIPped as
#         STALE rather than hard-DENYed. Staleness used to be checked only after
#         APPROVED passed, and the age reader had no file-mtime fallback, so the
#         same abandoned sprint was blocked forever instead of skipped.
# @covers AC-865-01

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO_ROOT/githooks/sprint-gate.sh"
  WORK="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$WORK/.sprint-state"
  git -C "$WORK" init -q 2>/dev/null
  git -C "$WORK" config user.email t@example.com
  git -C "$WORK" config user.name t
  printf 'x\n' > "$WORK/README.md"
  git -C "$WORK" add README.md
  git -C "$WORK" commit -q -m init 2>/dev/null
  cp "$GATE" "$WORK/sprint-gate.sh"
  chmod +x "$WORK/sprint-gate.sh"
}

@test "an abandoned sprint with no timestamps and no delphi file is SKIPped as STALE, not DENIED" {
  # Legacy state: no started_at, no updated_at, phase 1, in_progress.
  printf '{"id":"sprint-old-01","status":"in_progress","phase":1,"issue":"#1"}\n' \
    > "$WORK/.sprint-state/sprint-state.json"
  # Make the file look a year old so the mtime fallback is the only age source.
  # touch -t is POSIX: works on GNU, BSD/macOS and Git Bash (touch -d is GNU-only).
  touch -t 202601010000 "$WORK/.sprint-state/sprint-state.json"
  run bash -c "cd '$WORK' && bash ./sprint-gate.sh --pre-commit 2>&1"
  [[ "$output" == *'STALE SPRINT'* ]] || { echo "expected STALE SPRINT skip, got: $output"; false; }
  [[ "$output" != *'"decision":"deny"'* ]]
}
