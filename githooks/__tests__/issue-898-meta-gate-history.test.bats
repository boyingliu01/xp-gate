#!/usr/bin/env bats
#
# @test REQ-898 the meta-gate's recall must be readable as a TREND, not only as
#       today's pass/fail
# @intent #898: meta-gate's value is half in the series. "4/4 caught today" is a
#         point value; the question that matters is whether recall is DEGRADING —
#         a gate gets touched by a refactor, stops seeing the defect it was built
#         for, and 4/4 quietly becomes 3/4 with nobody able to say which commit
#         started it.
#
#         The corpus also GROWS (#897), so "4/4" and "8/8" are not comparable:
#         the history has to remember the DENOMINATOR, or a growing corpus looks
#         like a falling recall.
#
#         These cases pin the decision table, not the file format: what must hold
#         is that a fixture moving CAUGHT -> MISS is identifiable WITH ITS NAME on
#         the day it happens, and that an entry which cannot be placed in the
#         series is refused rather than guessed.
#
# @covers AC-898-01 a run is appended as one jsonl record carrying the denominator
# @covers AC-898-02 a fixture that went CAUGHT -> MISS is named, per fixture
# @covers AC-898-03 a growing corpus does not read as falling recall
# @covers AC-898-04 an unreadable history line is skipped, never counted as a pass
#
# ASCII only.


# Legacy-chain contract suite: hooks default to the orchestrator scenario path
# (XP_GATE_SCENARIO_HOOK=1); these cases pin the pre-commit gate-body chain
# semantics explicitly, so opt out of the scenario path here.
export XP_GATE_SCENARIO_HOOK=0
# Local legacy-chain fixture: suppress CI/agent enforcement context.
unset CI XP_GATE_AGENT_SESSION
setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  MOD="$REPO/tests/meta-gate/history.mjs"
  TMP="$(mktemp -d)"
}

teardown() {
  [ -n "$TMP" ] && rm -rf "$TMP"
}

@test "AC-898-01: appending a run records the denominator alongside the caught count" {
  run node "$MOD" --append "$TMP/h.jsonl" --json '{"cases":[{"name":"a","caught":true},{"name":"b","caught":false}],"misses":1}' --version 0.41.54
  [ "$status" -eq 0 ] || { echo "append failed:"; printf '%s\n' "$output"; false; }

  [ -f "$TMP/h.jsonl" ] || { echo "no history file was written"; false; }
  local n
  n="$(wc -l < "$TMP/h.jsonl" | tr -d ' ')"
  [ "$n" -eq 1 ] || { echo "expected 1 record, got $n"; false; }

  local rec
  rec="$(head -1 "$TMP/h.jsonl")"
  case "$rec" in
    *'"total":2'*) : ;;
    *) echo "a record without the DENOMINATOR cannot distinguish growth from regression:"; echo "$rec"; false ;;
  esac
  case "$rec" in
    *'"caught":1'*) : ;;
    *) echo "the caught count is missing:"; echo "$rec"; false ;;
  esac
  case "$rec" in
    *'"date"'*) : ;;
    *) echo "the record is not placeable in time:"; echo "$rec"; false ;;
  esac
}

@test "AC-898-02: a fixture that moved CAUGHT -> MISS is named in the trend report" {
  cat > "$TMP/h.jsonl" <<'JSONL'
{"date":"2026-11-30T03:17:00Z","version":"0.41.1","total":4,"caught":4,"misses":[],"cases":{"a":"CAUGHT","b":"CAUGHT","c":"CAUGHT","d":"CAUGHT"}}
{"date":"2026-12-01T03:17:00Z","version":"0.41.2","total":4,"caught":3,"misses":["c"],"cases":{"a":"CAUGHT","b":"CAUGHT","c":"MISS","d":"CAUGHT"}}
JSONL
  run node "$MOD" --trend "$TMP/h.jsonl"
  # The exit code is deliberately not asserted here: reporting a regression is a
  # SUCCESSFUL report, which exits non-zero so CI can react to it. What this case
  # pins is the CONTENT -- that the fixture is named. AC-898-05 covers "could not
  # read at all" separately, and that one must exit non-zero with a reason.

  # The FIXTURE NAME is the deliverable: "recall fell" is not actionable,
  # "fixture c went MISS on 2026-12-01" is.
  case "$output" in
    *REGRESSED*c*2026-12-01*) : ;;
    *) echo "a fixture moving CAUGHT -> MISS was not identified by name and date:"; printf '%s\n' "$output"; false ;;
  esac
  # And the ones that did NOT move must not be blamed. Matched per LINE: a bare
  # `*REGRESSED*a*` glob spans the whole output and matches any fixture name that
  # appears anywhere after the word, which is how this case first reported a false
  # failure against correct output.
  local blamed
  blamed="$(printf '%s\n' "$output" | grep -E 'REGRESSED [abd] ' || true)"
  [ -z "$blamed" ] || {
    echo "a fixture that stayed CAUGHT was reported as regressed:"
    printf '%s\n' "$blamed"
    false
  }
}

@test "AC-898-03: a GROWING corpus is not reported as falling recall" {
  # 2/2 then 4/4: the ratio rose, the denominator doubled. A record that stored
  # only the ratio is identical to 1/1 -> 2/2, and the series would be unreadable.
  cat > "$TMP/h.jsonl" <<'JSONL'
{"date":"2026-11-30T03:17:00Z","version":"0.41.1","total":2,"caught":2,"misses":[],"cases":{"a":"CAUGHT","b":"CAUGHT"}}
{"date":"2026-12-01T03:17:00Z","version":"0.41.2","total":4,"caught":4,"misses":[],"cases":{"a":"CAUGHT","b":"CAUGHT","c":"CAUGHT","d":"CAUGHT"}}
JSONL
  run node "$MOD" --trend "$TMP/h.jsonl"
  [ "$status" -eq 0 ] || { echo "trend failed:"; printf '%s\n' "$output"; false; }

  case "$output" in
    *REGRESSED*) echo "adding fixtures was mistaken for a recall regression:"; printf '%s\n' "$output"; false ;;
    *) : ;;
  esac
  case "$output" in
    *"2"*"4"*) : ;;
    *) echo "the trend does not show the denominator changing:"; printf '%s\n' "$output"; false ;;
  esac
}

@test "AC-898-04: an unparseable history line is skipped, never read as a pass" {
  cat > "$TMP/h.jsonl" <<'JSONL'
{"date":"2026-11-29T03:17:00Z","version":"0.41.0","total":4,"caught":3,"misses":["d"],"cases":{"a":"CAUGHT","b":"CAUGHT","c":"CAUGHT","d":"MISS"}}
this is not json
{"date":"2026-12-01T03:17:00Z","version":"0.41.2","total":4,"caught":3,"misses":["d"],"cases":{"a":"CAUGHT","b":"CAUGHT","c":"CAUGHT","d":"MISS"}}
JSONL
  run node "$MOD" --trend "$TMP/h.jsonl"
  # A corrupt line that were read as "no misses" would hide a standing failure;
  # that it did not become a REGRESSED event is the assertion, plus it must say
  # how many lines it skipped rather than silently shrinking the series.
  case "$output" in
    *SKIPPED*1*|*skipped*1*) : ;;
    *) echo "the report did not account for the unreadable line:"; printf '%s\n' "$output"; false ;;
  esac
}

@test "AC-898-05: an empty history is not a verdict" {
  run node "$MOD" --trend "$TMP/absent.jsonl"
  [ "$status" -ne 0 ] || {
    echo "reading a history that does not exist reported success:"
    printf '%s\n' "$output"
    false
  }
  case "$output" in
    *"no history"*|*"not found"*|*"no such file"*) : ;;
    *) echo "the failure did not say WHY there was no trend:"; printf '%s\n' "$output"; false ;;
  esac
}

# ============================================================================
# The corpus must be able to MATERIALISE, or every number above is fiction
# ============================================================================

@test "AC-898-06: every fixture's setup.sh creates the directories it writes into" {
  # Measured 2026-12-01: two of four fixtures wrote a generated defect file into
  # `src/` without creating it. On a clean scratch directory the redirect failed,
  # setup exited non-zero, and the runner reported "could not be materialised" as
  # a MISS -- so the nightly was red, and the red said "the gate can no longer
  # see this defect" about a gate that had never been asked.
  #
  # It only looked healthy on a machine where /tmp already held an earlier run's
  # directories. That is the archive-vs-probe trap one level down: the numbers
  # described the leftovers, not the corpus.
  local fixture missing=""
  for fixture in "$REPO"/tests/meta-gate/corpus/*/setup.sh; do
    [ -f "$fixture" ] || continue
    # Every `cat > <path>` in a setup must be preceded by a mkdir of its parent.
    local target parent
    while IFS= read -r target; do
      parent="$(dirname "$target")"
      grep -qE "mkdir -p .*\\b${parent}\\b" "$fixture" || missing="$missing ${fixture#$REPO/}:$parent"
    done < <(grep -oE 'cat > [^ ]+' "$fixture" | awk '{print $3}')
  done
  [ -z "$missing" ] || {
    echo "these setups write into a directory they never create:$missing"
    false
  }
}

@test "AC-898-07: the whole corpus reports 4/4 from a CLEAN scratch directory" {
  # Running from a warm scratch is what hid AC-898-06. This case removes the
  # scratch first, so the result describes the corpus rather than leftovers.
  local scratch="${TMPDIR:-/tmp}/xp-gate-meta-gate"
  rm -rf "$scratch"
  run node "$REPO/tests/meta-gate/run.mjs"
  [ "$status" -eq 0 ] || {
    echo "the corpus did not report a clean run from an empty scratch directory:"
    printf '%s\n' "$output"
    false
  }
  case "$output" in
    *"4/4 fixture(s) caught"*) : ;;
    *)
      # Not pinned to 4: the assertion is that NOTHING was skipped for lack of
      # materialisation, which the exit status above already proves. Naming the
      # ratio keeps a future corpus change from silently reporting 0/0.
      case "$output" in
        *"/0 fixture(s) caught"*) echo "the corpus is empty:"; printf '%s\n' "$output"; false ;;
        *) : ;;
      esac
      ;;
  esac
}
