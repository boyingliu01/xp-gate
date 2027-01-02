#!/usr/bin/env bash
# ============================================================================
# gate-M entry — the pre-push Mutation Testing gate (G-MUTATION: TS + Python + Go
# + Java + Kotlin sub-blocks, one gate-m.ts orchestrator per language).
#
# Extracted from githooks/pre-push (the five "if _pp_gate_selected M" blocks).
# The scenario runner calls it through gate-entry-runner.sh; the verdict vars
# (GATE_M_STATUS, GATE_M_*_STATUS/SKIP_REASON, ...) are unchanged.
# ============================================================================
gate_M_run() {
if ! gate_enabled M; then
  # shellcheck disable=SC2034
  GATE_M_STATUS="SKIP"
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="not_selected"
  # shellcheck disable=SC2034
  GATE_M_SKIP_KIND="not_selected"
  return 0
fi
# Any early exit below that is not a FAIL leaves the scenario status file
# without a value; default to SKIP so "printed SKIP" and "recorded SKIP" agree.
GATE_M_STATUS="SKIP"
if [ "${DOCS_ONLY_COMMIT:-false}" = "true" ]; then
  echo "📚 Documentation-only push — skipping mutation testing."
  GATE_M_SKIP_REASON="docs_only_change"
  GATE_M_SKIP_KIND="not_applicable"
  # shellcheck disable=SC2034  # read by gate-entry-runner via indirect expansion
  GATE_M_DETAIL="docs_only_change"
  return 0
fi
# The pre-push hook passed TS_FILES (the .ts files in the pushed change set);
# the scenario context provides CHANGED_FILES.
TS_FILES=$(printf '%s\n' "$CHANGED_FILES" | grep '\.ts$' || true)
if gate_enabled M; then
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE M: MUTATION TESTING"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Source adapter-common.sh through the GENERATED resolution table (REQ-RESOLVE-001).
#
# WHAT THIS REPLACED
# ------------------
# This block used to be hand-written:
#
#     if   [[ -f "$GLOBAL_ADAPTER_DIR/adapter-common.sh" ]]; then ...
#     elif [[ -f "$PROJECT_GITHOOKS/adapter-common.sh"    ]]; then ...
#     elif [[ -f "$(dirname "$0")/adapter-common.sh"      ]]; then ...
#
# Three lines that looked obviously correct and were inverted. The generated
# data (`ADAPTER_DIR_ORDER`, in hook-module-resolution.js) declares PROJECT
# first, on purpose: the global install is a machine-wide DEFAULT that a repo's
# own githooks/ must be able to override. The hand-written cascade tried GLOBAL
# first, so on any machine with a global install, every per-project githooks/
# was unreachable — including this repository's, whose own gate scripts
# therefore never ran while the log said they had (#495 AC-495-23).
#
# The order is not restated here. `_hook_tier_dir` comes from the generated file,
# so there is no second implementation left to drift. If somebody adds a fourth
# tier to ADAPTER_DIR_ORDER, this hook picks it up with no edit.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC2034  # same contract as pre-commit: the tier table reads this by name
PROJECT_GITHOOKS="$(git rev-parse --show-toplevel 2>/dev/null)/githooks"
# shellcheck disable=SC2034  # same contract as pre-commit: the tier table reads this by name
GLOBAL_ADAPTER_DIR="$HOME/.config/xp-gate/adapters"

ADAPTER_COMMON=""
GATE_M_SKIP_KIND=""

# Locate the generated table next to this hook. It ships in HOOK_FILES, so it is
# present wherever the hooks are installed; a missing copy is a real install
# defect and must be reported, never papered over by falling back to a private
# copy of the order.
HOOK_RESOLUTION_FILE="$SCRIPT_DIR/hook-module-resolution.sh"

# The `shellcheck source=` directive belongs in front of the whole `if`, not in
# front of one `elif` branch. ShellCheck can only attach a directive to a
# complete compound command; placed inside the branch it made the analyser
# abandon this `if` and every line after it -- 3 parse errors (SC1073/SC1123/
# SC1072) and ~990 lines of this hook that were never checked at all.
# shellcheck source=githooks/hook-module-resolution.sh
if [ ! -f "$HOOK_RESOLUTION_FILE" ]; then
  echo "⚠️  hook-module-resolution.sh not found at $HOOK_RESOLUTION_FILE"
  echo "    Run: xp-gate init   (or reinstall the hooks)"
  echo "⚠️ Could not resolve adapter-common.sh. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="hook-module-resolution.sh not found: $HOOK_RESOLUTION_FILE"
  GATE_M_SKIP_KIND="missing"
elif ! source "$HOOK_RESOLUTION_FILE" 2>/dev/null; then
  echo "⚠️  hook-module-resolution.sh is corrupt: $HOOK_RESOLUTION_FILE"
  echo "    Run: node scripts/generate-hook-resolution.cjs   (or reinstall)"
  echo "⚠️ Could not source hook-module-resolution.sh. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="hook-module-resolution.sh failed to source: $HOOK_RESOLUTION_FILE"
  GATE_M_SKIP_KIND="corrupt"
elif ! declare -F _hook_tier_dir >/dev/null 2>&1; then
  # Schema < 2: the file parses and sources cleanly but predates the resolver.
  # A file that installs without error and provides nothing is the worst case —
  # it looks like a successful install.
  echo "⚠️  hook-module-resolution.sh is STALE (schema ${HOOK_RESOLUTION_SCHEMA:-1}, need 2)."
  echo "    Run: xp-gate update-hooks   (regenerates the resolution table)"
  echo "⚠️ Could not resolve adapter-common.sh. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="hook-module-resolution.sh is stale: schema ${HOOK_RESOLUTION_SCHEMA:-1}, need 2"
  GATE_M_SKIP_KIND="stale"
elif [ -n "$_HOOK_RESOLVE_BROKEN" ]; then
  # case D: valid syntax, function present, contract wrong. Caught at load time
  # by the generated selfcheck instead of blowing up mid-push at a random call.
  echo "⚠️  hook-module-resolution.sh contract selfcheck failed: $_HOOK_RESOLVE_BROKEN"
  echo "    Run: xp-gate update-hooks"
  echo "⚠️ Could not resolve adapter-common.sh. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="hook-module-resolution.sh contract mismatch: $_HOOK_RESOLVE_BROKEN"
  GATE_M_SKIP_KIND="contract_mismatch"
else
  # Walk the declared tiers IN ORDER and take the first one whose probe exists.
  # The order comes from HOOK_ADAPTER_DIR_TIERS; this loop does not know which
  # tier "should" win, which is the point.
  for _tier in "${HOOK_ADAPTER_DIR_TIERS[@]}"; do
    _tier_id="${_tier%%|*}"
    _tier_rest="${_tier#*|}"
    _tier_base="${_tier_rest%%|*}"
    _tier_probe="${_tier_rest#*|}"
    _tier_dir="$(_hook_tier_dir "$_tier_id" "$_tier_base")"
    [ -n "$_tier_dir" ] || continue
    if [ -f "$_tier_dir/$_tier_probe" ]; then
      ADAPTER_COMMON="$_tier_dir/$_tier_probe"
      break
    fi
  done
fi

if [ -n "$ADAPTER_COMMON" ]; then
  # shellcheck source=githooks/adapter-common.sh
  if ! source "$ADAPTER_COMMON" 2>/dev/null; then
    echo "⚠️ Could not source adapter-common.sh from $ADAPTER_COMMON. SKIP — G-MUTATION."
    # shellcheck disable=SC2034
    GATE_M_SKIP_REASON="adapter-common.sh could not be sourced: $ADAPTER_COMMON"
    GATE_M_SKIP_KIND="source_failed"
    ADAPTER_COMMON=""
  fi
elif [ -z "$GATE_M_SKIP_KIND" ]; then
  # No tier held adapter-common.sh. Report every tier that was tried, so the
  # message says WHERE it looked rather than only that it failed.
  _tried=""
  for _tier in "${HOOK_ADAPTER_DIR_TIERS[@]}"; do
    _tier_id="${_tier%%|*}"
    _tier_rest="${_tier#*|}"
    _tier_base="${_tier_rest%%|*}"
    _tier_dir="$(_hook_tier_dir "$_tier_id" "$_tier_base")"
    _tried="$_tried $_tier_id=${_tier_dir:-<unset>}"
  done
  echo "⚠️ adapter-common.sh not found in any tier:${_tried}"
  echo "⚠️ Could not source adapter-common.sh. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="adapter-common.sh not found in any resolution tier:$_tried"
  GATE_M_SKIP_KIND="missing"
fi

# #404 P0: every G-MUTATION skip records WHY. Without this the journals carried
# `details: {}` on 62 of 68 runs, so the RFC's "SKIP rate" question was
# unanswerable — a missing tool and "no mutable file in this push" are opposite
# findings that looked identical after the fact.
if [[ ! -f "package.json" ]] || [[ ! -f "tsconfig.json" ]]; then
  echo "📚 Not a TypeScript project. SKIP — G-MUTATION."
  # shellcheck disable=SC2034
  GATE_M_SKIP_REASON="not a TypeScript project (package.json+tsconfig.json required)"
  GATE_M_SKIP_KIND="not_applicable"
else
  # Check if mutation testing is configured
  if ! detect_mutation_testable 2>/dev/null; then
    echo "⚠️ Stryker config not found or @stryker-mutator not installed."
    echo "   SKIP — G-MUTATION mutation testing."
    # shellcheck disable=SC2034
    GATE_M_SKIP_REASON="stryker config missing or @stryker-mutator not installed"
    GATE_M_SKIP_KIND="tool_missing"
  else
    # Filter to source files (exclude tests). The tree-segment grep excludes
    # test infrastructure (helpers/fixtures under tests/, test/, __tests__/)
    # that is not named *.test.* -- it must be judged by the suites that run
    # it, not by a mutation score budgeted for production code (#480).
    CHANGED_SOURCE_FILES=$(echo "$TS_FILES" | grep -v '__tests__' | grep -v '\.test\.' | grep -v '\.spec\.' | grep -v '\.d\.ts$' | grep -v -E '(^|/)(tests?|__tests__)/' || true)

    if [ -z "$CHANGED_SOURCE_FILES" ]; then
      echo "📚 No changed TypeScript source files. SKIP — G-MUTATION."
      # shellcheck disable=SC2034
      GATE_M_SKIP_REASON="no changed TypeScript source files in this push"
      GATE_M_SKIP_KIND="no_input"
    else
      echo "🧬 Running mutation tests on changed files..."
      echo "$CHANGED_SOURCE_FILES"

      # Check for mutation gate script in installed modules first, then project src/
      MUTATION_SCRIPT=""
      if [ -f ".xp-gate/modules/mutation/gate-m.ts" ]; then
        MUTATION_SCRIPT=".xp-gate/modules/mutation/gate-m.ts"
      elif [ -f "src/mutation/gate-m.ts" ]; then
        MUTATION_SCRIPT="src/mutation/gate-m.ts"
      elif [ -f "$HOME/.config/xp-gate/modules/mutation/gate-m.ts" ]; then
        MUTATION_SCRIPT="$HOME/.config/xp-gate/modules/mutation/gate-m.ts"
      fi

      if [[ -z "$MUTATION_SCRIPT" ]]; then
        echo "⚠️ G-MUTATION script not found. SKIP — G-MUTATION."
        # One assignment, not two: the first was immediately overwritten by the
        # second and never reached the report, so it read like two distinct skip
        # paths that both existed. The surviving string is the descriptive one --
        # `skip_kind` already carries the machine-readable category.
        # shellcheck disable=SC2034
        GATE_M_SKIP_REASON="gate-m.ts not found in .xp-gate/modules, src/mutation, or global modules"
        GATE_M_SKIP_KIND="module_missing"
      else
        # Run mutation gate with timeout matching stryker.conf.json (timeoutMS: 600000 = 10min)
        MUTATION_OUTPUT=$(mktemp)
        M_START_MS=$(date +%s%3N 2>/dev/null || python -c 'import time;print(int(time.time()*1000))' 2>/dev/null || echo 0)
        RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$CHANGED_SOURCE_FILES" --timeout 600000 > "$MUTATION_OUTPUT" 2>&1
        MUTATION_EXIT=$?
        M_END_MS=$(date +%s%3N 2>/dev/null || python -c 'import time;print(int(time.time()*1000))' 2>/dev/null || echo 0)
        if [ "$M_START_MS" != "0" ] && [ "$M_END_MS" != "0" ]; then
          M_DURATION_MS=$((M_END_MS - M_START_MS))
          [ "$M_DURATION_MS" -ge 0 ] || M_DURATION_MS=0
        else
          M_DURATION_MS=0
        fi
        # #404: the mutation score is the number the RFC wants a distribution for.
        # It is printed by gate-m.ts; take the last percentage it reported.
        # shellcheck disable=SC2034
        M_SCORE=$(sed -n 's/.*[Mm]utation score[: ]*\([0-9][0-9]*\(\.[0-9][0-9]*\)\?\)%.*/\1/p' "$MUTATION_OUTPUT" 2>/dev/null | tail -1)

        # #544: per-file survivor detail, so retro can answer "which module has
        # the most surviving mutants". gate-m.ts emits one
        # GATE_M_SURVIVORS_JSON= line; it is ABSENT when no report was produced,
        # and absent must stay absent. An empty value means "not measured"; a
        # written zero would mean "measured, no survivors". Only the former is
        # ever true when the line is missing -- conflating the two is the whole
        # of #544.
        # shellcheck disable=SC2034
        M_SURVIVORS_JSON=$(printf '%s\n' "$MUTATION_OUTPUT" | sed -n 's/^GATE_M_SURVIVORS_JSON=//p' | tail -1)

        case $MUTATION_EXIT in
          0)
            echo "✅ G-MUTATION: PASS"
            # shellcheck disable=SC2034
            GATE_M_STATUS="PASS"
            # Update baseline after successful mutation test
            if [ -f ".stryker-baseline.json" ]; then
              echo "📝 Updating mutation baseline..."
              cp ".stryker-baseline.json" ".stryker-baseline.json.prev" 2>/dev/null || true
            fi
            ;;
          1)
            echo ""
            echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
            echo "   ❌ GATE M FAILED - PUSH BLOCKED"
            echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
            echo ""
            cat "$MUTATION_OUTPUT"
            echo ""
            rm -f "$MUTATION_OUTPUT"
            return 1
            ;;
          124)
            echo "⏱️ G-MUTATION: TIMEOUT (120s). Mutation testing incomplete."
            echo "   Allowing push with warning — review mutation coverage manually."
            # shellcheck disable=SC2034
            GATE_M_STATUS="TIMEOUT"
            # shellcheck disable=SC2034
            GATE_M_SKIP_REASON="mutation run exceeded the 600s timeout; score is unknown"
            GATE_M_SKIP_KIND="timeout"
            ;;
          *)
            echo "⚠️ G-MUTATION: Unexpected exit code $MUTATION_EXIT"
            cat "$MUTATION_OUTPUT"
            echo "   Allowing push with warning."
            # shellcheck disable=SC2034
            GATE_M_STATUS="WARN"
            # shellcheck disable=SC2034
            GATE_M_SKIP_REASON="gate-m.ts exited $MUTATION_EXIT (unexpected); score is unknown"
            GATE_M_SKIP_KIND="error"
            ;;
        esac

        rm -f "$MUTATION_OUTPUT"
      fi
    fi
  fi
fi
fi

if gate_enabled M; then
# ============================================================================
# GATE M (Python): Incremental Mutation Testing via mutmut
# Runs after TypeScript G-MUTATION; uses the same gate-m.ts orchestrator with
# MutmutRunner for Python files.
# ============================================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE M (Python): MUTATION TESTING"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Collect changed Python source files (exclude tests, venv, cached)
PY_FILES=$(echo "$CHANGED_FILES" | grep -E '\.py$' | grep -v '__pycache__' | grep -v '\.test\.py' | grep -v '/test_' | grep -v '/tests/' || true)
PY_SOURCE_FILES=$(echo "$PY_FILES" | grep -v '/venv/' | grep -v '/\.venv/' || true)

if [ -z "$PY_SOURCE_FILES" ]; then
  echo "📚 No changed Python source files. SKIP — G-MUTATION (Python)."
  # shellcheck disable=SC2034
  GATE_M_PY_SKIP_REASON="no_python_source_files"
  # #557: this outermost branch was the only G-MUTATION (Python) path that assigned
  # no status, while G-MUTATION (TypeScript) records a reason on every path. Without
  # it, "no Python in this push" and "the tool is missing" look identical in the
  # journals, which is the gap #404 P0 spent effort closing for the TS gate.
  # shellcheck disable=SC2034
  GATE_M_PY_STATUS="SKIP"
  # shellcheck disable=SC2034
  GATE_M_PY_SKIP_REASON="no_python_source_files"
  GATES_SKIPPED="${GATES_SKIPPED:-}G-MUTATION Python (no changed Python source files)|"
else
  PYTHON_FILE_LIST=$(echo "$PY_SOURCE_FILES" | tr '\n' ',' | sed 's/,$//')
  echo "🐍 Changed Python files: $PYTHON_FILE_LIST"

  if detect_python_mutation_testable 2>/dev/null; then
    if [ -f "src/mutation/gate-m.ts" ]; then
      MUTATION_OUTPUT=$(mktemp)
      RUN_TSX_TIMEOUT=120s run_tsx src/mutation/gate-m.ts --changed-files "$PYTHON_FILE_LIST" > "$MUTATION_OUTPUT" 2>&1
      MUTATION_EXIT=$?

      case $MUTATION_EXIT in
        0)
          echo "✅ G-MUTATION (Python): PASS"
          # shellcheck disable=SC2034
          GATE_M_PY_STATUS="PASS"
          ;;
        1)
          echo ""
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo "   ❌ GATE M (Python) FAILED - PUSH BLOCKED"
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo ""
          cat "$MUTATION_OUTPUT"
          echo ""
          rm -f "$MUTATION_OUTPUT"
          return 1
          ;;
        124)
          cat "$MUTATION_OUTPUT"
          echo "⏱ G-MUTATION (Python): TIMEOUT (120s). Allowing push with warning."
          # A timeout means the mutation score was never measured. Saying
          # nothing here let the closing banner claim success for a gate that
          # started work and could not finish (#557).
          # shellcheck disable=SC2034
          GATE_M_PY_STATUS="TIMEOUT"
          # shellcheck disable=SC2034
          GATE_M_PY_SKIP_REASON="timeout_120s"
          GATES_SKIPPED="${GATES_SKIPPED:-}G-MUTATION Python (TIMEOUT — score never measured)|"
          ;;
        *)
          cat "$MUTATION_OUTPUT"
          echo "⚠ G-MUTATION (Python): Unexpected exit code $MUTATION_EXIT. Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_PY_STATUS="ERROR"
          # shellcheck disable=SC2034
          GATE_M_PY_SKIP_REASON="unexpected_exit_${MUTATION_EXIT}"
          GATES_SKIPPED="${GATES_SKIPPED:-}G-MUTATION Python (error, exit ${MUTATION_EXIT} — score never measured)|"
          ;;
      esac

      rm -f "$MUTATION_OUTPUT"
    else
      echo "⚠ G-MUTATION script not found. SKIP — G-MUTATION (Python)."
      # shellcheck disable=SC2034
      GATE_M_PY_SKIP_REASON="mutation_script_not_found"
      # shellcheck disable=SC2034
      GATE_M_PY_STATUS="SKIP"
      # shellcheck disable=SC2034
      GATE_M_PY_SKIP_REASON="gate_m_script_not_found"
      GATES_SKIPPED="${GATES_SKIPPED:-}G-MUTATION Python (gate-m.ts not found)|"
    fi
  else
    echo "⚠ mutmut not installed. SKIP — G-MUTATION (Python)."
  fi
fi

fi

if gate_enabled M; then
# ============================================================================
# GATE M (Go): Incremental Mutation Testing via gomutants
# Uses the same gate-m.ts orchestrator with GoMutantsRunner.
# ============================================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE M (Go): MUTATION TESTING"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Collect changed Go source files (exclude tests, vendor)
GO_FILES=$(echo "$CHANGED_FILES" | grep -E '\.go$' | grep -v '_test\.go$' | grep -v '/vendor/' || true)

if [ -z "$GO_FILES" ]; then
  echo "📚 No changed Go source files. SKIP — G-MUTATION (Go)."
  # shellcheck disable=SC2034
  GATE_M_GO_SKIP_REASON="no_go_source_files"
else
  GO_FILE_LIST=$(echo "$GO_FILES" | tr '\n' ',' | sed 's/,$//')
  echo "🔵 Changed Go files: $GO_FILE_LIST"

  if detect_go_mutation_testable 2>/dev/null; then
    MUTATION_SCRIPT=""
    if [ -f ".xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT=".xp-gate/modules/mutation/gate-m.ts"
    elif [ -f "src/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="src/mutation/gate-m.ts"
    elif [ -f "$HOME/.config/xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="$HOME/.config/xp-gate/modules/mutation/gate-m.ts"
    fi

    if [ -z "$MUTATION_SCRIPT" ]; then
      echo "⚠ G-MUTATION script not found. SKIP — G-MUTATION (Go)."
      # shellcheck disable=SC2034
      GATE_M_GO_SKIP_REASON="mutation_script_not_found"
    else
      MUTATION_OUTPUT=$(mktemp)
      RUN_TSX_TIMEOUT=120s run_tsx "$MUTATION_SCRIPT" --changed-files "$GO_FILE_LIST" --timeout-ms 120000 > "$MUTATION_OUTPUT" 2>&1
      MUTATION_EXIT=$?

      case $MUTATION_EXIT in
        0)
          echo "✅ G-MUTATION (Go): PASS"
          # shellcheck disable=SC2034
          GATE_M_GO_STATUS="PASS"
          ;;
        1)
          echo ""
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo "   ❌ GATE M (Go) FAILED - PUSH BLOCKED"
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo ""
          cat "$MUTATION_OUTPUT"
          echo ""
          rm -f "$MUTATION_OUTPUT"
          return 1
          ;;
        124)
          cat "$MUTATION_OUTPUT"
          echo "⏱ G-MUTATION (Go): TIMEOUT (120s). Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_GO_STATUS="TIMEOUT"
          ;;
        *)
          cat "$MUTATION_OUTPUT"
          echo "⚠ G-MUTATION (Go): Unexpected exit code $MUTATION_EXIT. Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_GO_STATUS="WARN"
          ;;
      esac

      rm -f "$MUTATION_OUTPUT"
    fi
  else
    echo "⚠ gomutants not installed. SKIP — G-MUTATION (Go)."
  fi
fi

fi

if gate_enabled M; then
# ============================================================================
# GATE M (Java): Incremental Mutation Testing via PITest
# Uses the same gate-m.ts orchestrator with PitestRunner.
# ============================================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE M (Java): MUTATION TESTING"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Collect changed Java source files (exclude tests)
JAVA_FILES=$(echo "$CHANGED_FILES" | grep -E '\.java$' | grep -v -E '(Test|Tests)\.java$' || true)

if [ -z "$JAVA_FILES" ]; then
  echo "📚 No changed Java source files. SKIP — G-MUTATION (Java)."
  # shellcheck disable=SC2034
  GATE_M_JAVA_SKIP_REASON="no_java_source_files"
else
  JAVA_FILE_LIST=$(echo "$JAVA_FILES" | tr '\n' ',' | sed 's/,$//')
  echo "☕ Changed Java files: $JAVA_FILE_LIST"

  if detect_pitest_testable 2>/dev/null; then
    MUTATION_SCRIPT=""
    if [ -f ".xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT=".xp-gate/modules/mutation/gate-m.ts"
    elif [ -f "src/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="src/mutation/gate-m.ts"
    elif [ -f "$HOME/.config/xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="$HOME/.config/xp-gate/modules/mutation/gate-m.ts"
    fi

    if [ -z "$MUTATION_SCRIPT" ]; then
      echo "⚠ G-MUTATION script not found. SKIP — G-MUTATION (Java)."
      # shellcheck disable=SC2034
      GATE_M_JAVA_SKIP_REASON="mutation_script_not_found"
    else
      MUTATION_OUTPUT=$(mktemp)
      RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$JAVA_FILE_LIST" --timeout-ms 600000 > "$MUTATION_OUTPUT" 2>&1
      MUTATION_EXIT=$?

      case $MUTATION_EXIT in
        0)
          echo "✅ G-MUTATION (Java): PASS"
          # shellcheck disable=SC2034
          GATE_M_JAVA_STATUS="PASS"
          ;;
        1)
          echo ""
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo "   ❌ GATE M (Java) FAILED - PUSH BLOCKED"
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo ""
          cat "$MUTATION_OUTPUT"
          echo ""
          rm -f "$MUTATION_OUTPUT"
          return 1
          ;;
        124)
          cat "$MUTATION_OUTPUT"
          echo "⏱ G-MUTATION (Java): TIMEOUT (600s). Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_JAVA_STATUS="TIMEOUT"
          ;;
        *)
          cat "$MUTATION_OUTPUT"
          echo "⚠ G-MUTATION (Java): Unexpected exit code $MUTATION_EXIT. Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_JAVA_STATUS="WARN"
          ;;
      esac

      rm -f "$MUTATION_OUTPUT"
    fi
  else
    echo "⚠ PITest not configured. SKIP — G-MUTATION (Java)."
  fi
fi

fi

if gate_enabled M; then
# ============================================================================
# GATE M (Kotlin): Incremental Mutation Testing via PITest
# Uses the same gate-m.ts orchestrator with PitestRunner for Kotlin files.
# ============================================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE M (Kotlin): MUTATION TESTING"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Collect changed Kotlin source files (exclude tests)
KT_FILES=$(echo "$CHANGED_FILES" | grep -E '\.kt$|\.kts$' | grep -v -E '(Test|Tests|Spec)\.kt$' || true)

if [ -z "$KT_FILES" ]; then
  echo "📚 No changed Kotlin source files. SKIP — G-MUTATION (Kotlin)."
  # shellcheck disable=SC2034
  GATE_M_KOTLIN_SKIP_REASON="no_kotlin_source_files"
else
  KT_FILE_LIST=$(echo "$KT_FILES" | tr '\n' ',' | sed 's/,$//')
  echo "🟣 Changed Kotlin files: $KT_FILE_LIST"

  if detect_pitest_testable 2>/dev/null; then
    MUTATION_SCRIPT=""
    if [ -f ".xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT=".xp-gate/modules/mutation/gate-m.ts"
    elif [ -f "src/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="src/mutation/gate-m.ts"
    elif [ -f "$HOME/.config/xp-gate/modules/mutation/gate-m.ts" ]; then
      MUTATION_SCRIPT="$HOME/.config/xp-gate/modules/mutation/gate-m.ts"
    fi

    if [ -z "$MUTATION_SCRIPT" ]; then
      echo "⚠ G-MUTATION script not found. SKIP — G-MUTATION (Kotlin)."
      # shellcheck disable=SC2034
      GATE_M_KOTLIN_SKIP_REASON="mutation_script_not_found"
    else
      MUTATION_OUTPUT=$(mktemp)
      RUN_TSX_TIMEOUT=600s run_tsx "$MUTATION_SCRIPT" --changed-files "$KT_FILE_LIST" --timeout-ms 600000 > "$MUTATION_OUTPUT" 2>&1
      MUTATION_EXIT=$?

      case $MUTATION_EXIT in
        0)
          echo "✅ G-MUTATION (Kotlin): PASS"
          # shellcheck disable=SC2034
          GATE_M_KOTLIN_STATUS="PASS"
          ;;
        1)
          echo ""
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo "   ❌ GATE M (Kotlin) FAILED - PUSH BLOCKED"
          echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
          echo ""
          cat "$MUTATION_OUTPUT"
          echo ""
          rm -f "$MUTATION_OUTPUT"
          return 1
          ;;
        124)
          cat "$MUTATION_OUTPUT"
          echo "⏱ G-MUTATION (Kotlin): TIMEOUT (600s). Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_KOTLIN_STATUS="TIMEOUT"
          ;;
        *)
          cat "$MUTATION_OUTPUT"
          echo "⚠ G-MUTATION (Kotlin): Unexpected exit code $MUTATION_EXIT. Allowing push with warning."
          # shellcheck disable=SC2034
          GATE_M_KOTLIN_STATUS="WARN"
          ;;
      esac

      rm -f "$MUTATION_OUTPUT"
    fi
  else
    echo "⚠ PITest not configured. SKIP — G-MUTATION (Kotlin)."
  fi
fi

fi
}
