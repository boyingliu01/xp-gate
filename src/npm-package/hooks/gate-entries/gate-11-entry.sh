#!/usr/bin/env bash
# ============================================================================
# gate-11 entry — extracted from pre-commit by scripts/extract-gates.cjs
#
# WHY THIS FILE EXISTS (#798)
#   The gate order used to BE the physical order of blocks in a 6341-line
#   hook, so changing the order meant moving thousands of lines. An attempt at
#   that also moved the hook epilogue, after which every gate past G-COMPILER
#   silently stopped running while `bash -n`, a line count and five ordering
#   tests all passed. G-TEST pairing stopped blocking and only a behavioural test
#   noticed. With one file per gate, order is a list of names in
#   pre-commit's GATE_ORDER and cannot detach a body from its position.
#
# THE BODY BELOW IS A BYTE-EXACT SLICE of the original block. It is wrapped
# in a function so the gate keeps its own variable scope, and is called from
# pre-commit at the point the driver reaches it. Edit the gate here from now
# on - there is no copy left in the hook.
# ============================================================================

# ============================================================================
# GATE 11: Sprint Flow Enforcement
# Validates sprint state consistency (delphi-review APPROVED before BUILD)
# Uses sprint-gate.sh for standalone validation logic
# ============================================================================
# Gate body. `return` is used instead of `exit` so the driver decides to
# stop: see scripts/wrap-gate-entries.cjs for why the two are equivalent
# here, and why sub-shell exits are deliberately left as `exit`.
gate_11_run() {
if ! gate_enabled 11; then
  # Recorded, not merely printed: this arm set the status and returned with no
  # journal line, so wherever XP_GATE_ONLY_GATE selects a subset, "deselected on
  # purpose" and "not part of this chain" were identical to every audit consumer.
  echo "⏭️  SKIPPED - G-SPRINT: Sprint flow (not selected by XP_GATE_ONLY_GATE)"
  GATE_11_STATUS="SKIP"
  GATE_11_DETAIL="not_selected"
  record_gate_audit "gate-11" "sprint-flow" "$GATE_11_STATUS" "0" "$(gate_start_ms)" "${GATE_11_DETAIL:-}"
  return 0
fi

GATE_11_START=$(gate_start_ms)
GATE_11_STATUS="PASS"

# BEGIN SPRINT_GATE_SCRIPT RESOLUTION
# Every tier is a *directory*; the resolver returns the first one that actually holds
# sprint-gate.sh. The chain used to stop at the gate-script directories, but the flat
# global layout ($GATE_DIR -> ~/.config/xp-gate/adapters) carries gate-3/4/7/8/9/10.sh
# and never this script: update-hooks installs sprint-gate.sh under
# ~/.config/xp-gate/hooks, which nothing probed, so a correctly installed machine was
# told the file was missing (#476).
SPRINT_GATE_CANDIDATES=(
  "$GATE_DIR"
  "$(git rev-parse --show-toplevel 2>/dev/null)/githooks"
  "$SCRIPT_DIR"
  "$HOME/.config/xp-gate/hooks"
)
SPRINT_GATE_SCRIPT=$(resolve_sprint_gate_script ${SPRINT_GATE_CANDIDATES[@]+"${SPRINT_GATE_CANDIDATES[@]}"})
# END SPRINT_GATE_SCRIPT RESOLUTION

echo "→ G-SPRINT: Sprint Flow Enforcement..."

if [ -n "$SPRINT_GATE_SCRIPT" ]; then
  # The decision JSON was piped straight to the terminal with no heading, so it landed
  # under G-SAST's banner and a legitimate "skip: not a sprint project" looked like a
  # bare machine object. The exit status stays the authority for blocking; the JSON only
  # decides which words the user reads.
  SPRINT_GATE_EXIT=0
  SPRINT_GATE_OUTPUT=$(bash "$SPRINT_GATE_SCRIPT" --pre-commit 2>&1) || SPRINT_GATE_EXIT=$?
  SPRINT_GATE_DECISION=$(sprint_gate_decision "$SPRINT_GATE_OUTPUT")
  SPRINT_GATE_DETAIL=$(sprint_gate_detail "$SPRINT_GATE_OUTPUT")

  if [ "$SPRINT_GATE_EXIT" -ne 0 ]; then
    GATE_11_STATUS="BLOCK"
    # #806: a sprint gate that does not implement --pre-commit cannot ANSWER the question;
    # it has not judged the commit. Reporting both cases as "sprint gate denied" told a
    # consumer whose vendored copy only implements --pre-push that every commit violated
    # sprint flow, and the echoed usage listing just `--pre-push` made the reader think
    # they had mistyped the flag.
    #
    # It still BLOCKS. Refusing to block would let a stale copy silently switch the gate
    # off -- the opposite failure, and the one this repository keeps fixing.
    if printf '%s' "$SPRINT_GATE_OUTPUT" | grep -qiE 'usage:|unrecognized|unknown option|invalid option'; then
      GATE_11_DETAIL="sprint-gate.sh does not support --pre-commit"
      echo "❌ BLOCKED - G-SPRINT: Sprint Flow (${GATE_11_DETAIL})"
      echo "     resolved: $SPRINT_GATE_SCRIPT"
      echo "     That copy does not implement the mode G-SPRINT calls, so it cannot answer a"
      echo "     pre-commit question. This is NOT a sprint-state violation."
      echo "     Project-first resolution prefers a repo-vendored githooks/sprint-gate.sh, so a"
      echo "     stale vendored copy wins over the global one — update it, or remove it and"
      echo "     run 'xp-gate doctor --sync-hooks'."
      printf '%s\n' "$SPRINT_GATE_OUTPUT" | sed 's/^/     /'
      record_gate_audit "gate-11" "sprint-flow" "$GATE_11_STATUS" "1" "$GATE_11_START" "$GATE_11_DETAIL"
      return 1
    fi
    echo "❌ BLOCKED - G-SPRINT: Sprint Flow (${SPRINT_GATE_DETAIL:-sprint gate denied})"
    printf '%s\n' "$SPRINT_GATE_OUTPUT" | sed 's/^/     /'
    record_gate_audit "gate-11" "sprint-flow" "$GATE_11_STATUS" "1" "$GATE_11_START" "${GATE_11_DETAIL:-}"
    # Sprint gate failure is a hard block — exit immediately
    return 1
  fi

  case "$SPRINT_GATE_DECISION" in
    skip)
      echo "⏭️  SKIPPED - G-SPRINT: Sprint Flow (${SPRINT_GATE_DETAIL:-no reason given})"
      GATE_11_STATUS="SKIP"
      # The reason was printed and then dropped: the single audit call at the end
      # of this body passed no detail argument, so every SKIP row landed in the
      # journal with an empty reason. "SKIP must be recorded, not merely printed"
      # is the most repeated rule in githooks/AGENTS.md, and it was violated here
      # for all three declining arms.
      GATE_11_DETAIL="${SPRINT_GATE_DETAIL:-sprint_gate_skipped}"
      ;;
    allow)
      # #584: `allow` covered three different outcomes and all of them became
      # PASS, so a sprint that was never examined raised PASSED_COUNT and the
      # score. Only a genuinely validated sprint certifies this gate; the rest
      # declined to evaluate and must read as SKIP with the real reason shown.
      SPRINT_GATE_ALLOW_REASON=$(sprint_gate_allow_reason "$SPRINT_GATE_OUTPUT")
      if [ "$SPRINT_GATE_ALLOW_REASON" = "checks-passed" ]; then
        echo "✅ PASSED - G-SPRINT: Sprint Flow (${SPRINT_GATE_DETAIL:-sprint state validated})"
        GATE_11_DETAIL="checks-passed: ${SPRINT_GATE_DETAIL:-sprint state validated}"
      else
        echo "⏭️  SKIPPED - G-SPRINT: Sprint Flow (${SPRINT_GATE_ALLOW_REASON}: ${SPRINT_GATE_DETAIL:-not evaluated})"
        GATE_11_STATUS="SKIP"
        # WHICH allow it was is the fact that matters: "phase-not-reached" and
        # "checks-passed" are opposite statements about the sprint.
        GATE_11_DETAIL="${SPRINT_GATE_ALLOW_REASON}: ${SPRINT_GATE_DETAIL:-not evaluated}"
      fi
      ;;
    deny)
      # #806 G11b: `deny` had no arm. A sprint-gate.sh that printed
      # {"decision":"deny",...} and exited 0 fell into the `*)` fallback below and
      # was journaled PASS -- a gate that said "deny" in plain text was recorded as
      # having passed. sprint-gate.sh's own contract (line 49) is
      # "EXIT: 0 = pass/skip, 1 = block", so deny+exit 0 is a protocol violation;
      # the safe reading of a violated contract is "not allowed". Measured:
      #   {"decision":"deny","reason":"delphi-review not APPROVED"} exit 0 -> PASS
      # Every deny in the shipped sprint-gate.sh pairs with exit 1, so this arm is
      # defensive -- it exists for a consumer's older/patching/failing copy, which
      # is exactly the copy a gate cannot inspect.
      GATE_11_STATUS="BLOCK"
      GATE_11_DETAIL="{SPRINT_GATE_DETAIL:-sprint gate denied}"
      echo "❌ BLOCKED - G-SPRINT: Sprint Flow (${SPRINT_GATE_DETAIL:-sprint gate denied})"
      echo "   sprint-gate.sh reported decision=deny but exited 0; blocking because a"
      echo "   deny that contradicts its exit status cannot be treated as consent."
      printf '%s\n' "$SPRINT_GATE_OUTPUT" | sed 's/^/     /'
      record_gate_audit "gate-11" "sprint-flow" "$GATE_11_STATUS" "1" "$GATE_11_START" "${GATE_11_DETAIL:-}"
      return 1
      ;;
    *)
      # #806 G11a: a run that succeeded but said nothing this gate understands.
      # This arm used to print "✅ PASSED - ... (no recognisable decision)" and
      # leave GATE_11_STATUS at PASS, which re-armed exactly the defect #584
      # removed from the `allow` arm one case above: "not evaluated" must never
      # raise PASSED_COUNT. sprint-gate-report.sh states the rule directly --
      # "Only checks-passed licenses a PASS ... Defaulting the other way would
      # reinstate the defect for every consumer who has not re-installed."
      #
      # A gate that produced no readable verdict examined nothing, so it SKIPs and
      # keeps the raw output visible rather than inventing a decision. Exit 1 was
      # already handled above and still BLOCKs, so this does not weaken it.
      GATE_11_STATUS="SKIP"
      GATE_11_DETAIL="no recognisable decision in the gate output"
      echo "⏭️  SKIPPED - G-SPRINT: Sprint Flow (no recognisable decision in the gate output — not evaluated)"
      printf '%s\n' "$SPRINT_GATE_OUTPUT" | sed 's/^/     /'
      ;;
  esac
else
  echo "⏭️  SKIPPED - G-SPRINT: Sprint Flow (sprint-gate.sh not found; searched: $(IFS=', '; printf '%s' "${SPRINT_GATE_CANDIDATES[*]}"))"
  GATE_11_STATUS="SKIP"
  GATE_11_DETAIL="sprint-gate.sh not found; searched: $(IFS=', '; printf '%s' "${SPRINT_GATE_CANDIDATES[*]}")"
fi

# Issue #524: pair the units. gate_start_ms is epoch MILLISECONDS (#370 helper);
# the old `date +%s` end was epoch SECONDS, so the subtraction printed about
# -1.79e12 s and poisoned .xp-gate/reports/pre-commit/*.json. now_ms is the same
# helper gate_start_ms delegates to; display divides by 1000.
GATE_11_END=$(now_ms)
GATE_11_DURATION_MS=$((GATE_11_END - GATE_11_START))
if [ "$GATE_11_DURATION_MS" -lt 0 ] 2>/dev/null; then
  # Clock skew or a poisoned timestamp must not print a negative runtime.
  GATE_11_DURATION_MS=0
fi
GATE_11_DURATION=$((GATE_11_DURATION_MS / 1000))
echo "   G-SPRINT ($GATE_11_STATUS) completed in ${GATE_11_DURATION}s"
record_gate_audit "gate-11" "sprint-flow" "$GATE_11_STATUS" "0" "$GATE_11_START" "${GATE_11_DETAIL:-}"
echo ""
# ============================================================================
  return 0
}



# Called by pre-commit's ordered driver.
