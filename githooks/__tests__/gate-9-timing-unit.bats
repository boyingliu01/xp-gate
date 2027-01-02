#!/usr/bin/env bats

# ============================================================================
# Issue #462: G-BUILD (Build Integrity) reports absurd NEGATIVE durations
#
# Root cause: unit mismatch inside githooks/pre-commit.
#   GATE_9_START=$(gate_start_ms)   -> MILLISECONDS
#   GATE_9_END=$(date +%s)          -> SECONDS
#   GATE_9_DURATION=$((END - START)) -> seconds - milliseconds = huge negative
#
# Observed on Windows Git Bash: "G-BUILD completed in -1789216363599s"
#
# Every other gate in the file pairs gate_start_ms with the matching ms helper;
# G-BUILD was the ONLY gate that mixed the two units.
#
# Fix: derive the end timestamp from the same ms helper and convert to seconds
# for display. This test asserts the units are paired so the regression cannot
# silently return.
# ============================================================================

# #798 moved every gate BODY out of pre-commit into gate-entries/. The timing
# assertions below are about G-BUILD's own code, so they must read where that
# code now lives; searching pre-commit found nothing and every `grep` returned
# 1, which read as "the units are unpaired" on all 7 cases.
#
# GATE_SOURCES lists the files that may hold the body, so a future move only has
# to update this list; GATE_BODY is resolved by searching them. If NONE of them
# defines the timing variables the suite FAILS LOUDLY rather than grepping a
# file that no longer contains the code (the vacuous-grep failure mode).
GATE_ENTRY="$BATS_TEST_DIRNAME/../gate-entries/gate-9-entry.sh"
GATE_11_ENTRY="$BATS_TEST_DIRNAME/../gate-entries/gate-11-entry.sh"

resolve_gate_body() {
  local f
  for f in "$GATE_ENTRY" "$BATS_TEST_DIRNAME/../pre-commit"; do
    if [ -f "$f" ] && grep -q 'GATE_9_START=' "$f"; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

GATE_BODY="$(resolve_gate_body)" || GATE_BODY=""

# G-SPRINT is the sibling whose pairing #462 used as the model. Its timing
# moved with every other gate body in #798.
GATE_11_BODY=""
for _f in "$GATE_11_ENTRY" "$BATS_TEST_DIRNAME/../pre-commit"; do
  if [ -f "$_f" ] && grep -q 'GATE_11_START=' "$_f"; then GATE_11_BODY="$_f"; break; fi
done
unset _f

@test "Issue #462: the G-BUILD body that defines its timing is findable (anti-vacuity)" {
  # Without this, a moved body turns all 7 assertions below into greps against a
  # file with none of the code -- which is how this suite went red with a
  # message about unit pairing that had nothing to do with units.
  [ -n "$GATE_BODY" ] || {
    echo "no file defines GATE_9_START= (looked in $GATE_ENTRY and pre-commit)"
    return 1
  }
  [ -f "$GATE_BODY" ]
  grep -q 'GATE_9_END=' "$GATE_BODY"
}

@test "Issue #462: G-BUILD END uses the millisecond helper, not 'date +%s'" {
  # Extract the G-BUILD timing block and assert the units match GATE_9_START.
  run grep -n 'GATE_9_END=' "$GATE_BODY"
  [ "$status" -eq 0 ]

  # The end timestamp must be sourced from the same ms helper as the start.
  [[ "$output" == *'gate_start_ms'* ]]
  # It must NOT be a raw seconds timestamp.
  [[ "$output" != *'date +%s'* ]]
}

@test "Issue #462: G-BUILD START is still milliseconds (guard against the reverse fix)" {
  run grep -n 'GATE_9_START=' "$GATE_BODY"
  [ "$status" -eq 0 ]
  [[ "$output" == *'gate_start_ms'* ]]
}

@test "Issue #462: G-BUILD duration is converted from ms to seconds for display" {
  run grep -n 'GATE_9_DURATION=' "$GATE_BODY"
  [ "$status" -eq 0 ]

  # Display value must be the ms delta divided by 1000.
  [[ "$output" == *'/ 1000'* ]]
}

@test "Issue #462: ms delta minus a later ms timestamp is non-negative" {
  # Executable proof that the fixed arithmetic yields a sane duration.
  local start_ms end_ms delta_ms delta_s
  start_ms=1753001234000
  end_ms=1753001235500

  delta_ms=$((end_ms - start_ms))
  delta_s=$((delta_ms / 1000))

  [ "$delta_ms" -ge 0 ]
  [ "$delta_s" -ge 0 ]
  # 1500ms must display as 1s, never as a 56-year-negative anomaly.
  [ "$delta_s" -eq 1 ]
}

@test "Issue #462: the old mixed-unit formula is provably negative (documents the bug)" {
  # This is the regression's signature: ms-start subtracted from a seconds-end.
  local start_ms end_s delta
  start_ms=1753001234000   # milliseconds
  end_s=1753001236         # seconds (same instant, different unit)

  delta=$((end_s - start_ms))

  # Documents WHY the bug produced a huge negative number.
  [ "$delta" -lt 0 ]
}

@test "Issue #462: no gate mixes a millisecond START with a seconds END" {
  # Guard against the same class of bug appearing in a sibling gate.
  # The invariant is *pairing*, not "never use date +%s": G-SPRINT legitimately
  # uses `date +%s` for BOTH ends, which is internally consistent.
  local start_unit end_unit
  start_unit=$(grep -o 'GATE_9_START=.*' "$GATE_BODY" | grep -o 'gate_start_ms' | head -n1)
  end_unit=$(grep -o 'GATE_9_END=.*' "$GATE_BODY" | grep -o 'gate_start_ms' | head -n1)

  echo "start_unit=$start_unit end_unit=$end_unit"

  # Both must resolve through the same (millisecond) clock helper.
  [ "$start_unit" = "gate_start_ms" ]
  [ "$end_unit" = "gate_start_ms" ]
}

@test "Issue #462: G-SPRINT's two ends use the same clock unit" {
  # #595: this case used to hard-require `date +%s` on both ends:
  #     [[ "$start_line" == *'date +%s'* ]]
  #     [[ "$end_line"   == *'date +%s'* ]]
  # G-SPRINT has since moved to the millisecond helpers (gate_start_ms / now_ms),
  # so the assertion failed on the CURRENT correct implementation — CI case 246.
  #
  # The #462 invariant was never "use date +%s". The sibling case above says so
  # explicitly: "The invariant is *pairing*, not 'never use date +%s'". The test
  # that pinned the old spelling contradicted the comment right above it.
  #
  # So assert the invariant: both ends resolve through the SAME clock.
  local start_line end_line start_unit end_unit
  start_line=$(grep -n 'GATE_11_START=' "$GATE_11_BODY" | head -n1)
  end_line=$(grep -n 'GATE_11_END=' "$GATE_11_BODY" | head -n1)

  # Both ends must exist — a missing pair is the bug class, not a pass.
  [ -n "$start_line" ]
  [ -n "$end_line" ]

  start_unit=$(printf '%s\n' "$start_line" | grep -oE 'gate_start_ms|now_ms|date \+%s' | head -n1)
  end_unit=$(printf '%s\n' "$end_line" | grep -oE 'gate_start_ms|now_ms|date \+%s' | head -n1)

  echo "start_unit=$start_unit end_unit=$end_unit"

  # Neither may be seconds: a seconds end subtracted from a ms start is exactly
  # the negative-delta bug #462 fixed.
  [ "$start_unit" != "date +%s" ]
  [ "$end_unit" != "date +%s" ]

  # And both must come from the millisecond clock — pairing in the SAME unit.
  case "$start_unit" in
    gate_start_ms|now_ms) : ;;
    *) echo "unexpected GATE_11 start clock: $start_unit"; return 1 ;;
  esac
  case "$end_unit" in
    gate_start_ms|now_ms) : ;;
    *) echo "unexpected GATE_11 end clock: $end_unit"; return 1 ;;
  esac
}
