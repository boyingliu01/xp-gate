#!/usr/bin/env bash
# ============================================================================
# gate-13 entry — extracted from pre-commit by scripts/extract-gates.cjs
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
# Gate body. `return` is used instead of `exit` so the driver decides to
# stop: see scripts/wrap-gate-entries.cjs for why the two are equivalent
# here, and why sub-shell exits are deliberately left as `exit`.

gate_13_run() {
# Design rationale. This block used to sit at the bottom of gate-12c-entry.sh,
# where it documented a different gate: the reasoning was invisible to whoever
# edits this file, and gate 12c carried 20 lines of prose about a gate it does
# not run. Moved here unchanged.
#
# The compiler is the first and cheapest static analyser for a compiled language
# and XP-Gate never used it as one: cpp.sh only runs clang-tidy/cppcheck over the
# first 20 files, and G-BUILD's build-integrity half is TypeScript-and-Maven only.
# A measured `g++ -Wall -Wextra` pass reports -Wnon-virtual-dtor, -Wreorder,
# -Wparentheses and -Wclass-memaccess on an innocuous-looking file; bare `javac`
# reports NOTHING for a raw type where `-Xlint:all` reports [rawtypes].
#
# Verdicts: 0 PASS, 1 FAIL (new findings -> blocked), 2 BLOCK (ran but output
# untrustworthy), 3 WARN (tool absent / cross-compiling / timeout / warn-only).
# A missing compiler is a SKIP-class WARN per the project convention, NOT a block.
#
# Escape hatches: XP_GATE_DISABLE_13=1 (kill switch),
# XP_GATE_COMPILER_STRICTNESS=strict|balanced|warn-only,
# XP_GATE_COMPILER_ANALYZER=1 (gcc -fanalyzer, C only, opt-in).
# Design: docs/plans/2026-10-26-gate-13-compiler-strictness-design.md
# This gate has THREE skip paths and all three were silent: deselect, kill switch
# and missing-script. Only the analysis path recorded. Recorded: "a gate that
# cannot run must set the status AND write an audit line" -- otherwise a skip is
# indistinguishable from a gate the chain does not contain.
if ! gate_enabled 13; then
  echo "⏭️  SKIPPED - G-COMPILER: Compiler strictness (not selected by XP_GATE_ONLY_GATE)"
  GATE_13_STATUS="SKIP"
  GATE_13_DETAIL="not_selected"
  record_gate_audit "gate-13" "compiler-strictness" "$GATE_13_STATUS" "0" "$(gate_start_ms)" "${GATE_13_DETAIL:-}"
  return 0
fi

GATE_13_STATUS="SKIP"
# Cleared here, not only set on the arms that need it: the audit call below passes
# this as the detail, and an inherited value from a previous gate would attribute
# one gate's reason to another.
GATE_13_DETAIL=""

if [ "${XP_GATE_DISABLE_13:-}" = "1" ]; then
  echo "⏭️  SKIPPED - G-COMPILER: Compiler Strictness (XP_GATE_DISABLE_13=1)"
  GATE_13_STATUS="SKIP"
  GATE_13_DETAIL="kill_switch"
  record_gate_audit "gate-13" "compiler-strictness" "$GATE_13_STATUS" "0" "$(gate_start_ms)" "${GATE_13_DETAIL:-}"
elif [ -f "$GATE_DIR/gate-13-compiler-strictness.sh" ] || [ -f "$(git rev-parse --show-toplevel 2>/dev/null)/githooks/gate-13-compiler-strictness.sh" ]; then
  echo "⚙️  G-COMPILER: Compiler Strictness Check..."
  GATE13_START=$(gate_start_ms)
  (
    # Each stage runs inside the subshell so its shell state cannot leak back
    # into pre-commit. Verdicts are reduced to the WORST code seen:
    # FAIL/BLOCK (1/2) always win; WARN (3) only beats PASS (0).
    # adapters/ FIRST. The file exists in two places and they are NOT the same
    # program: githooks/adapters/gate-13-compiler-strictness.sh is the maintained
    # one (it carries the gate13_run_declared_checks arm), while the copy at
    # githooks/ root is an older snapshot that lacks it. $GATE_DIR resolves to the
    # directory holding adapter-common.sh -- githooks/ for a project install,
    # ~/.config/xp-gate/adapters for a global one -- so the root copy won for
    # project installs only.
    #
    # Measured 2026-11-20 on this repository, committing a Go fixture:
    #   gate-13-entry.sh: line 796: gate13_run_declared_checks: command not found
    #   G-COMPILER (PASS) completed in 0s
    # Every adapter-declared compile-time check (Go, Rust, Dart, Kotlin, ...) had
    # been silently absent while the gate reported PASS -- locally only, because CI
    # and global installs resolve the adapters/ copy. The local run was therefore
    # validating a different program from the one users get.
    #
    # After the fix the same commit prints:
    #   -> declared compile-time checker: go vet ./...
    #   OK Declared compile-time check passed (go vet ./...)
    _g13_script="$GATE_DIR/gate-13-compiler-strictness.sh"
    [ -f "$_g13_script" ] || _g13_script="$(git rev-parse --show-toplevel)/githooks/gate-13-compiler-strictness.sh"
    # shellcheck source=/dev/null
    . "$_g13_script"

    _g13_worst=0
    _g13_rc=0
    # True when at least one arm answered GATE13_SKIP (4). Kept separately from
    # _g13_worst because SKIP is not a severity -- it is "this arm had nothing to
    # evaluate", so it must not beat a WARN or a BLOCK, but it must survive an
    # arm that answered PASS.
    _g13_any_skip=0
    # True when at least one arm actually evaluated something and found nothing.
    # Kept because "SKIP" is contagious by design only when NOTHING evaluated: a
    # project whose Go adapter ran `go vet` and passed has been checked, even
    # though its C/C++ arm had no sources. Measured consequence of not tracking
    # this: a clean Go project reported G-COMPILER SKIP, which reads exactly like the
    # language being unsupported.
    _g13_any_pass=0
    _g13_note() {
      case "$1" in
        0) _g13_any_pass=1 ;;
        1|2) _g13_worst=$1 ;;
        3) [ "$_g13_worst" -eq 0 ] && _g13_worst=3 ;;
        4) _g13_any_skip=1 ;;
      esac
      return 0
    }

    gate13_run_cpp_analysis;   _g13_rc=$?; _g13_note "$_g13_rc"
    gate13_run_java_analysis;  _g13_rc=$?; _g13_note "$_g13_rc"
    # #717: C# joins the same reduce-the-worst loop. Without this call the
    # function would exist but never execute -- the "silently skipped" shape
    # #717 is about, one level up.
    gate13_run_csharp_analysis; _g13_rc=$?; _g13_note "$_g13_rc"
    gate13_run_analyzer;       _g13_rc=$?; _g13_note "$_g13_rc"
    # The adapter-declared compile-time check (Go, Rust, Dart, Kotlin, ...). Runs
    # for every language whose adapter defines compiler_check_command; returns
    # GATE13_SKIP for the rest, which _g13_note already understands.
    gate13_run_declared_checks; _g13_rc=$?; _g13_note "$_g13_rc"

    # A clean worst of PASS means no arm found a problem -- but that is only a real
    # PASS if every arm actually evaluated something. If any arm reported SKIP and
    # none reported a finding, the honest verdict is SKIP, not PASS: nothing was
    # compiled anywhere.
    #
    # Without this, the C/C++ arm's new GATE13_SKIP would be erased by the analyzer
    # arm answering 0 on the same empty change set -- which is exactly what the
    # _g13_any_pass is what makes SKIP conditional on NOTHING having been checked:
    # a Go project whose vet ran and passed HAS been checked, even though its
    # C/C++ arm had no sources. Without it, a clean Go project reported SKIP --
    # which reads exactly like "your language is not supported".
    # first end-to-end run showed: the reason line printed, and the verdict was
    # still PASS.
    if [ "$_g13_worst" -eq 0 ] && [ "$_g13_any_skip" -eq 1 ] && [ "$_g13_any_pass" -eq 0 ]; then
      exit 4
    fi
    exit "$_g13_worst"
  )
  GATE_13_RC=$?
  GATE13_END=$(now_ms)
  GATE_13_DURATION=$(( (GATE13_END - GATE13_START) / 1000 ))
  case "$GATE_13_RC" in
    0) GATE_13_STATUS="PASS" ;;
    1) GATE_13_STATUS="FAIL" ;;
    2) GATE_13_STATUS="BLOCK" ;;
    # GATE13_SKIP: at least one arm had nothing to evaluate, and no arm found a
    # problem. Before this case existed, 4 fell through to WARN -- which said "we
    # looked at your C/C++ and it is not clean" about a change set containing no
    # C/C++ at all.
    4) GATE_13_STATUS="SKIP"
       GATE_13_DETAIL="no_sources_for_any_arm" ;;
    *) GATE_13_STATUS="WARN" ;;
  esac
  echo "   G-COMPILER ($GATE_13_STATUS) completed in ${GATE_13_DURATION}s"
  record_gate_audit "gate-13" "compiler-strictness" "$GATE_13_STATUS" "0" "$GATE13_START" "${GATE_13_DETAIL:-}"
  # Every other gate blocks by exiting immediately (e.g. G-LINT's
  # "❌ BLOCKED ... exit 1"); there is no aggregate-then-exit shared with
  # gates 0-12, so G-COMPILER must do the same or its FAIL would only be cosmetic
  # in the report while the commit sails through.
  if [ "$GATE_13_STATUS" = "FAIL" ] || [ "$GATE_13_STATUS" = "BLOCK" ]; then
    echo ""
    echo "❌ BLOCKED - G-COMPILER: Compiler Strictness (${GATE_13_STATUS})"
    echo "   Fix the compiler findings above. To record pre-existing warnings:"
    echo "     xp-gate compiler-baseline create"
    echo "   To relax strictness: XP_GATE_COMPILER_STRICTNESS=warn-only"
    echo "   Emergency only:      XP_GATE_DISABLE_13=1"
    return 1
  fi
else
  echo "⏭️  SKIPPED - G-COMPILER: Compiler Strictness (gate-13-compiler-strictness.sh not found)"
  GATE_13_STATUS="SKIP"
  GATE_13_DETAIL="script_missing"
  record_gate_audit "gate-13" "compiler-strictness" "$GATE_13_STATUS" "0" "$(gate_start_ms)" "${GATE_13_DETAIL:-}"
fi
echo ""
# ============================================================================

  return 0
}


# Called by pre-commit's ordered driver.
