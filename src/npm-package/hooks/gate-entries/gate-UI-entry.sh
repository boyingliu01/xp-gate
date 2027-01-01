#!/usr/bin/env bash
# ============================================================================
# GATE UI: UI SPRINT DETECTION & RESULT VALIDATION (pre-push gate body)
#
# gate-UI entry — the pre-push UI sprint detection & result validation gate.
#
# Extracted from githooks/pre-push (the inline block "if _pp_gate_selected UI").
# The scenario runner calls it through gate-entry-runner.sh with the push change
# set in CHANGED_FILES (the hook used PUSHED_FILES).
# ============================================================================
gate_UI_run() {
_PRE_PUSH_GATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"
CURRENT_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --abbrev-ref HEAD 2>/dev/null) || CURRENT_BRANCH=""
CURRENT_BRANCH=$(printf '%s' "$CURRENT_BRANCH" | tr -d '\r\n'); [ -n "$CURRENT_BRANCH" ] || CURRENT_BRANCH="HEAD"
if ! gate_enabled UI; then
  # shellcheck disable=SC2034
  GATE_UI_STATUS="SKIP"
  # shellcheck disable=SC2034
  GATE_UI_SKIP_REASON="not_selected"
  return 0
fi
if [[ "$XP_GATE_SKIP_UI_GATES" == "1" ]]; then
  # #578: this guard used `${#XP_GATE_BYPASS_REASON// /}`, which stacks "length"
  # and "substitution" — bash rejects it with `bad substitution` for the whole
  # condition line, so NEITHER branch ran. The bypass therefore skipped Gate UI
  # with an empty or one-character reason, and the audit entry below was lost
  # too. Strip the whitespace into a variable first, then take its length: two
  # ordinary expansions, each of them valid on its own.
  XP_GATE_BYPASS_REASON_COMPACT="${XP_GATE_BYPASS_REASON//[[:space:]]/}"
  if [[ -z "$XP_GATE_BYPASS_REASON" || ${#XP_GATE_BYPASS_REASON_COMPACT} -lt 10 ]]; then
    echo "❌ XP_GATE_BYPASS_REASON required (min 10 non-whitespace chars)"
    echo "   got: ${#XP_GATE_BYPASS_REASON_COMPACT} non-whitespace character(s)"
    return 1
  fi
  echo "⚠️  UI Gate BYPASSED — reason: $XP_GATE_BYPASS_REASON"
  # #710: build the whole record in node rather than interpolating shell
  # variables into a JSON string. Values come from the environment so no shell
  # quoting layer can mangle them (an earlier sed-based escaper silently
  # dropped the reason entirely when its backslash expression broke).
  #
  # The reason is free-form USER INPUT: one double quote in it used to end the
  # JSON string early and turn the audit line into garbage. An audit trail that
  # can be corrupted by the thing it is auditing is not an audit trail.
  AUDIT_ENTRY=$(
    _AJ_TS=$(date -u +"%Y-%m-%dT%H:%M:%SZ") \
    _AJ_BRANCH="$CURRENT_BRANCH" \
    _AJ_COMMIT="$(git rev-parse HEAD 2>/dev/null)" \
    _AJ_USER="$(git config user.name 2>/dev/null)" \
    _AJ_REASON="$XP_GATE_BYPASS_REASON" \
    node -e '
      const env = process.env;
      const clean = (v, fallback) => {
        const s = String(v === undefined ? "" : v).replace(/[\r\n]+/g, " ").trim();
        return s === "" ? fallback : s;
      };
      process.stdout.write(JSON.stringify({
        timestamp: env._AJ_TS,
        branch: clean(env._AJ_BRANCH, "unknown"),
        commit: clean(env._AJ_COMMIT, "unknown"),
        user: clean(env._AJ_USER, "unknown"),
        reason: clean(env._AJ_REASON, ""),
        bypass_type: "ui-gates",
      }));
    ' 2>/dev/null
  )
  echo "$AUDIT_ENTRY" >> .audit-log.jsonl
else
    # Detect UI changes in pushed files.
    #
    # stderr is kept out of the captured value but its ABSENCE is no longer
    # treated as a clean "no UI here" answer (#553). jq -r prints the empty
    # string and exits 0 on empty input, so the old `|| echo "false"` fallback
    # was unreachable; an empty verdict became "", which is not "true", which
    # silently took the "No UI changes detected — skipping" branch. A push whose
    # only change was src/ui/streamlit_app.py was therefore told there was
    # nothing to review — the failure Gate UI exists to prevent, inverted.
    # #947: the detector path used to be PROJECT-relative
    # (`src/npm-package/lib/ui-detector.ts`). That resolves inside xp-gate's own
    # checkout and nowhere else, so the detector could not be found in any consumer
    # project -- Gate UI then fell back to the path heuristic for everyone, which is
    # the conservative substitute meant for a detector that cannot run at all.
    #
    # Resolved beside the hook first (which is how every other gate finds its own
    # modules), then in the project, so this repository still runs its working copy
    # rather than a stale installed one. XP_GATE_UI_DETECTOR overrides both.
    _ui_detector=""
    # #1209: installed hooks live in ~/.config/xp-gate/hooks and do not carry
    # lib/ui-detector.ts; the npm package that owns the xp-gate CLI does. Resolve
    # the CLI's real path and look beside its lib/ before falling back to the
    # project path. Without this, every clean install reports "detector not found".
    _xp_ui_detector_from_cli=""
    _xp_ui_cli=$(command -v xp-gate 2>/dev/null || true)
    if [ -n "$_xp_ui_cli" ]; then
      _xp_ui_detector_from_cli=$(node -e '
        const fs = require("fs");
        const path = require("path");
        let p = process.argv[1];
        try { p = fs.realpathSync(p); } catch { /* keep the symlink path */ }
        process.stdout.write(path.resolve(path.dirname(p), "..", "lib", "ui-detector.ts"));
      ' "$_xp_ui_cli" 2>/dev/null || true)
    fi
    for _cand in \
      "${XP_GATE_UI_DETECTOR:-}" \
      "${_xp_ui_detector_from_cli:-}" \
      "$_PRE_PUSH_GATE_DIR/lib/ui-detector.ts" \
      "$_PRE_PUSH_GATE_DIR/hooks/lib/ui-detector.ts" \
      "src/npm-package/lib/ui-detector.ts"; do
      [ -n "$_cand" ] || continue
      if [ -f "$_cand" ]; then _ui_detector="$_cand"; break; fi
    done
    if [ -z "$_ui_detector" ]; then
      echo "⚠️  Gate UI: detector not found (looked beside the hook and in the project) — path heuristic only."
    fi
    UI_DETECTION=$(echo "$CHANGED_FILES" | npx -y tsx "${_ui_detector:-/nonexistent/ui-detector.ts}" --push-mode --from-stdin 2>/dev/null)
    UI_DETECT_EXIT=$?

    # #893: the detector signals its VERDICT through the exit code --
    # `process.exit(result.isUiSprint ? 0 : 1)` -- so return 1 means "I looked, and
    # this is not a UI sprint". It is an ANSWER. Reading it as "no answer" sent
    # every non-UI push into the path-based fallback, which is a conservative
    # substitute meant for a detector that could not run at all.
    #
    # The distinction that matters is whether it PRINTED a verdict, not whether it
    # exited 0. Exit 0 or 1 with a JSON object on stdout is an answer; anything
    # else (no output, unparseable output, a loader crash) is not.
    if [ -n "$UI_DETECTION" ]; then
      IS_UI_SPRINT=$(echo "$UI_DETECTION" | jq -r 'if type == "object" then (.isUiSprint | tostring) else "unknown" end' 2>/dev/null)
    else
      IS_UI_SPRINT=""
    fi
    # Three answers, not two. "" (detector missing, crashed, or emitted nothing)
    # is "unknown", and unknown must never read as "no UI".
    if [ -z "$IS_UI_SPRINT" ] || [ "$IS_UI_SPRINT" = "null" ]; then
      IS_UI_SPRINT="unknown"
    fi

    if [ "$IS_UI_SPRINT" = "unknown" ]; then
      # A missing detector must not disable UI review. Fall back to a path
      # check over the same file list: a cheap, conservative substitute for a
      # verdict we do not have.
      UI_PATH_HITS=$(echo "$CHANGED_FILES" | grep -Ei '(^|/)(src/ui|ui|components|pages|views|screens)/|[.](tsx|jsx|vue|svelte|css|scss|sass|less)$' || true)
      if [ -n "$UI_PATH_HITS" ]; then
        echo ""
        echo "❌ Gate UI: could not evaluate the UI verdict (detector unavailable or produced no verdict, exit ${UI_DETECT_EXIT})."
        echo "   This push touches UI-looking paths:"
        # shellcheck disable=SC2001  # a multi-line block needs per-line prefixing
        echo "$UI_PATH_HITS" | sed 's/^/     /'
        echo ""
        echo "   The gate cannot claim there is nothing to review when it never got an answer."
        echo "   Fix: install the detector (npx -y tsx must be able to load lib/ui-detector.ts beside the hook),"
        echo "   or run the review explicitly: xp-gate ui-review"
        echo "   To accept the risk for this push: XP_GATE_SKIP_UI_GATES=1 XP_GATE_BYPASS_REASON=\"<why>\""
        echo ""
        return 1
      fi
      echo "ℹ️  Gate UI: detector unavailable (exit ${UI_DETECT_EXIT}) and no UI-looking paths in this push — nothing to review."
      IS_UI_SPRINT="false"
    fi

    if [[ "$IS_UI_SPRINT" == "true" ]]; then
      UI_RESULT_FILE=".ui-gate-result.json"
      MISSING_RESULTS=()

      if [[ ! -f "$UI_RESULT_FILE" ]]; then
        MISSING_RESULTS+=("$UI_RESULT_FILE")
      fi

      if [[ ${#MISSING_RESULTS[@]} -gt 0 ]]; then
        echo ""
        echo "❌ UI sprint detected — missing result file(s):"
        for f in "${MISSING_RESULTS[@]}"; do echo "  - $f"; done
        echo ""
        echo "Before pushing, run: /design-review + /qa-only in your Agent session"
        echo "Or for non-sprint flows: xp-gate ui-review"
        echo ""
        echo "Sprint Flow: Phase 3 automatically triggers these when UI changes detected."
        return 1
      fi

      # Validate result file
      RESULT_COMMIT=$(jq -r '.commit' "$UI_RESULT_FILE" 2>/dev/null)
      RESULT_VERDICT=$(jq -r '.verdict' "$UI_RESULT_FILE" 2>/dev/null)
      RESULT_DESIGN=$(jq -r '.design_review // ""' "$UI_RESULT_FILE" 2>/dev/null)
      RESULT_BROWSER=$(jq -r '.browser_qa // ""' "$UI_RESULT_FILE" 2>/dev/null)
      RESULT_EXPIRES=$(jq -r '.expires' "$UI_RESULT_FILE" 2>/dev/null)

      if [[ "$RESULT_COMMIT" != "$(git rev-parse HEAD)" ]]; then
        echo "❌ .ui-gate-result.json outdated — expected commit $(git rev-parse HEAD), got $RESULT_COMMIT"
        return 1
      fi

      if [[ "$RESULT_VERDICT" != "APPROVED" ]]; then
        echo "❌ .ui-gate-result.json verdict: $RESULT_VERDICT (must be APPROVED)"
        return 1
      fi

      if [[ "$RESULT_DESIGN" != "APPROVED" ]]; then
        echo "❌ .ui-gate-result.json design_review: $RESULT_DESIGN (must be APPROVED)"
        return 1
      fi

      if [[ "$RESULT_BROWSER" != "APPROVED" ]]; then
        echo "❌ .ui-gate-result.json browser_qa: $RESULT_BROWSER (must be APPROVED)"
        return 1
      fi

      CURRENT_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      if [[ "$CURRENT_TIME" > "$RESULT_EXPIRES" ]]; then
        echo "❌ .ui-gate-result.json expired ($RESULT_EXPIRES)"
        return 1
      fi

      echo "✅ Gate UI: PASS — UI changes reviewed and approved"
    else
      echo "ℹ️  No UI changes detected — skipping UI Gate"
      # shellcheck disable=SC2034
      GATE_UI_STATUS="SKIP"
      # shellcheck disable=SC2034
      GATE_UI_SKIP_REASON="no_ui_changes"
      # shellcheck disable=SC2034
      GATE_UI_DETAIL="no_ui_changes"
    fi
  fi
}
