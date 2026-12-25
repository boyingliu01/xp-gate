#!/usr/bin/env bats
#
# @test REQ-878 a perfect consensus must be backed by the ledger it was concluded from
# @intent The first design for the finding ledger said "an open critical finding implies
#         consensus_ratio < 1.0". The technical seat caught the hole at R3: that rule
#         only binds WHEN `findings[]` is present, so an evidence file that simply
#         OMITS the array satisfies it vacuously -- the anti-forgery check could be
#         bypassed by deleting the evidence it examines.
#
#         The field cannot just become required: every evidence file written before
#         this change lacks it, and requiring it would invalidate them all at once,
#         blocking pushes for a reason older than the rule.
#
#         SO THE CHECK IS ON THE CLAIM, NOT THE FIELD. `consensus_ratio: 1.0` asserts
#         that NOTHING was open. That is the one claim that has to be evidenced: a
#         panel reporting no open finding at all must show the ledger it concluded
#         that from. A ratio below 1.0 already admits something was open, so a missing
#         ledger there hides nothing that changes the verdict.
#
#         Findings stay OBSERVATIONAL otherwise: a well-formed ledger never fails a
#         push on its contents, because the ratio -- not the entry count -- is what
#         the threshold is defined over.
#
# @covers AC-878-01 ratio 1.0 without a ledger is rejected
# @covers AC-878-02 ratio below 1.0 without a ledger is accepted (transition path)
# @covers AC-878-03 ratio 1.0 WITH a ledger is accepted (anti-vacuity)
# @covers AC-878-04 a ledger entry without a severity is rejected
# @covers AC-878-05 findings that are not an array are rejected
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  VALIDATOR="$REPO/githooks/lib/validate-code-walkthrough.cjs"
  HEAD_SHA="$(git -C "$REPO" rev-parse HEAD)"
  # ONE epoch base for both timestamps. Two separate `date` calls straddle a
  # second tick: the first prints second S, the second prints S+1 after the
  # hour shift, and the validator's `expires - timestamp === 3600` rejects
  # "expires must be exactly one hour after timestamp" -- observed on CI in
  # the sibling gate-mw-ancestor-evidence suite (run 50115292698). Derive
  # both from the same second, as gate-cjs-source-detection and
  # gate-m2-threshold already do.
  _base_epoch="$(date -u +%s)"
  NOW="$(date -u -d "@${_base_epoch}" +%Y-%m-%dT%H:%M:%SZ)"
  LATER="$(date -u -d "@$((_base_epoch + 3600))" +%Y-%m-%dT%H:%M:%SZ)"
  WORK="$(mktemp -d)"
}

teardown() {
  [ -n "$WORK" ] && rm -rf "$WORK"
}

# Write an evidence file with the given ratio and optional findings payload.
# `findings_json` is a raw JSON fragment ("null" means: omit the field entirely).
evidence() {
  local ratio="$1" findings_json="${2:-null}" out="$WORK/ev.json"
  {
    printf '{"mode":"code-walkthrough","commit":"%s","branch":"fixture","timestamp":"%s","expires":"%s",' "$HEAD_SHA" "$NOW" "$LATER"
    printf '"consensus_ratio":%s,"verdict":"APPROVED",' "$ratio"
    if [ "$findings_json" != "null" ]; then printf '"findings":%s,' "$findings_json"; fi
    printf '"experts":['
    printf '{"role":"architecture","requested_model":"m1","resolved_model":"r1","result_type":"delphi_expert_result","channel":"external","verdict":"APPROVED"},'
    printf '{"role":"technical","requested_model":"m2","resolved_model":"r2","result_type":"delphi_expert_result","channel":"external","verdict":"APPROVED"},'
    printf '{"role":"security","requested_model":"m3","resolved_model":"r3","result_type":"delphi_expert_result","channel":"external","verdict":"APPROVED"}'
    printf ']}'
  } > "$out"
  printf '%s' "$out"
}

@test "AC-878-01: ratio 1.0 with no ledger is rejected" {
  # The T7b bypass itself: claim perfection, omit the array.
  local file
  file="$(evidence 1.0 null)"
  run node "$VALIDATOR" "$file" "$HEAD_SHA" fixture
  [ "$status" -ne 0 ] || {
    echo "a ratio of 1.0 passed with no ledger, so omission still bypasses the check"
    false
  }
  [[ "$output" == *"findings ledger"* ]] || {
    echo "the rejection does not explain what is missing:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-878-02: ratio below 1.0 with no ledger is still accepted" {
  # Transition path. Old evidence files carry a sub-perfect ratio and no ledger; they
  # must keep working, or this change blocks every branch reviewed before it.
  local file
  file="$(evidence 0.9 null)"
  run node "$VALIDATOR" "$file" "$HEAD_SHA" fixture
  [ "$status" -eq 0 ] || {
    echo "a legitimate 0.9 review was rejected for lacking a field it predates:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-878-03: ratio 1.0 WITH a ledger is accepted" {
  # Anti-vacuity: a check that rejected every 1.0 would satisfy AC-878-01 while
  # making a perfect review unsubmittable.
  local file
  file="$(evidence 1.0 '[{"id":"F1","seat":"technical","severity":"minor","status":"REJECTED","location":"x.ts","title":"nit"}]')"
  run node "$VALIDATOR" "$file" "$HEAD_SHA" fixture
  [ "$status" -eq 0 ] || {
    echo "a backed 1.0 review was rejected, so the field can never be satisfied:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-878-04: a ledger entry without a severity is rejected" {
  # "Unreadable" must not be read as "harmless": severity is what decides whether an
  # entry is critical.
  local file
  file="$(evidence 1.0 '[{"id":"F1","seat":"technical","status":"OPEN","location":"x.ts","title":"no severity"}]')"
  run node "$VALIDATOR" "$file" "$HEAD_SHA" fixture
  [ "$status" -ne 0 ]
  [[ "$output" == *"severity"* ]]
}

@test "AC-878-05: findings that are not an array is rejected" {
  local file
  file="$(evidence 1.0 '"not-an-array"')"
  run node "$VALIDATOR" "$file" "$HEAD_SHA" fixture
  [ "$status" -ne 0 ]
  [[ "$output" == *"must be an array"* ]]
}
