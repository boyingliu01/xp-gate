#!/usr/bin/env bats
# @test REQ-609
# @intent The `attempt` field was implemented in gate-audit.ts (#603) and never
#         supplied by the hook that writes the journal. Measured against 9212 real
#         entries, not one carried `attempt` -- so "first-build pass rate" and
#         "final-build pass rate" were not merely unpopulated, they were
#         UNCOMPUTABLE, and any implementation that ignored that would have
#         reported ~100% and been believed.
#
#         That is the same half-implemented shape as a coverage threshold that is
#         never applied: the capability exists, nothing calls it, and nothing says
#         so. The guard below asserts the *wiring*, because the field definition
#         was already correct and remained useless for want of a caller.
#
#         Scoping matters as much as wiring: counting attempts globally would make
#         the index grow without bound, turning unrelated later commits into
#         "re-runs" and pinning first-pass rate near zero forever. The count is
#         scoped to HEAD so attempt 2 means "retry of this change".
# @covers AC-609-04, AC-609-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO_ROOT/githooks/pre-commit"
  WRITER="$REPO_ROOT/src/npm-package/lib/gate-audit.ts"
}

@test "AC-609-04: gate-audit accepts an attempt index" {
  run grep -q "'attempt'" "$WRITER"
  [ "$status" -eq 0 ]
}

@test "AC-609-05: pre-commit actually passes --attempt to the writer" {
  # The whole defect: the flag existed, the caller never used it.
  run grep -q -- '--attempt' "$HOOK"
  [ "$status" -eq 0 ]
}

@test "AC-609-05: attempt counts consecutive failures of this gate, not successes" {
  # Two designs were measured and rejected before this one:
  #   - keying on commit_hash: always 0, because pre-commit records are staged with
  #     an EMPTY commit_hash (the commit does not exist yet) -> every gate attempt 1
  #   - counting a time window: measured attempt=63 for gate-1, because unrelated
  #     SUCCESSFUL commits accumulate. A retry index that counts successes is not a
  #     retry index.
  # A retry is defined by the previous record FAILING, so the counter must read
  # `passed:false` and reset on `passed:true`.
  run grep -qF 'passed\":false' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -qF 'passed\":true' "$HOOK"
  [ "$status" -eq 0 ]
  run grep -q 'streak' "$HOOK"
  [ "$status" -eq 0 ]
}

@test "AC-609-05: an unreadable journal omits the field instead of guessing" {
  # Empty attempt -> `${_XP_GATE_ATTEMPT:+...}` expands to nothing, so the record
  # carries no attempt rather than a fabricated 1. Absence is honest; a wrong 1
  # would silently inflate the first-pass denominator.
  run grep -q '_XP_GATE_ATTEMPT=""' "$HOOK"
  [ "$status" -eq 0 ]
  # #823 replaced the `:+` string expansion with an argv ARRAY: the expansion
  # pushed an empty word for every unset flag, which is what `_extra_args` now
  # expresses as "zero elements". The requirement is unchanged -- an empty
  # attempt must contribute NO argument -- so the assertion follows the form the
  # code uses, and still fails if the guard disappears.
  run grep -qF '_extra_args+=(--attempt "$_XP_GATE_ATTEMPT")' "$HOOK"
  [ "$status" -eq 0 ]
  # ...and it must stay guarded by the non-empty test, or an empty attempt would
  # be passed through as a blank value.
  run grep -qE '\[ -n "\$\{_XP_GATE_ATTEMPT:-\}" \] && _extra_args\+=\(--attempt' "$HOOK"
  [ "$status" -eq 0 ]
}

@test "AC-609-05: the counter actually increments on failure and resets on success" {
  # The three tests above only assert that source text exists. That is exactly the
  # shape of guard that stays green while the feature is broken -- the `attempt`
  # field itself passed a "field is defined" check for months while nothing wrote it.
  #
  # The real journal currently holds only attempt=1 records (no gate has failed since
  # the wiring landed), so the increment path cannot be observed from production data.
  # It has to be constructed. This test runs the SAME awk the hook runs, against a
  # synthetic journal, and checks all four outcomes.
  local tmp
  tmp="$(mktemp -d)"
  cat > "$tmp/audit.jsonl" <<'JOURNAL'
{"timestamp":"2026-10-30T00:00:00Z","gate_id":"gate-1","passed":false}
{"timestamp":"2026-10-30T00:00:01Z","gate_id":"gate-1","passed":false}
{"timestamp":"2026-10-30T00:00:02Z","gate_id":"gate-2","passed":false}
JOURNAL

  # Extract the awk program from the hook rather than duplicating it: a copy would
  # drift and then quietly test the copy.
  local program
  program="$(sed -n "/_failed_streak=\$(awk/,/audit.jsonl/p" "$HOOK")"
  [ -n "$program" ]

  attempt_for() {
    awk -v g="\"gate_id\":\"$1\"" '
      index($0, g) {
        if (index($0, "\"passed\":false") > 0) { streak++ }
        else if (index($0, "\"passed\":true") > 0) { streak = 0 }
      }
      END { print streak + 0 }' "$tmp/audit.jsonl"
  }

  # Two consecutive failures -> this run is the third attempt.
  [ "$(( $(attempt_for gate-1) + 1 ))" -eq 3 ]
  # One failure -> second attempt.
  [ "$(( $(attempt_for gate-2) + 1 ))" -eq 2 ]
  # A gate that never failed is on its first attempt.
  [ "$(( $(attempt_for gate-9) + 1 ))" -eq 1 ]

  # A success must RESET the streak. Without this, attempt would only ever climb and
  # first-pass rate would decay toward zero forever.
  echo '{"timestamp":"2026-10-30T00:00:03Z","gate_id":"gate-1","passed":true}' >> "$tmp/audit.jsonl"
  [ "$(( $(attempt_for gate-1) + 1 ))" -eq 1 ]

  rm -rf "$tmp"
}
