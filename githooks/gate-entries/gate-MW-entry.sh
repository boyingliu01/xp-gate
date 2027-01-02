#!/usr/bin/env bash
# ============================================================================
# gate-MW entry — the pre-push code-walkthrough evidence validation gate.
#
# Extracted from githooks/pre-push (the inline block "if _pp_gate_selected MW").
# The scenario runner calls it through gate-entry-runner.sh; GATE_DELPHI_STATUS
# / GATE_DELPHI_SKIP_REASON are the verdict the pre-push report used.
# ============================================================================
gate_MW_run() {
RESULT_FILE=".code-walkthrough-result.json"
GATE_DELPHI_STATUS="SKIP"
GATE_DELPHI_SKIP_REASON="not_run"
CURRENT_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --abbrev-ref HEAD 2>/dev/null) || CURRENT_BRANCH=""
CURRENT_BRANCH=$(printf '%s' "$CURRENT_BRANCH" | tr -d '\r\n'); [ -n "$CURRENT_BRANCH" ] || CURRENT_BRANCH="HEAD"
if ! gate_enabled MW; then
  return 0
fi
if [ "${DOCS_ONLY_COMMIT:-false}" = "true" ]; then
  echo "📚 Documentation-only push — skipping code walkthrough."
  GATE_DELPHI_STATUS="SKIP"
  GATE_DELPHI_SKIP_REASON="docs_only_change"
  # shellcheck disable=SC2034  # read by gate-entry-runner via indirect expansion
  GATE_MW_STATUS="SKIP"
  # shellcheck disable=SC2034  # read by gate-entry-runner via indirect expansion
  GATE_MW_DETAIL="docs_only_change"
  return 0
fi
if [ ! -f "$RESULT_FILE" ]; then
  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "   ❌ GATE MW: CODE WALKTHROUGH REQUIRED - PUSH BLOCKED"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "No code walkthrough result found."
  echo ""
  echo "Before pushing, run code walkthrough in your Agent session:"
  echo ""
  echo "  /delphi-review --mode code-walkthrough"
  echo ""
  echo "After APPROVED verdict, retry this push."
  echo ""
  return 1
fi

# Check Node.js availability (MANDATORY - zero degradation)
if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "   ❌ ENVIRONMENT ERROR - PUSH BLOCKED"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "Node.js is NOT installed. Required for JSON validation."
  echo ""
  echo "Install Node.js 18 or newer, then retry the push."
  echo ""
  return 1
fi

# Walkthrough evidence must bind to the exact feature-branch HEAD being pushed.
EXPECTED_COMMIT=$(git rev-parse HEAD)

# Validate the complete evidence contract without interpolating JSON into shell.
  # shellcheck disable=SC1007  # "CDPATH= cd" is the idiom that suppresses cd's output;
HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# #739: under Git Bash $HOOK_DIR is a POSIX path (/d/projects/...). `test -f`
# accepts it because MSYS resolves that form itself, but node.exe does not: it
# reads a leading "/d" as drive-relative and reports
# "Cannot find module 'D:\d\projects\...'". So the guard below PASSED and the
# consumer crashed, which is why this surfaced as a Node stack trace instead of
# the intended "G-WALKTHROUGH validator is missing" message. cygpath is the documented
# conversion; where it is absent (plain POSIX, no MSYS) the path is already
# native and is left untouched.
if command -v cygpath >/dev/null 2>&1; then
  HOOK_DIR_FOR_NODE=$(cygpath -w "$HOOK_DIR")
else
  HOOK_DIR_FOR_NODE="$HOOK_DIR"
fi
MW_VALIDATOR="$HOOK_DIR_FOR_NODE/lib/validate-code-walkthrough.cjs"
if [ ! -f "$MW_VALIDATOR" ]; then
  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "   ❌ RESULT FILE INVALID - PUSH BLOCKED"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "G-WALKTHROUGH validator is missing: $MW_VALIDATOR"
  echo ""
  echo "Re-run: /delphi-review --mode code-walkthrough"
  echo ""
  return 1
fi

CURRENT_TIME=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
# The 5th argument names the repository whose `.delphi-config.json` BINDS the
# evidence (#574). It is passed explicitly instead of letting the validator
# infer it from cwd: the gate's subject is the repo being pushed, and a cwd-
# derived lookup would bind xp-gate's own config whenever the suite runs here.
MW_PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || MW_PROJECT_ROOT=""
MW_PROJECT_ROOT=$(printf '%s' "$MW_PROJECT_ROOT" | tr -d '
')
if ! VALIDATION_ERROR=$(node "$MW_VALIDATOR" "$RESULT_FILE" "$EXPECTED_COMMIT" "$CURRENT_BRANCH" "$CURRENT_TIME" "$MW_PROJECT_ROOT" 2>&1); then
  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "   ❌ RESULT FILE OUTDATED - PUSH BLOCKED"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "$VALIDATION_ERROR"
  echo ""
  echo "Re-run: /delphi-review --mode code-walkthrough"
  echo ""
  return 1
fi

# The validator passed: record that the walkthrough was actually verified.
# Consumed by the journal heredoc (sourced/inherited boundary).
# shellcheck disable=SC2034
GATE_DELPHI_STATUS="PASS"
# shellcheck disable=SC2034
GATE_DELPHI_SKIP_REASON=""
}
