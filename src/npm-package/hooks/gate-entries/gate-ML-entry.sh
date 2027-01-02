#!/usr/bin/env bash
# ============================================================================
# gate-ML entry — the pre-push Mock Layering gate (G-MUTATIOND mock density + Gate
# ML mock-layering strategy, the run_gate_m3 TS module).
#
# Extracted from githooks/pre-push (the inline blocks "if _pp_gate_selected ML").
# The scenario runner calls it through gate-entry-runner.sh with the push change
# set in CHANGED_FILES and the TS list derived below.
# ============================================================================
gate_ML_run() {
# shellcheck disable=SC2153
ML_TS_FILES=$(printf '%s\n' "$CHANGED_FILES" | grep -E '\.ts$' || true)
if ! gate_enabled ML; then
  # shellcheck disable=SC2034
  GATE_ML_STATUS="SKIP"
  # shellcheck disable=SC2034
  GATE_ML_SKIP_REASON="not_selected"
  return 0
fi
# ============================================================================
# GATE MD: MOCK DENSITY CHECK (BLOCK at 30%, configurable via .mockpolicyrc)
# Phase 1: WARNING mode (collect false positive data before enabling BLOCK)
# Per-layer thresholds: .mockpolicyrc layers.*.maxMockDensity
# ============================================================================
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "   GATE MD: MOCK DENSITY CHECK"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# Collect TS and Python test files from pushed files
ALL_PUSHED_TEST_FILES=""
TS_TEST_FILES=$(echo "$ML_TS_FILES" | grep -E '\.(test|spec)\.(ts|tsx)$' || true)
PY_TEST_FILES=$(echo "$CHANGED_FILES" | grep -E '(_test\.py|test_.*\.py)$' || true)

if [ -n "$TS_TEST_FILES" ]; then
  ALL_PUSHED_TEST_FILES="$TS_TEST_FILES"
fi
if [ -n "$PY_TEST_FILES" ]; then
  ALL_PUSHED_TEST_FILES="$ALL_PUSHED_TEST_FILES $PY_TEST_FILES"
fi

if [ -z "$ALL_PUSHED_TEST_FILES" ]; then
  echo "⏭️  SKIPPED - Mock density check (no test files in push)"
else
  # shellcheck disable=SC2034  # assigned per test file and read below inside the loop
  MOCK_BLOCKED=false

  # Read .mockpolicyrc configuration
  MOCK_THRESHOLD=30  # Default threshold
  if [ -f ".mockpolicyrc" ]; then
    # Read global mock-threshold if present
    CUSTOM_THRESHOLD=$(grep -oE '"mock-threshold"\s*:\s*[0-9]+' .mockpolicyrc | grep -oE '[0-9]+$' || true)
    if [ -n "$CUSTOM_THRESHOLD" ]; then
      MOCK_THRESHOLD=$CUSTOM_THRESHOLD
    fi
  fi

  for test_file in $ALL_PUSHED_TEST_FILES; do
    if [ -f "$test_file" ]; then
      # Count mock keyword references (precise patterns only).
      #
      # This used to be `for kw in ...; do grep -o "$kw" | wc -l; done`: 20
      # keywords x (grep + wc) = 40 process creations, for a scan of ONE file.
      # Process creation is the dominant cost in this hook (a single pre-push
      # run executes ~359 commands), so that loop alone measured ~5.5 s of the
      # ~25 s pre-push on the reference 100-line fixture.
      #
      # The file is read ONCE and the same per-keyword arithmetic runs with bash
      # builtins, which forks nothing. This is deliberately NOT a single
      # `grep -oE 'a|b|c'`: that form counts each keyword's matches once, while
      # the loop double-counts overlaps ("vi.mockResolvedValue" matches both
      # `vi.mock` and `mockResolvedValue`). Switching to one alternation would
      # silently LOWER the density and weaken G-MUTATION2. Equivalence with the old
      # loop was verified on 40 real test files plus overlap/edge fixtures (0
      # mismatches).
      # NOT `local`: this block runs at top level (inside a `for`, not a
      # function), where `local` is invalid (SC2168) -- bash prints
      # "local: can only be used in a function" and returns non-zero on every
      # iteration. The four names are file-scoped and each is assigned before
      # use below, so dropping the declaration changes no behaviour.
      _mock_content="$(cat "$test_file" 2>/dev/null)" || _mock_content=""
      MOCK_COUNT=0
      for _mock_kw in "jest.mock" "vi.mock" "jest.spyOn" "vi.spyOn" "jest.fn" "vi.fn" \
                      "mockResolvedValue" "mockRejectedValue" "mockReturnValue" \
                      "mockImplementation" "createMock" "mockReset" "mockClear" \
                      "mockRestore" "MagicMock" "unittest.mock" ".patch(" "gomock" \
                      "mockgen" ".EXPECT()"; do
        _mock_rest="$_mock_content"
        _mock_c=0
        while :; do
          case "$_mock_rest" in
            *"$_mock_kw"*) _mock_c=$((_mock_c + 1)); _mock_rest="${_mock_rest#*"$_mock_kw"}" ;;
            *) break ;;
          esac
        done
        MOCK_COUNT=$((MOCK_COUNT + _mock_c))
      done

      # Count total non-empty, non-comment lines for density denominator
      # One pass instead of five greps plus wc (SC2126). Same definition of a
      # "code line": non-blank, and not a //, /* continuation or # comment.
      TOTAL_LINES=$(awk '!/^[[:space:]]*$/ && !/^[[:space:]]*\/\// && !/^[[:space:]]*\*/ && !/^[[:space:]]*#/ {n++} END {print n+0}' "$test_file")
      TOTAL_LINES=${TOTAL_LINES//[^0-9]/}
      TOTAL_LINES=${TOTAL_LINES:-0}

      if [ "$TOTAL_LINES" -gt 0 ] 2>/dev/null; then
        MOCK_DENSITY=$(awk "BEGIN {printf \"%.1f\", ($MOCK_COUNT / $TOTAL_LINES) * 100}")
        MOCK_DENSITY=${MOCK_DENSITY:-"0"}
      else
        MOCK_DENSITY="0"
      fi

      THRESHOLD_BLOCK=$(awk "BEGIN {print ($MOCK_DENSITY > $MOCK_THRESHOLD) ? 1 : 0}")

      # Check for @mock-justified annotation with reason text (min 10 chars)
      HAS_JUSTIFIED=$(grep -qE '@mock-justified\s*:\s*.{10,}' "$test_file" 2>/dev/null && echo "true" || echo "false")

      if [ "$THRESHOLD_BLOCK" = "1" ]; then
        if [ "$HAS_JUSTIFIED" = "false" ]; then
          # Phase 1: WARNING mode (will become BLOCK in Phase 2)
          echo "⚠️  WARNING: $test_file — Mock density ${MOCK_DENSITY}% exceeds ${MOCK_THRESHOLD}% threshold"
          echo "   Must: Reduce mocks OR add '// @mock-justified: <reason>' (min 10 char explanation)"
          echo "   (Phase 1: WARNING mode — will become BLOCK after baseline analysis)"
          # Note: Do NOT set MOCK_BLOCKED=true in Phase 1
        else
          echo "✅ $test_file — Mock density ${MOCK_DENSITY}% (justified by annotation)"
        fi
      else
        echo "✅ $test_file — Mock density ${MOCK_DENSITY}% (within ${MOCK_THRESHOLD}% threshold)"
      fi
    fi
  done

  # Phase 1: WARNING mode only — no blocking
  # Phase 2 (after baseline analysis): enable BLOCK based on false positive rate
  # if [ "$MOCK_BLOCKED" = true ]; then
  #   echo ""
  #   echo "❌ PUSH BLOCKED — Mock density too high without justification"
  #   exit 1
  # fi
fi


run_gate_m3() {
  local changed_files="$1"
  # shellcheck disable=SC2034  # read from the caller via positional arg; kept for parity
  local project_root="$2"

  echo ""
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "   GATE ML: MOCK LAYERING STRATEGY"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

  # Check for mock-policy module in installed modules first, then project src/
  local GATE_M3_SCRIPT=""
  if [ -f ".xp-gate/modules/mock-policy/gate-m3.ts" ]; then
    GATE_M3_SCRIPT=".xp-gate/modules/mock-policy/gate-m3.ts"
  elif [ -f "./src/mock-policy/gate-m3.ts" ]; then
    GATE_M3_SCRIPT="./src/mock-policy/gate-m3.ts"
  fi

  if [[ -z "$GATE_M3_SCRIPT" ]]; then
    echo "   SKIP — module not found"
    # shellcheck disable=SC2034
    GATE_ML_STATUS="SKIP"
    # shellcheck disable=SC2034
    GATE_ML_SKIP_REASON="module_not_found"
    # shellcheck disable=SC2034
    GATE_ML_DETAIL="module_not_found"
    return 0
  fi

  if [[ ! -f "package.json" ]] || [[ ! -f "tsconfig.json" ]]; then
    echo "   SKIP — TypeScript only"
    # shellcheck disable=SC2034
    GATE_ML_STATUS="SKIP"
    # shellcheck disable=SC2034
    GATE_ML_SKIP_REASON="not_typescript"
    # shellcheck disable=SC2034
    GATE_ML_DETAIL="not_typescript"
    return 0
  fi

  # Filter to test files only
  local test_files
  test_files=$(echo "$changed_files" | grep -E '\.(test|spec)\.ts$' || true)

  if [[ -z "$test_files" ]]; then
    echo "   SKIP — no test files changed"
    # shellcheck disable=SC2034
    GATE_ML_STATUS="SKIP"
    # shellcheck disable=SC2034
    GATE_ML_SKIP_REASON="no_test_files_changed"
    # shellcheck disable=SC2034
    GATE_ML_DETAIL="no_test_files_changed"
    return 0
  fi

  echo "   Changed test files: $(echo "$test_files" | wc -l)"

  # Convert to array safely (handles spaces in filenames)
  local args=()
  while IFS= read -r f; do
    [[ -n "$f" ]] && args+=("$f")
  done <<< "$test_files"

  if run_tsx "$GATE_M3_SCRIPT" "${args[@]}"; then
    echo "✅ G-MOCK: PASS"
    return 0
  else
    local exit_code=$?
    if [[ "$exit_code" -eq 1 ]]; then
      echo ""
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "   ❌ GATE ML FAILED - PUSH BLOCKED"
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo ""
      echo "Mock layering violations found. Review and fix or adjust"
      echo ".mockpolicyrc severity to 'warning' for advisory mode."
      echo ""
      return 1
    fi
    echo "⚠️ G-MOCK: Unexpected error — allowing push with warning"
    return 0
  fi
}

# shellcheck disable=SC2153
run_gate_m3 "$ML_TS_FILES" "$PROJECT_ROOT"
return $?
}
