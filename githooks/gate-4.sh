# shellcheck shell=bash
# ============================================================================
# GATE 4: Principles Checker (Clean Code + SOLID)
# Reuses existing principles checker logic
# ============================================================================

# Run a TypeScript entrypoint under tsx without routing arguments through the
# npx shim: Windows cmd.exe caps command lines at 8191 chars and long staged
# file lists overflow it, turning a healthy run into a false BLOCK. Prefer the
# repo-local tsx CLI driven by node directly; keep npx as fallback for consumer
# repos relying on a global install. Defined here as well so this module also
# works when sourced outside pre-commit.
if ! declare -F run_tsx >/dev/null 2>&1; then
  run_tsx() {
    local _root="${PROJECT_ROOT:-$(pwd)}" _timeout=()
    if [ -n "${RUN_TSX_TIMEOUT:-}" ]; then
      _timeout=(timeout "$RUN_TSX_TIMEOUT")
    fi
    if [ -f "$_root/node_modules/tsx/dist/cli.mjs" ] && command -v node >/dev/null 2>&1; then
      "${_timeout[@]}" node "$_root/node_modules/tsx/dist/cli.mjs" "$@"
    else
      "${_timeout[@]}" npx tsx "$@"
    fi
  }
fi

# Java rule coverage annotation (#507 S4, AC-507-04-02). The normative matrix
# lives in docs/java-principles-coverage.md; these constants mirror it. Before
# #507 the Java adapter fed rules only {name,type,line,code}, so the 12 rules
# reading structured metrics silently saw `undefined` and a Java commit got a
# green "checked" with zero effective coverage. 12/15 now fire; the three
# inert ones are rule-side gaps documented in the coverage doc -- they must
# NOT be announced as covered.
JAVA_COVERAGE_EFFECTIVE=12
JAVA_COVERAGE_TOTAL=15
JAVA_COVERAGE_INERT="lsp, many-exports, code-duplication"

# Print the coverage annotation when (and only when) the staged file list
# contains Java sources. Non-Java commits keep the original output byte for
# byte. Pure shell builtins: no subprocess per file.
java_coverage_note() {
  local _f _has_java=""
  for _f in "$@"; do
    case "$_f" in
      *.java|*.Java|*.JAVA) _has_java=1; break ;;
    esac
  done
  [ -n "$_has_java" ] || return 0
  # #628: `docs/` is not in the npm package's `files` list, so pointing a user at
  # `docs/java-principles-coverage.md` was a dead path in every installed project --
  # the note told them to read a file that does not exist on their machine. Cite the
  # upstream URL instead, and keep the local path only when the doc is actually
  # present (i.e. when running inside this repo).
  local _where="https://github.com/boyingliu01/xp-gate/blob/main/docs/java-principles-coverage.md"
  [ -f "docs/java-principles-coverage.md" ] && _where="docs/java-principles-coverage.md"
  echo "ℹ️  Java rule coverage: $JAVA_COVERAGE_EFFECTIVE/$JAVA_COVERAGE_TOTAL rules effective (inert on Java: $JAVA_COVERAGE_INERT -- see $_where)"
}

 2>&1 echo ""
 2>&1 echo "→ Gate 4: Principles checker (Clean Code + SOLID)..."
GATE_4_START=$(gate_start_ms)

GATE_4_STATUS=""
# #537: every non-run records WHY (no files / tool missing / unsupported lang)
# so the quality report can distinguish "not applicable" from "not covered".
# Consumed by the sourcing parent, not here (see #548).
# shellcheck disable=SC2034
GATE_4_REASON=""

if [ "$PROJECT_LANG" = "documentation-only" ]; then
  echo "⏭️  SKIPPED - Principles check (documentation project)."
  GATE_4_STATUS="SKIP"
  # Consumed by the sourcing parent, not here (see #548).
  # shellcheck disable=SC2034
  GATE_4_REASON="documentation_project"
  
else
  # Get source files to check against principles
  # #732: one shared extension list. This gate's literal had forgotten
  # mjs/cjs/mts/cts, so a .cjs file was never a candidate and a SKIP for "no
  # changed source files" was factually wrong about a file that HAD changed.
  # Four places to look, in order: the driver's own resolution ($GATE_DIR),
  # this file's own directory and its sibling hooks/ (the PACKAGE-ROOT entry
  # point keeps the library under hooks/lib/, not lib/ -- #918), this file's own
  # directory, and the repo root.
  # #918: ONE resolver for a candidate list that was copy-pasted six times
  # and drifted (gate-3 and gate-4 never looked in hooks/lib/, so the
  # package-root entry found nothing). See githooks/lib/require-lib.sh.
  _xp_self_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
  # Consumed by lib/require-lib.sh, which shellcheck cannot follow across files.
  # shellcheck disable=SC2034
  XP_GATE_LIB_CALLER_DIR="$_xp_self_dir"
  # The resolver sits BESIDE this script in one layout (lib/) and one level up in
  # the other (adapters/). Try the same places the resolver itself tries, so the
  # loader and the resolver can never disagree about where the layout puts it.
  for _xp_rl in "$_xp_self_dir/lib/require-lib.sh" "$_xp_self_dir/hooks/lib/require-lib.sh" \
              "$_xp_self_dir/../lib/require-lib.sh" \
                "${GATE_DIR:-/nonexistent}/lib/require-lib.sh" \
                "$(git rev-parse --show-toplevel 2>/dev/null)/githooks/lib/require-lib.sh"; do
    [ -f "$_xp_rl" ] && { . "$_xp_rl"; break; }
  done
  unset _xp_rl
  if ! XP_FC_LIB=$(xp_gate_require_lib file-classifier.sh); then
    echo "BLOCKED - source classifier missing (lib/file-classifier.sh); refusing to grade an unknown population."
    xp_gate_lib_candidates_hint file-classifier.sh
    return 1
  fi
  . "$XP_FC_LIB"
  PRINCIPLES_FILES=$(echo "$CHANGED_FILES" | grep -E "$(xp_gate_ext_regex "$(xp_gate_source_exts principles)")" || true)

  # One path per line, into an array. Passing $PRINCIPLES_FILES unquoted relies on
  # word splitting to turn the list into separate argv entries, which also splits
  # any path containing a space -- handing the checker two bogus paths and checking
  # neither. Quoting it would instead collapse the list into one argument. An array
  # is the only form that does both. Same defect class as the --config fix (#457).
  PRINCIPLES_ARGS=()
  while IFS= read -r _principles_file; do
    [ -n "$_principles_file" ] && PRINCIPLES_ARGS+=("$_principles_file")
  done <<< "$PRINCIPLES_FILES"
  
  if [ -n "$PRINCIPLES_FILES" ]; then
    # The checker resolves every path it is given -- and every path in CHANGED_FILES
    # comes from `git diff`, so it is repo-root relative -- against its own working
    # directory. Resolving against the hook's CWD broke in single-language subdir
    # mode, where pre-commit has already cd'd into $PROJECT_SUBDIR: web/src/a.ts was
    # looked up as web/web/src/a.ts, the probes below missed the checker that was
    # installed one level up, and a working gate degraded to SKIPPED (#478).
    # Everything this gate reads is therefore anchored at the repo root.
    PRINCIPLES_BASE="${PROJECT_ROOT:-$(pwd)}"

    PRINCIPLES_DIR=""
    for _principles_candidate in \
      "$PRINCIPLES_BASE/.xp-gate/modules/principles" \
      "$PRINCIPLES_BASE/src/principles" \
      "$(pwd)/.xp-gate/modules/principles" \
      "$(pwd)/src/principles" \
      "$HOME/.config/xp-gate/modules/principles"; do
      if [ -f "$_principles_candidate/index.ts" ]; then
        PRINCIPLES_DIR="$_principles_candidate"
        break
      fi
    done
    
    if [ -n "$PRINCIPLES_DIR" ]; then
      echo "Checking Clean Code + SOLID principles..."

      # #581/#582 class: run_tsx drives a NATIVE node/tsx binary. A POSIX
      # path like $HOME/.config/... reaches it as the wrong drive prefix and
      # the checker is "not found", which the exit>=2 branch then reported
      # as SKIPPED. Convert once here so both invocations agree.
      if declare -F to_native_path >/dev/null 2>&1; then
        PRINCIPLES_DIR="$(NATIVE_PATH_CONSUMER="$(command -v npx || echo node)" to_native_path "$PRINCIPLES_DIR")"
      fi

      # AC-507-04-02: say what a Java commit is actually covered for, instead
      # of implying a full 15-rule check (#507). Printed before the run so it
      # appears on both the PASS and the FAIL path.
      java_coverage_note ${PRINCIPLES_ARGS[@]+"${PRINCIPLES_ARGS[@]}"}

      if command -v npx > /dev/null 2>&1 || [ -f "$PRINCIPLES_BASE/node_modules/tsx/dist/cli.mjs" ]; then
        # Run principles checker and store results.
        #
        # Do NOT wrap this in `if ...; then`: the checker's exit codes are
        # deliberately distinct (0 clean, 1 ERROR-severity findings, >=2 tool
        # failure), and an `if` collapses 1 and 2 into "failed". That sent real
        # error-severity findings down the crash branch, which SKIPs and prints
        # PASSED -- releasing exactly the most serious violations.
        # The trailing `|| PRINCIPLES_EXIT=$?` captures the exit status without
        # letting a non-zero return abort the hook under `set -e`. pre-commit itself
        # runs with only `set -o pipefail` (no `set -e`, pinned by
        # scripts/__tests__/gate-5-runner-error.test.ts AC-454-08), but this module is
        # also sourced by consumer hooks that may set it, and a bare call followed by
        # `PRINCIPLES_EXIT=$?` never reaches the assignment under `set -e`. `|| true`
        # would erase the status -- which is exactly the distinction this gate depends
        # on.
        PRINCIPLES_EXIT=0
        # Keep stderr: it carries the checker's configuration warnings -- a rejected
        # threshold or an out-of-vocabulary severity says so here and nowhere else.
        # Sending it to /dev/null made an exit-2 SKIP undiagnosable and hid every
        # .principlesrc typo (Delphi walkthrough MC-03). Captured to a file so a clean
        # run stays quiet, then replayed only when the checker had a problem.
        #
        # `cd || exit 2`: a base we cannot enter means the checker never ran, which is
        # this module's tool-failure code. Falling through would return the exit status
        # of the failed cd (1), and 1 asserts "I examined files and found errors" -- an
        # empty report at 1 reads as a clean pass.
        #
        # The report is a PER-INVOCATION mktemp, not a shared `/tmp/principles-output.json`:
        # two commits racing on one machine (two worktrees, a hook and a CI job) overwrote
        # each other's report before it was counted, so a run with ERROR findings could
        # read a clean report and PASS (#457). PRINCIPLES_JSON is exported so a caller can
        # point a harness at the same file.
        PRINCIPLES_STDERR=$(mktemp)
        PRINCIPLES_JSON=$(mktemp)
        export PRINCIPLES_JSON
        ( cd "$PRINCIPLES_BASE" 2>/dev/null || exit 2
          run_tsx "$PRINCIPLES_DIR/index.ts" --files ${PRINCIPLES_ARGS[@]+"${PRINCIPLES_ARGS[@]}"} --format json ) > "$PRINCIPLES_JSON" 2>"$PRINCIPLES_STDERR" || PRINCIPLES_EXIT=$?

        if [ -s "$PRINCIPLES_STDERR" ]; then
          sed 's/^/     /' "$PRINCIPLES_STDERR"
        fi
        rm -f "$PRINCIPLES_STDERR"

        # #975: read the report BEFORE deciding by exit code. A checker that ran
        # and could read no file exits 2 (index.ts exitStatusFor) -- that is not a
        # crash. `filesChecked` and `unanalysedFiles` are both facts in summary;
        # equal counts mean NOTHING was measured, which is a different verdict from
        # "examined and clean". A PHP-only project used to hit PASS, so the gate was
        # green on code it never read.
        _P4_SUMMARY=$(tr -d "\n" < "$PRINCIPLES_JSON" 2>/dev/null \
          | tr -s " " | sed -n 's/.*"summary"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p')
        P4_FILES_CHECKED=$(printf '%s' "$_P4_SUMMARY" \
          | sed -n 's/.*"filesChecked"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
        P4_UNANALYSED_FILES=$(printf '%s' "$_P4_SUMMARY" \
          | sed -n 's/.*"unanalysedFiles"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
        unset _P4_SUMMARY
        P4_ONLY_UNANALYSED=false
        if [ -n "$P4_FILES_CHECKED" ] && [ "$P4_FILES_CHECKED" -gt 0 ] \
           && [ -n "$P4_UNANALYSED_FILES" ] \
           && [ "$P4_UNANALYSED_FILES" = "$P4_FILES_CHECKED" ]; then
          P4_ONLY_UNANALYSED=true
        fi

        # Check severity levels. The reporter emits JSON.stringify(out, null, 2),
        # i.e. `"severity": "warning"` WITH a space; tolerate any whitespace so a
        # future minified format cannot silently zero these counts again (#444).
        ERROR_COUNT=$(grep -cE '"severity"[[:space:]]*:[[:space:]]*"error"' "$PRINCIPLES_JSON" 2>/dev/null || true)
        ERROR_COUNT=${ERROR_COUNT:-0}
        WARNING_COUNT=$(grep -cE '"severity"[[:space:]]*:[[:space:]]*"warning"' "$PRINCIPLES_JSON" 2>/dev/null || true)
        WARNING_COUNT=${WARNING_COUNT:-0}

        # Languages the checker COULD NOT read. The reporter has always printed
        # this to the console ("⚠️ NOT ANALYSED: python — an adapter exists but no
        # clean-code rule can read it"), and the JSON has always carried it in
        # summary.unanalysedLanguages. The gate read neither, so a commit whose
        # only changed file was a .py went out as
        #
        #     {"name":"Clean Code + SOLID","status":"PASS","reason":"","warnings":0}
        #
        # MEASURED 2026-11-22 on a probe repo holding one .py file: the commit
        # console showed NOT ANALYSED, the report recorded PASS with an empty
        # reason, and nothing in the journal distinguished that from a commit
        # whose TypeScript was genuinely reviewed.
        #
        # This is the family's exact shape -- "not checked" recorded as "passed"
        # -- one level down from the verdict: the verdict is honest on the console
        # and dishonest in the record a later reader actually consults.
        #
        # The status stays PASS for a MIXED run: some files WERE analysed, and
        # demoting a real review to SKIP because a sibling file's language has no
        # rules would trade one wrong record for another. But when NO file was
        # analysable (#975) nothing was measured, and the verdict below is SKIP
        # rather than PASS. What must survive either way is the REASON.
        # The reporter pretty-prints with `JSON.stringify(out, null, 2)`, so the
        # array arrives SPLIT ACROSS LINES:
        #
        #     "unanalysedLanguages": [
        #       "python"
        #     ]
        #
        # A single-line `sed` range silently matches nothing and the bug would
        # look fixed while recording nothing -- the exact failure this change
        # exists to remove. Flatten first, then extract; both steps are needed.
        _PJ_FLAT=$(tr -d "
" < "$PRINCIPLES_JSON" 2>/dev/null | tr -s " ")
        UNANALYSED_LANGS=$(printf '%s' "$_PJ_FLAT" \
          | sed -n 's/.*"unanalysedLanguages"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p' \
          | tr -d '"' | tr ',' ' ' | tr -s ' ' | sed 's/^ *//; s/ *$//')
        unset _PJ_FLAT

        if [ "$P4_ONLY_UNANALYSED" = "true" ] && [ "$ERROR_COUNT" -eq 0 ]; then
          # #975: every file in this run was unanalysable. Something was counted
          # and nothing was measured; SKIP is the honest verdict, never PASSED.
          echo "⚠️  Not analysed: ${UNANALYSED_LANGS:-unknown} — an adapter exists but no clean-code rule reads it."
          echo "     NOT MEASURED: no file in this run could be read by any clean-code rule."
          echo "⏭️  SKIPPED - Principles check (no clean-code rule could read ${UNANALYSED_LANGS:-unknown})"
          GATE_4_STATUS="SKIP"
          # Consumed by the sourcing parent, not here (see #548).
          # shellcheck disable=SC2034
          GATE_4_REASON="unanalysed_only:${UNANALYSED_LANGS// /,}"
          rm -f "$PRINCIPLES_JSON"
        elif [ "$PRINCIPLES_EXIT" -ge 2 ]; then
          # #661: exit>=2 means the checker did not RUN (crash, module not found,
          # bad invocation). This used to record SKIP, and pre-commit treats SKIP
          # as non-blocking, so a tool failure was absorbed into the green light --
          # the reproduction printed a module-not-found stack trace and then
          # "✅ PASSED - Principles checker (no errors found)".
          #
          # The distinction the gate must keep:
          #   - tool NOT INSTALLED  -> SKIP is honest; nothing is being claimed.
          #   - tool PRESENT, CRASH -> WARN. Not a pass (nothing was checked) and
          #     not a silent skip (the user must know their code went unaudited).
          #
          # WARN rather than FAIL on purpose: the commit itself is not necessarily
          # bad, the TOOL is broken, and blocking every commit until node/tsx is
          # repaired would blame the change for an environment fault. What must
          # never happen is the green light.
          echo "⚠️  Principles checker did not run (exit ${PRINCIPLES_EXIT}) — this code is NOT verified."
          echo "     Gate 4 cannot claim a pass for a check that never executed."
          echo "     Fix the checker invocation above (or run 'npx xp-gate check principles .')."
          echo "⏭️  WARN - Principles check (checker execution error)"
          GATE_4_STATUS="WARN"
          # Consumed by the sourcing parent, not here (see #548).
          # shellcheck disable=SC2034
          GATE_4_REASON="checker_execution_error"
          rm -f "$PRINCIPLES_JSON"
        else
          if [ -n "$UNANALYSED_LANGS" ]; then
            echo "⚠️  Not analysed: ${UNANALYSED_LANGS} — an adapter exists but no clean-code rule reads it."
            echo "     Those files were NOT checked; this PASS covers only the rest."
            GATE_4_REASON="unanalysed:${UNANALYSED_LANGS// /,}"
          fi

          rm -f "$PRINCIPLES_JSON"

          if [ "$ERROR_COUNT" -gt 0 ]; then
            echo ""
            echo "❌ BLOCKED - $ERROR_COUNT principle ERROR(S) found"
            echo "Critical violations must be fixed before commit:"
            echo "  - error-handling violations"
            echo "  - SOLID principle violations"
            echo "  - architectural violations"
            ( cd "$PRINCIPLES_BASE" 2>/dev/null || exit 2
              run_tsx "$PRINCIPLES_DIR/index.ts" --files ${PRINCIPLES_ARGS[@]+"${PRINCIPLES_ARGS[@]}"} --format console )
            GATE_4_STATUS="FAIL"
            exit 1
          fi

          echo "✅ PASSED - Principles checker (no errors found)."
          GATE_4_STATUS="PASS"
          if [ "$WARNING_COUNT" -gt 0 ]; then
            echo "ℹ️  $WARNING_COUNT warnings found (will be handled by Boy Scout Rule)."
          fi
        fi
      else
        echo "ℹ️  npx/tsx not available - skipping principles check"
        echo "⏭️  SKIPPED - Principles check (no Node.js/tsx)"
        GATE_4_STATUS="SKIP"
        # Consumed by the sourcing parent, not here (see #548).
        # shellcheck disable=SC2034
        GATE_4_REASON="tool_not_installed"
      fi
    else
      echo "ℹ️  Principles checker not found in project - skipping"
      echo "⏭️  SKIPPED - Principles check (checker not in project)"
      GATE_4_STATUS="SKIP"
      # Consumed by the sourcing parent, not here (see #548).
      # shellcheck disable=SC2034
      GATE_4_REASON="checker_not_found"
    fi
  else
    echo "⏭️  SKIPPED - Principles check (no matching source files changed)"
    GATE_4_STATUS="SKIP"
    # Consumed by the sourcing parent, not here (see #548).
    # shellcheck disable=SC2034
    GATE_4_REASON="no_matching_files_changed"
  fi
fi
record_gate_audit "gate-4" "principles" "$GATE_4_STATUS" "${WARNING_COUNT:-0}" "$GATE_4_START" "${GATE_4_REASON:-}"
