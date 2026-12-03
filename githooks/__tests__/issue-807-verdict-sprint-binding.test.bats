#!/usr/bin/env bats
# @test REQ-807
# @intent `sprint-gate.sh --pre-commit` granted `checks-passed` -- the only reason that
#         licenses a PASS (#584) -- on the strength of a DELPHI VERDICT THAT BELONGED TO A
#         DIFFERENT SPRINT.
#
#         Measured in a consumer repo: current sprint `started_at = 2026-11-03T06:55:34Z`,
#         on disk a `.sprint-state/delphi-reviewed.json` with `verdict = APPROVED` and
#         `timestamp = 2026-10-12T16:28:50Z` -- 22 days BEFORE the sprint began, left over
#         from the previous one:
#
#           {"decision":"allow","allow_reason":"checks-passed",
#            "message":"delphi-review APPROVED, sprint phase 4 validated ..."}
#           rc=0
#
#         `read_verdict()` takes `.verdict` and nothing else; `started_at` is used only to
#         compute sprint AGE (#551). Nothing compares the approval against the sprint it is
#         supposed to endorse, so an old approval endorses every later commit.
#
# @intent WHY THIS IS THE WORST SHAPE. It is a PASS with a plausible message attached. The
#         user reads "delphi-review APPROVED" and believes this change was reviewed; the
#         review happened weeks earlier, for something else. It is also not caught by
#         anything downstream, because the gate reports success.
#
#         Both halves of the report are pinned: a stale approval must not license a pass,
#         and a state file that cannot be read must not quietly allow either.
# @covers AC-807-11, AC-807-12, AC-807-13

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  GATE="$REPO_ROOT/githooks/sprint-gate.sh"
  WORK="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$WORK/.sprint-state"
  cd "$WORK" || return 1
  git init -q . 2>/dev/null || true
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Write a sprint state whose start is `started_at`, plus an approval at `approved_at`.
_seed() {
  local started_at="$1" approved_at="$2" verdict="${3:-APPROVED}"
  cat > "$WORK/.sprint-state/sprint-state.json" <<EOF
{"id":"sprint-current","phase":4,"status":"in_progress","started_at":"$started_at"}
EOF
  cat > "$WORK/.sprint-state/delphi-reviewed.json" <<EOF
{"verdict":"$verdict","timestamp":"$approved_at","consensus_ratio":0.95}
EOF
}

@test "AC-807-11: an approval from BEFORE the sprint does not license checks-passed" {
  # Dates relative to NOW, not the report's literal ones: its sprint was 22 days old by the
  # time of measurement, so the #865 staleness check fired first and the verdict binding
  # was never reached. A 2-day-old sprint is fresh, which isolates THIS defect.
  _seed "$(date -u -d '2 days ago' +%Y-%m-%dT%H:%M:%S.000Z)" \
        "$(date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ)"

  run bash -c "cd '$WORK' && bash '$GATE' --pre-commit"
  if printf '%s' "$output" | grep -q 'checks-passed'; then
    echo "a verdict dated 22 days BEFORE the sprint licensed checks-passed:"
    printf '%s\n' "$output"
    echo "the approval belongs to a previous sprint and endorses nothing (#807)"
    return 1
  fi
}

@test "AC-807-12 anti-vacuity: an approval from WITHIN the sprint still passes" {
  # Refusing every approval would satisfy the case above and break the gate.
  _seed "$(date -u -d '2 days ago' +%Y-%m-%dT%H:%M:%S.000Z)" \
        "$(date -u -d '1 day ago' +%Y-%m-%dT%H:%M:%SZ)"

  run bash -c "cd '$WORK' && bash '$GATE' --pre-commit"
  printf '%s' "$output" | grep -q 'checks-passed' || {
    echo "a current, valid approval no longer licenses checks-passed:"
    printf '%s\n' "$output"
    return 1
  }
}

@test "AC-807-13: an unreadable state file does not silently allow" {
  # "I could not read the sprint state" is not "the sprint is fine" (#686 family).
  printf '{ this is not json\n' > "$WORK/.sprint-state/sprint-state.json"
  cat > "$WORK/.sprint-state/delphi-reviewed.json" <<'EOF'
{"verdict":"APPROVED","timestamp":"2026-11-04T10:00:00Z"}
EOF

  run bash -c "cd '$WORK' && bash '$GATE' --pre-commit"
  if printf '%s' "$output" | grep -q 'checks-passed'; then
    echo "an unparseable sprint-state.json still licensed checks-passed:"
    printf '%s\n' "$output"
    return 1
  fi
}
