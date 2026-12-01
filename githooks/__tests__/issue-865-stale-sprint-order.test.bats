#!/usr/bin/env bats
# @test REQ-865
# @intent A sprint nobody is driving has to be DECLINED, not DENIED -- and the
#         difference decides whether an abandoned sprint blocks unrelated work.
#
#         #551 made staleness detectable (SPRINT_STALE_DAYS) so a zombie sprint
#         stops reading as PASS. But the check sits AFTER the "delphi-reviewed.json
#         must exist" branch, so it is only reachable when that file is present.
#         For a phase>=1 sprint without one, the deny happens first and the stale
#         branch never runs:
#
#           $ bash sprint-gate.sh --pre-commit
#           {"decision":"deny","reason":"delphi-review not APPROVED..."}
#
#         A sprint abandoned a year ago therefore gets the SAME hard block as one
#         started this morning. That is #551 inverted: from "invisible" to "blocks
#         everything", with the `skip` it should give sitting unreachable between
#         the two.
#
#         The second half is the data source: with no `started_at` and no
#         `updated_at`, `read_sprint_age_days` returns empty and the sprint's age
#         is simply unknown -- even though the state file's mtime is right there.
#         Measured: setting that mtime to a year ago changed nothing.
# @covers AC-865-01, AC-865-02, AC-865-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  GATE="$REPO_ROOT/githooks/sprint-gate.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK/.sprint-state"
  cd "$WORK" || return 1
  git init -q .
  git config user.email t@t.t
  git config user.name t
  printf 'x\n' > a.txt
  git add -A
  git -c commit.gpgsign=false commit -q -m init --no-verify
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Write a sprint state file and, optionally, back-date both it and the directory.
#   $1 = JSON body
#   $2 = "old" to set an mtime a year in the past
_write_state() {
  printf '%s\n' "$1" > "$WORK/.sprint-state/sprint-state.json"
  if [ "${2:-}" = "old" ]; then
    touch -d "400 days ago" "$WORK/.sprint-state/sprint-state.json" 2>/dev/null \
      || touch -t 202001010000 "$WORK/.sprint-state/sprint-state.json"
  fi
}

# Run the gate and echo its decision.
_decide() {
  cd "$WORK" || return 1
  # The gate EXITS non-zero for deny (that is how pre-commit sees it), and a
  # command substitution whose last command failed makes the whole test fail under
  # bats' `set -e`. The decision is in the OUTPUT, so the status is discarded here
  # and asserted through the JSON by each case.
  bash "$GATE" --pre-commit 2>&1 || true
}

@test "AC-865-01: a stale sprint is SKIPPED even with no delphi-reviewed.json" {
  # The reported case A: status in_progress, phase 1, NO started_at, NO
  # delphi-reviewed.json, file untouched for over a year.
  _write_state '{"id":"sprint-old-01","title":"finished long ago","status":"in_progress","phase":1,"issue":"#1"}' old

  local out
  out=$(_decide)
  printf '%s\n' "$out" | grep -q '"decision":"skip"' || {
    echo "a year-old sprint was not declined; it got:"
    printf '%s\n' "$out"
    return 1
  }
  printf '%s\n' "$out" | grep -qi 'stale' || {
    echo "the skip does not name staleness as the reason: $out"
    return 1
  }
}

@test "AC-865-02: a FRESH sprint without delphi review is still DENIED" {
  # Anti-vacuity in the direction that matters most: making staleness precede the
  # approval check must not excuse a sprint that is simply unfinished.
  _write_state '{"id":"sprint-new","status":"in_progress","phase":1,"started_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}'

  local out
  out=$(_decide)
  printf '%s\n' "$out" | grep -q '"decision":"deny"' || {
    echo "a brand-new sprint without delphi review was not denied; it got:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-865-03: age falls back to the file's mtime when no timestamp exists" {
  # The second half: no started_at AND no updated_at, but the file has an mtime.
  # Reading it is the only way this sprint's age can ever be known.
  _write_state '{"id":"sprint-old-02","status":"in_progress","phase":1}' old

  local out
  out=$(_decide)
  printf '%s\n' "$out" | grep -q '"decision":"skip"' || {
    echo "with no started_at, the mtime was not used as the fallback; it got:"
    printf '%s\n' "$out"
    return 1
  }
}
