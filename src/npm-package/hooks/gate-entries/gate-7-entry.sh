#!/usr/bin/env bash
# ============================================================================
# gate-7 entry — extracted from pre-commit by scripts/extract-gates.cjs
#
# WHY THIS FILE EXISTS (#798)
#   The gate order used to BE the physical order of blocks in a 6341-line
#   hook, so changing the order meant moving thousands of lines. An attempt at
#   that also moved the hook epilogue, after which every gate past Gate 13
#   silently stopped running while `bash -n`, a line count and five ordering
#   tests all passed. Gate 5a stopped blocking and only a behavioural test
#   noticed. With one file per gate, order is a list of names in
#   pre-commit's GATE_ORDER and cannot detach a body from its position.
#
# THE BODY BELOW IS A BYTE-EXACT SLICE of the original block. It is wrapped
# in a function so the gate keeps its own variable scope, and is called from
# pre-commit at the point the driver reaches it. Edit the gate here from now
# on - there is no copy left in the hook.
# ============================================================================

# ============================================================================
# GATE 7: IaC Security Scanning (Terraform, Kubernetes, Docker)
# Extracted to gate-7.sh for maintainability
# v0.14.3+ (Issue #312): Skip if no IaC files changed
# ============================================================================
# Gate body. `return` is used instead of `exit` so the driver decides to
# stop: see scripts/wrap-gate-entries.cjs for why the two are equivalent
# here, and why sub-shell exits are deliberately left as `exit`.
gate_7_run() {
# #806 G7x: two defects in one small body.
#
# (a) Every path that did not reach $GATE_DIR/gate-7.sh -- deselect, and "no IaC
#     files changed" -- returned without a journal line, so `xp-gate audit`
#     could not distinguish "skipped" from "never ran".
# (b) The no-IaC arm printed "✅ PASSED". Nothing was scanned: there was nothing
#     to scan. This is the exact wording rule this project keeps re-learning --
#     "not checked" must never be printed as "passed". It is now SKIP with a
#     reason, matching Gate 10's #536 precedent for the same situation.
GATE_7_START=$(gate_start_ms)
if ! gate_enabled 7; then
  echo "⏭️  SKIPPED - Gate 7: IaC security (not selected by XP_GATE_ONLY_GATE)"
  GATE_7_STATUS="SKIP"
  GATE_7_DETAIL="not_selected"
  record_gate_audit "gate-7" "iac-security" "$GATE_7_STATUS" "0" "$GATE_7_START" "$GATE_7_DETAIL"
  return 0
fi

if any_changed_files_match "\.tf$" "\.tfvars$" "Dockerfile" "\.kube/" "\.ya?ml$"; then
# Propagate the sourced gate's return value: a blocked IaC scan returns 1, and
# `source` alone would let execution continue to the unconditional return 0.
source "$GATE_DIR/gate-7.sh"
_g7_rc=$?
[ "$_g7_rc" -eq 0 ] || return "$_g7_rc"
else
  echo "⏭️  SKIPPED - No IaC files changed, skipping Gate 7."
  GATE_7_STATUS="SKIP"
  GATE_7_REASON="no_iac_files_changed"
  record_gate_audit "gate-7" "iac-security" "$GATE_7_STATUS" "0" "$GATE_7_START" "$GATE_7_REASON"
fi
  return 0
}




# Called by pre-commit's ordered driver.

