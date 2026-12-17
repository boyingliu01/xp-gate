# shellcheck shell=bash
# ============================================================================
# GATE 3: Cyclomatic Complexity Check
# Uses lizard - checks cyclomatic complexity of changed source files
# ============================================================================

 2>&1 echo ""
 2>&1 echo "→ Gate 3: Cyclomatic complexity..."
GATE_3_START=$(gate_start_ms)
# #537: every non-run records WHY so the report can say why a gate is SKIP.
# Consumed by the sourcing parent (pre-commit report JSON), not here.
# shellcheck disable=SC2034
GATE_3_REASON=""

if [ "$PROJECT_LANG" = "documentation-only" ]; then
  echo "⏭️  SKIPPED - Complexity (documentation project)."
  GATE_3_STATUS="SKIP"
  # Consumed by the sourcing parent (pre-commit report JSON), not here.
  # shellcheck disable=SC2034
  GATE_3_REASON="documentation_project"

elif [ "$PROJECT_LANG" = "powershell" ]; then
  # #537/#598: this arm used to be a hard SKIP with "no PowerShell tool". That
  # was true of lizard (it cannot parse .ps1) but NOT of the platform:
  # PowerShell's own AST gives an exact decision-point count, which is the same
  # quantity lizard measures for other languages. A PowerShell-primary repo
  # therefore had a permanently unmeasured quality dimension while the score
  # implied full coverage.
  #
  # The measurement lives in lib/Measure-PowerShellComplexity.ps1 because the
  # hook cannot know a project's refactor history; the adapter only runs it and
  # translates the verdict.
  #
  # The threshold resolution is duplicated from the lizard arm on purpose: the
  # arms are read independently of each other, and a shared helper here would
  # make the PowerShell path depend on the code path it replaces.
  _gate3_ps_threshold() {
    local default=5 val
    if [ -f ".xp-gate/ccn-threshold" ]; then
      val=$(sed -n '1s/[[:space:]]*$//p' ".xp-gate/ccn-threshold" 2>/dev/null || true)
      case "$val" in
        ''|*[!0-9]*) echo "WARN - invalid .xp-gate/ccn-threshold value '${val}' (expected a positive integer), falling back to ${default}" >&2 ;;
        0) echo "WARN - invalid .xp-gate/ccn-threshold value '0' (expected a positive integer), falling back to ${default}" >&2 ;;
        *) echo "$val"; return 0 ;;
      esac
    fi
    val=${XP_GATE_CCN_THRESHOLD:-}
    case "$val" in
      '') echo "$default" ;;
      *[!0-9]*) echo "WARN - invalid XP_GATE_CCN_THRESHOLD value '${val}' (expected a positive integer), falling back to ${default}" >&2; echo "$default" ;;
      0) echo "WARN - invalid XP_GATE_CCN_THRESHOLD value '0' (expected a positive integer), falling back to ${default}" >&2; echo "$default" ;;
      *) echo "$val" ;;
    esac
  }

  # Resolve a PowerShell engine LOCALLY.
  #
  # This arm must NOT call _detect_pwsh, which is defined in
  # adapters/powershell.sh: the hook sources that adapter inside a SUBSHELL for
  # Gate 1 --
  #     PS_G1_OUTPUT=$(source "$POWERSHELL_ADAPTER"; run_static_analysis)
  # -- so its functions never reach this gate. Depending on it printed
  # "no PowerShell engine found" on a machine with both pwsh 7 AND PS 5.1
  # installed, i.e. the verdict was about bash scoping, not about the engine.
  # A gate must not depend on another gate having sourced a library first.
  _gate3_detect_pwsh() {
    if command -v pwsh >/dev/null 2>&1; then echo pwsh; return 0; fi
    if command -v powershell.exe >/dev/null 2>&1; then echo powershell.exe; return 0; fi
    local _c
    for _c in \
      "${LOCALAPPDATA:-$HOME/AppData/Local}/Microsoft/WindowsApps/pwsh.exe" \
      "/c/Program Files/PowerShell/7/pwsh.exe" \
      "/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"; do
      [ -x "$_c" ] && { echo "$_c"; return 0; }
    done
    return 1
  }

  PS_CC_SCRIPT="${AUDIT_SCRIPT_DIR}/lib/Measure-PowerShellComplexity.ps1"
  if [ ! -f "$PS_CC_SCRIPT" ]; then
    echo "ℹ️  No PowerShell complexity tool available"
    echo "     (expected at lib/Measure-PowerShellComplexity.ps1)"
    echo "⏭️  SKIPPED - Complexity (no PowerShell tool)"
    GATE_3_STATUS="SKIP"
    # Consumed by the sourcing parent (pre-commit report JSON), not here.
    # shellcheck disable=SC2034
    GATE_3_REASON="no_powershell_tool"
  else
    # #581: pwsh.exe is a NATIVE binary and cannot open the POSIX path this hook
    # holds (`/c/Users/...` or `/tmp/...`). Handed one unchanged it resolves the
    # leading `/` to `<current drive>:\`, silently measures zero files, and the
    # gate then reports "no functions" -- an environment fault reported as a
    # verdict about the repository. Convert the script path once, here.
    PS_CC_PWSH=$(_gate3_detect_pwsh 2>/dev/null || true)
    PS_CC_SCRIPT_NATIVE="$PS_CC_SCRIPT"
    if command -v to_native_path >/dev/null 2>&1; then
      PS_CC_SCRIPT_NATIVE=$(NATIVE_PATH_CONSUMER="${PS_CC_PWSH:-pwsh}" to_native_path "$PS_CC_SCRIPT" 2>/dev/null || echo "$PS_CC_SCRIPT")
    fi
    PS_CC_SCRIPT="$PS_CC_SCRIPT_NATIVE"
    if [ -z "$PS_CC_PWSH" ]; then
      echo "⚠️  WARN - no PowerShell engine found; complexity not measured"
      GATE_3_STATUS="WARN"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_3_REASON="no_powershell_engine"
    else
      PS_CC_THRESHOLD=$(_gate3_ps_threshold)
      PS_ADDED=$(git diff --cached --name-only --diff-filter=A 2>/dev/null | grep -E '\.ps(m)?1$' || true)
      PS_BASELINE=".xp-gate-powershell-ccn-baseline.json"

      if [ -z "$PS_ADDED" ]; then
        # No added files, but modified ones can still get MORE complex. That is
        # what the ratchet baseline is for; without a baseline there is nothing
        # to compare, and silently passing would be the #584 failure mode.
        PS_TOUCHED=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null | grep -E '\.ps(m)?1$' || true)
        PS_TOUCHED=$(printf '%s\n' "$PS_TOUCHED" | grep -vE '(^|/)tests/' || true)
        if [ -z "$PS_TOUCHED" ] || [ ! -f "$PS_BASELINE" ]; then
          echo "⏭️  SKIPPED - Complexity (no added PowerShell files to measure)."
          GATE_3_STATUS="SKIP"
          # Consumed by the sourcing parent (pre-commit report JSON), not here.
          # shellcheck disable=SC2034
          GATE_3_REASON="no_added_powershell_files"
        else
          PS_CC_ARGS=()
          for _f in $PS_TOUCHED; do PS_CC_ARGS[${#PS_CC_ARGS[@]}]="'$_f'"; done

          # #598: the ratchet branch must use the SAME threshold as the baseline
          # collector. -Threshold 1 used to make every function with CCN >= 2
          # print OVER, so a brand-new well-factored function (CCN 2-4, below the
          # real threshold) was diffed against a baseline that can never contain
          # it and reported as a "regression": the gate blocked exactly the shape
          # it exists to encourage. -List additionally emits the full population,
          # so the comparison covers functions that are below the threshold on
          # both sides.
          PS_CC_OUT=$("$PS_CC_PWSH" -NoProfile -NonInteractive -ExecutionPolicy Bypass \
            -Command "& '$PS_CC_SCRIPT' -Path @($(IFS=','; echo "${PS_CC_ARGS[*]}")) -Threshold ${PS_CC_THRESHOLD} -List" 2>&1 || true)

          PS_CC_MEASURED=$(printf '%s\n' "$PS_CC_OUT" | sed -n 's/^functions_measured=//p' | tail -1)
          if [ -z "$PS_CC_MEASURED" ] || [ "${PS_CC_MEASURED:-0}" -eq 0 ]; then
            echo "⏭️  SKIPPED - Complexity (no functions in changed PowerShell files)."
            GATE_3_STATUS="SKIP"
            # Consumed by the sourcing parent (pre-commit report JSON), not here.
            # shellcheck disable=SC2034
            GATE_3_REASON="no_functions_found"
          else
            PS_CC_NODE=""
            if command -v node >/dev/null 2>&1; then PS_CC_NODE="node"; fi
            if [ -z "$PS_CC_NODE" ]; then
              echo "ℹ️  node unavailable — complexity measured (${PS_CC_MEASURED} function(s)) but ratchet not compared"
              echo "✅ PASSED - PowerShell complexity measured (ratchet unavailable)."
              GATE_3_DETAIL="mode=measured_no_ratchet"
            else
              # Compare every measured function against the baseline. A function
              # absent from the baseline is NEW: it is only a regression if it is
              # above the threshold, which is exactly what the old -Threshold 1
              # comparison got wrong. An unreadable baseline is ERR, not a pass.
              PS_CC_VERDICT=$(printf '%s\n' "$PS_CC_OUT" | "$PS_CC_NODE" -e '
                let raw = "";
                process.stdin.on("data", (c) => { raw += c; });
                process.stdin.on("end", () => {
                  const fs = require("fs");
                  const fsPath = process.argv[1];
                  const threshold = Number(process.argv[2]);
                  let baseline;
                  try {
                    baseline = JSON.parse(fs.readFileSync(fsPath, "utf8"));
                  } catch (e) {
                    console.log("ERR " + e.message);
                    return;
                  }
                  const known = new Map();
                  const entries = baseline.functions || baseline.entries || baseline;
                  if (Array.isArray(entries)) {
                    for (const e of entries) {
                      // #632: accept the key the baseline WRITER actually emits.
                      // tools/Update-ComplexityBaseline.ps1 (the tool this gate
                      // points at in its own fix-it message) writes "function",
                      // while this reader only knew "name" -- so every entry was
                      // dropped, "known" stayed empty, and every function above
                      // the threshold became a brand-new function. The ratchet
                      // could never pass. Both spellings are read: this is a
                      // reader, and the writer vocabulary is not ours to
                      // redefine from here.
                      if (!e || !e.file) continue;
                      const fnName = e.name || e.function;
                      if (!fnName) continue;
                      known.set(norm(e.file) + "::" + fnName, Number(e.ccn) || 0);
                    }
                  }
                  // The measurement emits ABSOLUTE paths (pwsh resolved them), while
                  // a baseline recorded by a repo-side generator holds paths relative
                  // to the repo root. Normalising alone cannot bridge that, so a key
                  // miss falls back to a suffix match on the file path: exactly one
                  // known entry whose normalised path ends with "<sep>measured" is the
                  // same file. Without this every existing function looked brand new,
                  // and a real regression was reported as "new function" -- the right
                  // verdict for the wrong reason.
                  //
                  // Backslashes are normalised with split/join, NOT -replace: this JS
                  // is embedded in a double-quoted bash command, where a regex escape
                  // loses a level and silently matches the wrong number of
                  // backslashes. Measured: /\\\\/g arrived as /\\/g, matched only
                  // doubled separators, and every Windows path kept its backslashes.
                  function norm(p) {
                    return String(p)
                      .split("\\").join("/")
                      .replace(/^[A-Za-z]:\//, "")
                      .replace(/^\.\//, "")
                      .replace(/^\//, "");
                  }
                  function lookup(path, name) {
                    const key = norm(path) + "::" + name;
                    if (known.has(key)) return known.get(key);
                    const target = norm(path);
                    let hit = null;
                    for (const [k, v] of known) {
                      const [kp, kn] = k.split("::");
                      if (kn !== name) continue;
                      if (target.endsWith("/" + kp) || kp.endsWith("/" + target) || kp === target) {
                        if (hit !== null && hit !== v) return null;  // ambiguous: treat as new
                        hit = v;
                      }
                    }
                    return hit;
                  }
                  const seen = new Set();
                  const regressions = [];
                  const improved = [];
                  for (const line of raw.split(/\r?\n/)) {
                    const m = line.match(/^(?:OVER|FUNC) (.+):(\d+) (\S+) ccn=(\d+)$/);
                    if (!m) continue;
                    const key = norm(m[1]) + "::" + m[3];
                    const now = Number(m[4]);
                    seen.add(key);
                    const was = lookup(m[1], m[3]);
                    if (was === null) {
                      if (now > threshold) {
                        regressions.push(m[1] + ":" + m[2] + "  " + m[3] + "  new function at ccn=" + now);
                      }
                      continue;
                    }
                    if (now > was) {
                      regressions.push(m[1] + ":" + m[2] + "  " + m[3] + "  ccn " + was + " -> " + now);
                    } else if (now < was) {
                      improved.push(m[1] + ":" + m[2] + "  " + m[3] + "  ccn " + was + " -> " + now);
                    }
                  }
                  for (const r of regressions) console.log("REGRESSION " + r);
                  for (const i of improved) console.log("IMPROVED " + i);
                  if (regressions.length > 0) {
                    console.log("FAIL " + regressions.length + " function(s) increased cyclomatic complexity vs " + fsPath + ".");
                  }
                });
              ' "$PS_BASELINE" "$PS_CC_THRESHOLD" 2>&1 || true)

              if printf '%s\n' "$PS_CC_VERDICT" | grep -q '^FAIL '; then
                PS_CC_REG=$(printf '%s\n' "$PS_CC_VERDICT" | sed -n 's/^FAIL //p' | tail -1)
                printf '%s\n' "$PS_CC_VERDICT" | grep '^REGRESSION ' | sed 's/^REGRESSION /     ❌ /'
                echo "❌ BLOCKED - ${PS_CC_REG}"
                GATE_3_STATUS="BLOCK"
                GATE_3_REASON="ccn_ratchet_regression"
                exit 1
              elif printf '%s\n' "$PS_CC_VERDICT" | grep -q '^ERR '; then
                echo "⚠️  WARN - complexity ratchet baseline unreadable: $(printf '%s\n' "$PS_CC_VERDICT" | sed -n 's/^ERR //p' | head -1)"
                GATE_3_STATUS="WARN"
                GATE_3_REASON="baseline_unreadable"
              else
                PS_CC_IMPROVED=$(printf '%s\n' "$PS_CC_VERDICT" | grep -c '^IMPROVED ' || true)
                printf '%s\n' "$PS_CC_VERDICT" | grep '^IMPROVED ' | sed 's/^IMPROVED /     📉 /'
                echo "✅ PASSED - PowerShell complexity within ratchet (${PS_CC_MEASURED} function(s), ${PS_CC_IMPROVED} improved, threshold ${PS_CC_THRESHOLD})."
                GATE_3_STATUS="PASS"
                GATE_3_DETAIL="powerShell_ratchet improved=${PS_CC_IMPROVED}"
              fi
            fi
          fi
        fi
      else
        # Freshly added files: this arm has no history to compare, so it judges
        # each file's functions against the threshold. A file that is merely
        # being touched keeps its history (that is what the baseline is for);
        # measuring only ADDED files means the arm can never retroactively block
        # a cleanup commit.
        PS_CC_ARGS=()
        for _f in $PS_ADDED; do PS_CC_ARGS[${#PS_CC_ARGS[@]}]="'$_f'"; done
        PS_CC_OUT=$("$PS_CC_PWSH" -NoProfile -NonInteractive -ExecutionPolicy Bypass \
          -Command "& '$PS_CC_SCRIPT' -Path @($(IFS=','; echo "${PS_CC_ARGS[*]}")) -Threshold ${PS_CC_THRESHOLD}" 2>&1 || true)
        PS_CC_MEASURED=$(printf '%s\n' "$PS_CC_OUT" | sed -n 's/^functions_measured=//p' | tail -1)
        PS_CC_OVER=$(printf '%s\n' "$PS_CC_OUT" | sed -n 's/^over_threshold=//p' | tail -1)
        PS_CC_MAX=$(printf '%s\n' "$PS_CC_OUT" | sed -n 's/^max_ccn=//p' | tail -1)
        if [ -z "$PS_CC_MEASURED" ] || [ "${PS_CC_MEASURED:-0}" -eq 0 ]; then
          echo "⏭️  SKIPPED - Complexity (no functions in added PowerShell files)."
          GATE_3_STATUS="SKIP"
          # Consumed by the sourcing parent (pre-commit report JSON), not here.
          # shellcheck disable=SC2034
          GATE_3_REASON="no_functions_found"
        elif [ "${PS_CC_OVER:-0}" -gt 0 ]; then
          echo "   Measured ${PS_CC_MEASURED} function(s) via AST; max CCN ${PS_CC_MAX} (threshold ${PS_CC_THRESHOLD})"
          printf '%s\n' "$PS_CC_OUT" | grep '^OVER ' | sed 's/^/     /'
          echo "❌ BLOCKED - ${PS_CC_OVER} newly added function(s) with CCN > ${PS_CC_THRESHOLD}."
          echo "Refactor high-complexity functions, or raise the threshold deliberately."
          GATE_3_STATUS="BLOCK"
          GATE_3_REASON="ccn_over_threshold"
          exit 1
        else
          echo "✅ PASSED - All added PowerShell functions within complexity threshold (${PS_CC_THRESHOLD})."
          echo "   Measured ${PS_CC_MEASURED} function(s) via AST; max CCN ${PS_CC_MAX}."
          GATE_3_STATUS="PASS"
        fi
      fi
    fi
  fi

else
  # S2 (#507): three-level CCN threshold override --
  # .xp-gate/ccn-threshold (positive integer) > XP_GATE_CCN_THRESHOLD > 5.
  # Invalid values WARN on stderr and fall back to the default; the resolved
  # value reaches the gate-3 audit record via the --detail argument below.
  # Implemented with bash builtins only (no tr/grep spawns): every process
  # spawn is expensive on Windows under AV filter drivers.
  resolve_ccn_threshold() {
    local default=5 val
    if [ -f ".xp-gate/ccn-threshold" ]; then
      val=$(<".xp-gate/ccn-threshold")
      val="${val//[[:space:]]/}"
      case "$val" in
        ''|*[!0-9]*|0)
          echo "WARN - invalid .xp-gate/ccn-threshold value '${val}' (expected a positive integer), falling back to ${default}" >&2
          ;;
        *)
          echo "$val"
          return 0
          ;;
      esac
      echo "$default"
      return 0
    fi
    val=${XP_GATE_CCN_THRESHOLD:-}
    if [ -n "$val" ]; then
      case "$val" in
        ''|*[!0-9]*|0)
          echo "WARN - invalid XP_GATE_CCN_THRESHOLD value '${val}' (expected a positive integer), falling back to ${default}" >&2
          ;;
        *)
          echo "$val"
          return 0
          ;;
      esac
    fi
    echo "$default"
  }

  CCN_THRESHOLD=$(resolve_ccn_threshold)
# #860: lizard's own length limit (its default), used because this gate reports
# lizard's verdict rather than a second opinion of its own.
LIZARD_LENGTH_MAX="${LIZARD_LENGTH_MAX:-1000}"

  # Check lizard availability
  LIZARD_CMD=""
  if command -v lizard > /dev/null 2>&1; then
    LIZARD_CMD=lizard
  elif [ -f ~/.local/bin/lizard ]; then
    LIZARD_CMD=~/.local/bin/lizard
  fi

  if [ -n "$LIZARD_CMD" ]; then
    LIZARD_PATH=$(eval echo "$LIZARD_CMD")

    # Get changed source files for complexity check (includes test files)
    #
    # #847: `dart` added. The writer (scripts/ccn-report.cjs SOURCE_EXT) has
    # listed `dart` all along, and so do Gate 2's SOURCE_FILES, Gate 4's
    # PRINCIPLES_FILES and both dart.sh/flutter.sh adapters -- so the READER of
    # the baseline was the one place that disagreed with everything else, and
    # Dart cyclomatic complexity was never graded. Measured: `lizard --csv -C 5`
    # on a Dart file emits a real CCN row, so the gap was never tool capability.
    #
    # THIS FILE HAS A TWIN. `githooks/gate-3.sh` and `githooks/adapters/gate-3.sh`
    # were byte-identical before this change (md5 1d4e07cc...), and tests source
    # the one under `adapters/`. A fix applied to only one of them leaves the
    # other silently wrong -- which is how this edit was first written and how
    # the accompanying test failed. Any change here must land in BOTH.
    # #732: the extension list lives in ONE place now. Four gates each wrote out
    # their own literal, and all four had forgotten mjs/cjs/mts/cts -- so a .cjs
    # build script was never a candidate for grading, and the gate's "no changed
    # source files" SKIP was factually wrong about a file that HAD changed.
    # Four places to look, in order: the driver's own resolution ($GATE_DIR),
    # this file's own directory plus its sibling hooks/ (covers the PACKAGE-ROOT
    # entry point, where the fragment sits beside `hooks/lib/` rather than
    # beside `lib/` -- #918), this file's own directory (#905 test harnesses
    # that `source` the gate directly), and the repo root.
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
    CC_FILES=$(echo "$CHANGED_FILES" | grep -E "$(xp_gate_ext_regex "$(xp_gate_source_exts ccn)")" || true)

    # Grade exactly the population the baseline was written from. The two must
    # match or the ratchet reports pre-existing code as "new", which is a false
    # BLOCK no repair can clear (the exact failure #495 Round 3 called out, in a
    # different place). scripts/ccn-report.cjs --write-baseline records only
    # bucket === 'production' rows; its bucketFor() classifies two other buckets:
    #   mirror     src/npm-package/**, plugins/*/src/** — regenerated by prepack
    #              from a canonical source that IS graded here. Editing a mirror
    #              is reverted at the next publish, so grading it cannot be acted
    #              on (doctorDelphi CCN=106 blocked every src/npm-package commit,
    #              on HEAD too — no baseline entry could ever exist for it).
    #   test       test dirs (tests/, test/, __tests__/), *.test.*, test_*.py,
    #              *_test.{py,go}, *Test(s).java — recorded in the report's test
    #              bucket, never in the baseline.
    # Both prefixes and the test pattern mirror ccn-report.cjs so the gate and
    # the writer cannot drift apart again (pinned by __tests__/gate-3-*.bats).
    #
    # #634: pytest's default is `python_files = test_*.py` under a `tests/`
    # root. The previous pattern only knew the SUFFIX form `_test.{py,go}` and
    # `*.test.*`, so a pytest-laid-out project had every test module graded as
    # production source: test-helper complexity was reported as source debt and
    # the ratchet could block on files the baseline deliberately never records
    # (bucket === 'test').
    #   `(^|/)(tests?)/`   — a tests/ or test/ directory anywhere in the tree
    #   `(^|/)test_[^/]*\.py$` — pytest default filenames at any depth
    # Both are anchored with (^|/) so `latest/`, `contest/`, `attest/` and
    # `my_test_dir/` are NOT caught (a leading `_?test_.*\.py$` would have
    # swallowed `src/my_test_dir/bar.py`).
    # Must stay equivalent to TEST_PATH in scripts/ccn-report.cjs.
    CC_FILES=$(echo "$CC_FILES" | grep -vE \
      '^"?src/npm-package/|^"?plugins/[^/]+/src/|(^|/)__tests?__/|(^|/)(tests?)/|\.test\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.(py|go)$|Test(s)?\.java$' || true)

    if [ -n "$CC_FILES" ]; then
      echo "Checking complexity for source files..."

      # Run lizard in chunks. Two reasons, both load-bearing:
      #  - One path per line, into an array. Unquoted $CC_FILES relied on word
      #    splitting, which also splits any path containing a space -- handing
      #    lizard two bogus paths and checking neither (#457 defect class, same
      #    fix as gate-4's PRINCIPLES_ARGS). Quoting the scalar would instead
      #    collapse the list into one argument. An array does both.
      #  - Chunked instead of one argv. Windows caps a single command line at
      #    32,767 characters, and under `--all` the population is the whole tree
      #    (1,000+ sources on a mid-sized repo). The oversized argv never reached
      #    lizard, nothing was printed, and the gate graded an empty CSV as if the
      #    tree were clean. XP_GATE_LIZARD_ARGV_BUDGET lets a probe force a split
      #    without needing a huge fixture.
      LIZARD_ARGV_BUDGET="${XP_GATE_LIZARD_ARGV_BUDGET:-8000}"
      lizard_batches() {
        # stdin: one path per line. stdout: lizard output, batches concatenated.
        local _batch=() _size=0 _path
        while IFS= read -r _path; do
          [ -n "$_path" ] || continue
          if [ "${#_batch[@]}" -gt 0 ] && [ $((_size + ${#_path} + 1)) -gt "$LIZARD_ARGV_BUDGET" ]; then
            "$LIZARD_PATH" "$@" "${_batch[@]}" 2>/dev/null || true
            _batch=()
            _size=0
          fi
          _batch+=("$_path")
          _size=$((_size + ${#_path} + 1))
        done
        if [ "${#_batch[@]}" -gt 0 ]; then
          "$LIZARD_PATH" "$@" "${_batch[@]}" 2>/dev/null || true
        fi
        return 0
      }
      CC_OUTPUT=$(printf '%s\n' "$CC_FILES" | lizard_batches -C "$CCN_THRESHOLD" 2>&1)

      # REQ-D (sprint-20261018-quality): baseline ratchet. When
      # .ccn-baseline.json exists it replaces the flat threshold verdict:
      # recorded functions may not get WORSE (strictly greater blocks), new
      # functions face the live thresholds, improvements only hint. The
      # legacy path below stays byte-for-byte for repos without a baseline.
      if [ -f ".ccn-baseline.json" ]; then
        # #544: lizard's raw CCN is not what the baseline was recorded with.
        # The baseline comes from scripts/ccn-report.cjs, which re-derives every
        # above-threshold CCN from brace-balanced source (lizard's TS parser
        # loses braces on generic-arrow fields and charges neighbours). Feeding
        # the ratchet raw numbers compared two different engines — a function
        # at its recorded ceiling read as "worse" purely from span inflation.
        # Route the CSV through the same verifier; on rows it cannot verify the
        # helper exits non-zero, and this gate fails closed instead of passing
        # an unvalidated number.
        CC_CSV=$(printf '%s\n' "$CC_FILES" | lizard_batches --csv)
        CC_REPORT="$(git rev-parse --show-toplevel 2>/dev/null)/scripts/ccn-report.cjs"
        # Fail closed when the verifier is unavailable. Previously this fell
        # through and graded the RAW lizard CSV, while CI hard-fails on the same
        # condition — so the hook and CI could reach opposite verdicts on
        # identical code, and the hook silently compared baseline numbers
        # (recorded by ccn-report's brace-verified engine) against an engine it
        # no longer had. Agreeing with CI is the point of having both.
        if [ ! -f "$CC_REPORT" ] || ! command -v node >/dev/null 2>&1; then
          echo "❌ BLOCKED - complexity verifier unavailable (scripts/ccn-report.cjs needs node)."
          echo "CI fails on this same condition; refusing to grade unverified CCN locally."
          GATE_3_DETAIL="mode=ratchet verifier=MISSING"
          exit 1
        fi
        RATCHET_LIB="$GATE_DIR/lib/ccn-ratchet.sh"
        [ -f "$RATCHET_LIB" ] || RATCHET_LIB="$(git rev-parse --show-toplevel 2>/dev/null)/githooks/lib/ccn-ratchet.sh"
        # #617: grade exactly the population the baseline was written from.
        #
        # The comment below has always said so, but only as a comment: a repo whose
        # baseline came from a narrower scan (a Java-only ccn-report, say) had its
        # vendored minified JS graded anyway, and --csv-verified then disagreed with
        # lizard on single-line code and fail-closed with "could not be
        # span-verified". That BLOCK has no repair: the file has no baseline entry
        # to ratchet, so there is nothing the user could add to clear it.
        #
        # The population filter runs BEFORE verification on purpose. Domain
        # restriction is decidable from the path alone, so asking the expensive
        # span re-derivation about a file that will not be graded anyway only
        # manufactures failures for code the ratchet never claims to cover.
        if [ -f "$RATCHET_LIB" ]; then
          # shellcheck source=/dev/null
          . "$RATCHET_LIB" 2>/dev/null || true
          if declare -F ccn_file_in_population >/dev/null 2>&1; then
            _cc_pop_kept=""
            _cc_pop_skipped=""
            # ONE awk pass for the whole CSV, not one process per row.
            #
            # The path is column 7 (index 6) of a lizard --csv row, NOT column 1.
            # Column order (lizard --csv, no header, 11 fields):
            #   0 NLOC | 1 CCN | 2 token_len | 3 param_count | 4 location_size
            #   5 "name@start-end@path" | 6 path | 7 name | 8 signature | ...
            # This once read `$1` -- that is NLOC, not the path -- so every path
            # handed to ccn_file_in_population was a bare number like "17". No
            # number matches a declared root or extension, so EVERY row was
            # classified "outside the baseline population" and dropped: the gate
            # graded nothing and fell through to "UNVERIFIED no parsable CCN row".
            # That disabled the ratchet for ALL languages, not just the new one.
            #
            # Quote-aware via the shared awk helper rather than a second `-F,`
            # split: the signature column (8) contains commas, so a naive field
            # split lands on the wrong column as soon as a signature is present.
            #
            # WHY THIS IS ONE CALL AND NOT A LOOP (measured 2026-11-23): every
            # pipeline stage in the old loop was a fresh process, and on Windows
            # process startup dominates — `csv_to_unit_separated` alone cost
            # ~211ms per row, so 85 rows spent ~18s extracting one column.
            #
            # The standalone here parses the CSV once and emits "path<TAB>row",
            # with the row carried verbatim as $0 so what reaches the verifier is
            # the row lizard produced. Do NOT rebuild the row from split fields:
            # the split is lossy (CSV quoting around field 5 is dropped), so a
            # rebuilt row would silently differ from the real one. Verified on a
            # real 85-row CSV: identical to the original apart from CRLF.
            # ONE awk pass decides the whole CSV. Every earlier version of this loop
            # paid process startup per row, and on Windows that dominates: measured
            # 2026-11-23, gate 3 on ONE changed file spent 55.4s, of which ~34.5s
            # was this filter relaunching csv_to_unit_separated (~211ms) and sed
            # (~190ms) for each of 85 rows. Nothing in it depended on other rows.
            #
            # The predicate arrives as data (roots and extensions) from
            # ccn_baseline_population, so the decision still has exactly ONE
            # definition; awk only applies it. Kept rows go to stdout verbatim,
            # skipped paths to a temp file.
            #
            # Rows are carried as $0, never rebuilt from parsed fields: the parse is
            # lossy (CSV quoting around field 5 is dropped), so a rebuilt row would
            # differ from the one lizard produced. Verified on a real 85-row CSV:
            # byte-identical apart from CRLF.
            _cc_pop=$(ccn_baseline_population ".ccn-baseline.json")
            _cc_roots="${_cc_pop%%|*}"
            _cc_exts="${_cc_pop#*|}"
            [ "$_cc_exts" = "$_cc_pop" ] && _cc_exts=""
            _cc_skip_file=$(mktemp)
            _cc_kept=$(printf '%s\n' "$CC_CSV" | CC_ROOTS="$_cc_roots" CC_EXTS="$_cc_exts" CC_SKIP="$_cc_skip_file" awk '
              BEGIN {
                nroots = split(ENVIRON["CC_ROOTS"], R, ",")
                nexts = split(ENVIRON["CC_EXTS"], E, ",")
                skip = ENVIRON["CC_SKIP"]
                unrestricted = (nroots == 0 && nexts == 0)
                BS = sprintf("%c", 92)
                Q = sprintf("%c", 34)
              }
              # Quoting is read through Q, built from its byte value, because a
              # literal quote inside this awk program cannot be escaped reliably
              # through the shell layer: the escape collapses before awk parses.
              function parse(line,   cur, i, ch, q, nf) {
                nf = 1; cur = ""; q = 0
                for (i = 1; i <= length(line); i++) {
                  ch = substr(line, i, 1)
                  if (q) {
                    if (ch == Q) { if (substr(line, i + 1, 1) == Q) { cur = cur Q; i++ } else q = 0 }
                    else cur = cur ch
                  } else if (ch == Q) q = 1
                  else if (ch == ",") { f[nf++] = cur; cur = "" }
                  else cur = cur ch
                }
                f[nf] = cur
              }
              function in_population(path,   k, n, hit) {
                if (unrestricted) return 1
                while ((bsi = index(path, BS)) > 0) { path = substr(path, 1, bsi - 1) "/" substr(path, bsi + 1) }
                if (nroots > 0) {
                  hit = 0
                  for (k = 1; k <= nroots; k++) {
                    if (path == R[k] || index(path, R[k] "/") == 1) { hit = 1; break }
                  }
                  if (!hit) return 0
                }
                if (nexts > 0) {
                  hit = 0
                  for (k = 1; k <= nexts; k++) {
                    n = length(E[k])
                    if (n > 0 && substr(path, length(path) - n + 1) == E[k]) { hit = 1; break }
                  }
                  if (!hit) return 0
                }
                return 1
              }
              { parse($0); p = f[7] }
              # A row we cannot locate cannot be scoped: keep it and let the
              # verifier decide. Dropping is how "checked" became "checked nothing".
              { if (p == "" || in_population(p)) print $0; else print p > skip }
            ')
            CC_CSV="$_cc_kept"
            _cc_pop_skipped=""
            if [ -s "$_cc_skip_file" ]; then _cc_pop_skipped=$(cat "$_cc_skip_file"); fi
            rm -f "$_cc_skip_file"
            if [ -n "$_cc_pop_skipped" ]; then
              _cc_pop_skip_n=$(printf '%s' "$_cc_pop_skipped" | grep -c . || true)
              echo "ℹ️  Gate 3: ${_cc_pop_skip_n:-0} file(s) outside the baseline population — not graded, not ratcheted:"
              printf '%s' "$_cc_pop_skipped" | sed 's/^/     /' | sed -n '1,5p'
              if [ "${_cc_pop_skip_n:-0}" -gt 5 ]; then
                echo "     ... and $((_cc_pop_skip_n - 5)) more"
              fi
              echo "     (declare or widen the population in .ccn-baseline.json to grade them)"
            fi
          fi
        fi
        if [ -f "$CC_REPORT" ] && command -v node >/dev/null 2>&1; then
          _cc_verify_failed=0
          CC_CSV_VERIFIED=$(printf '%s\n' "$CC_CSV" | node "$CC_REPORT" --csv-verified batch --root "$(git rev-parse --show-toplevel 2>/dev/null)") || _cc_verify_failed=1
          if [ "$_cc_verify_failed" -ne 0 ]; then
            echo "❌ BLOCKED - complexity could not be span-verified; refusing to grade unverified CCN."
            GATE_3_DETAIL="mode=ratchet verify=FAILED"
            exit 1
          fi
          CC_CSV="$CC_CSV_VERIFIED"
        fi
        # Fail closed when the ratchet library is missing. Sourcing a nonexistent
        # file only prints "No such file or directory" and leaves
        # evaluate_ccn_ratchet undefined; the verdict then came back empty, every
        # counter read 0 and the gate printed "✅ PASSED" — a CCN regression graded
        # green with nothing compared. The installer never created this path
        # (copyAdapters skipped hooks/lib), so this was the normal state after a
        # global install, not an exotic one.
        if [ ! -f "$RATCHET_LIB" ]; then
          echo "❌ BLOCKED - complexity ratchet library unavailable (ccn-ratchet.sh)."
          echo "Expected at \$GATE_DIR/lib/ccn-ratchet.sh or <repo>/githooks/lib/ccn-ratchet.sh."
          echo "Reinstall with 'xp-gate init --global' (or 'xp-gate update-hooks') to restore it."
          GATE_3_DETAIL="mode=ratchet ratchet=MISSING"
          exit 1
        fi
        # shellcheck source=/dev/null
        . "$RATCHET_LIB"
        # NOTE: the thresholds must be plain assignments BEFORE the pipe. As a
        # prefix to a variable assignment (`T=1 V=$(... | fn)`) they land in the
        # assignment's subshell, so the function sees no thresholds AND reads an
        # empty stdin — the verdict comes back empty and Gate 3 passes on zero
        # rows (measured while wiring #544: same input passed or blocked
        # depending only on where the prefix sat).
        # Consumed by evaluate_ccn_ratchet in the sourced lib, not here.
        # shellcheck disable=SC2034
        CCN_WARN_THRESHOLD="$CCN_THRESHOLD"
        # shellcheck disable=SC2034
        CCN_BLOCK_THRESHOLD=$((CCN_THRESHOLD * 2))
        RATCHET_VERDICT=$(printf '%s\n' "$CC_CSV" | evaluate_ccn_ratchet ".ccn-baseline.json")
        CC_VIOLATIONS=$(printf '%s\n' "$RATCHET_VERDICT" | grep -c '^BLOCK ' || true)
        CC_LOWER=$(printf '%s\n' "$RATCHET_VERDICT" | grep -c '^LOWER ' || true)
        # #683 landed on the flat-threshold arm below and not here. The library
        # emits a third kind of line -- UNVERIFIED -- for "no parsable CCN row at
        # all", and this arm counted only BLOCK lines. An UNVERIFIED verdict
        # therefore arrived as CC_VIOLATIONS=0 and took the PASS branch:
        #
        #     UNVERIFIED no parsable CCN row (lizard produced no measurable function)
        #     ✅ PASSED - Complexity within ratchet baseline.
        #
        # Measured live in this repo: both lines came from one run, with
        # issues_found=0 in the journal. The library's own comment states the
        # rule this branch was breaking -- "'unverified' means never 'clean'".
        # The ratchet cannot claim a verdict over rows it could not read.
        CC_UNVERIFIED=$(printf '%s\n' "$RATCHET_VERDICT" | grep -c '^UNVERIFIED' || true)
        printf '%s\n' "$RATCHET_VERDICT" | grep -v '^OK ' || true
        if [ "${CC_LOWER:-0}" -gt 0 ]; then
          echo "ℹ️  $CC_LOWER function(s) improved below baseline — refresh with: node scripts/ccn-report.cjs --write-baseline"
        fi
        GATE_3_DETAIL="mode=ratchet"
        if [ "${CC_VIOLATIONS:-0}" -gt 0 ]; then
          echo ""
          echo "❌ BLOCKED - $CC_VIOLATIONS function(s) violate the complexity ratchet (.ccn-baseline.json)."
          echo "Revert the increase, or refactor; refresh the baseline only via ccn-baseline-refresh commits."
          exit 1
        elif [ "${CC_UNVERIFIED:-0}" -gt 0 ]; then
          # WARN, not BLOCK: a tool that could not answer is an environment
          # fault, and the convention for a missing tool is SKIP/WARN. What it
          # must not be is a pass.
          echo "⚠️  WARN - complexity ratchet could not grade the change set; nothing was verified."
          echo "   Run 'npx lizard --csv <files>' by hand to see why the rows are missing."
          GATE_3_STATUS="WARN"
          # Consumed by the sourcing parent (pre-commit report JSON), not here.
          # shellcheck disable=SC2034
          GATE_3_REASON="ratchet_no_parsable_rows"
          GATE_3_DETAIL="mode=ratchet unverified=1"
        else
          echo "✅ PASSED - Complexity within ratchet baseline."
          GATE_3_STATUS="PASS"
        fi
      else
      # #543: count from lizard's machine-readable CSV, never its tables.
      #
      # The previous parser grepped '^Warning cnt' for a summary row. Two things
      # made that never match: "Warning cnt" is a column header in the MIDDLE of
      # a line ("Total nloc  Avg.NLOC  ...  Warning cnt  Fun Rt  nloc Rt"), and
      # lizard omits the summary block entirely when given explicit file
      # arguments -- which is how this gate always invokes it. CC_WARNINGS was
      # therefore always 0 and the flat-threshold path could not block anything.
      #
      # --csv has a stable column order (NLOC,CCN,token,PARAM,length,location,
      # file,name,signature,...), so the verdict comes from the same numbers
      # lizard uses, independent of version and table formatting. --csv here is
      # the flat-threshold run; the ratchet branch above builds its own.
      CC_CSV_FLAT=$(printf '%s\n' "$CC_FILES" | lizard_batches --csv -C "$CCN_THRESHOLD")
      # lizard's default threshold is a DISJUNCTION, not a CCN test:
      #
      #   cyclomatic_complexity > 15 OR length > 1000 OR nloc > 1000000
      #                                 OR parameter_count > 100
      #
      # Reading only column 2 made this gate disagree with the tool it quotes. A
      # 1469-line function with CCN 2 -- measured on dsh-aot-runner's JobRunner.cs
      # -- is a warning to lizard and "all functions within complexity threshold"
      # to us. The CCN verdict there was correct and the file was not: the gate's
      # name promises a structural judgement, so it has to make one.
      #
      # Columns (lizard --csv): 1 NLOC, 2 CCN, 3 token, 4 PARAM, 5 length.
      # LENGTH_MAX is lizard's own 1000, so this reports what lizard reports
      # rather than inventing a second opinion. CCN still decides on its own.
      # #747: lizard does NOT fail on source it cannot parse. Measured with lizard
      # 1.25 on this host:
      #
      #   printf 'function broken( {\n  if (a) {\n' > bad.ts
      #   lizard --csv bad.ts -> 2,2,7,1,2,"broken@1-2@bad.ts",...,"broken ( {} if ( a )",1,2
      #   exit code: 0
      #
      # A two-line fragment that is not valid TypeScript came back as a function with
      # CCN 2 -- indistinguishable, in the columns read below, from a genuine small
      # function. Counting it would score a failed parse as a clean result.
      #
      # The signal that IS in the CSV: column 9 is the signature, and a parse that
      # stopped at a brace leaves the brace in it.
      #
      #   unparsed: "broken ( {} if ( a )"    <- a `{` where the parameter list was
      #   parsed:   "f ( a )"
      #
      # Rows like that are counted SEPARATELY and reported, never folded into the
      # warning count -- a number produced by a failed parse is not a low number, it
      # is no number.
      CC_UNPARSED_ROWS=$(printf '%s\n' "$CC_CSV_FLAT" | awk -F, '
        NF > 1 && $9 ~ /[{}]/ { c++ }
        END { print c + 0 }
      ')
      CC_WARNINGS=$(printf '%s\n' "$CC_CSV_FLAT" | awk -F, -v t="$CCN_THRESHOLD" -v lenmax="$LIZARD_LENGTH_MAX" '
        NF > 1 && $9 !~ /[{}]/ && ($2 + 0 > t + 0 || $5 + 0 > lenmax + 0) { c++ }
        END { print c + 0 }
      ')
      if [ "${CC_UNPARSED_ROWS:-0}" -gt 0 ]; then
        echo "  ⚠ lizard could not parse ${CC_UNPARSED_ROWS} function(s) — their complexity was NOT evaluated (#747)"
      fi
      # A lizard that produced no parsable row must not read as "clean". Without
      # this, a crashing or mis-invoked lizard yields 0 warnings and the gate
      # reports PASSED on zero analysed functions -- the same silent-success
      # failure this issue is about.
      #
      # #666: "no rows" has TWO causes and they must not share a verdict. A
      # module of pure constants legitimately has zero functions, and lizard
      # emits no row for it at all (measured: `lizard pure_data.py --csv` prints
      # nothing and exits 0). That was reported as `lizard_output_unparsable`
      # /WARN, which is the message for a BROKEN lizard -- so a healthy run on a
      # data-only diff was indistinguishable from a tooling fault. The two are
      # separated by a POSITIVE probe: ask lizard to describe a fixture known to
      # contain a function. If it produces rows, lizard works and the input
      # simply had no functions (SKIP, `no_functions_in_input`); if it does not,
      # the tool really is broken (WARN, `lizard_output_unparsable`).
      #
      # #774: the probe must read the WHOLE stream. It used to `exit` on the
      # first matching row, which left `printf` writing into a closed pipe; under
      # the hook's `set -o pipefail` the pipeline then reported SIGPIPE (141)
      # instead of awk's 0, and a run with 26 above-threshold functions announced
      # itself as "no functions (pure data module)". Measured: the flip happens
      # once the CSV exceeds the 64 KB pipe buffer -- 24 changed source files were
      # enough -- and it is timing-dependent, so the same commit could pass or
      # skip. Counting through to END also drops the dependency on how much stdin
      # happened to be buffered.
      if ! printf '%s\n' "$CC_CSV_FLAT" | awk -F, 'NF > 1 && $2 ~ /^[0-9]+$/ { found = 1 }
                                                 END { exit(found ? 0 : 1) }'; then
        _lizard_probe_dir=$(mktemp -d 2>/dev/null || echo "${TMPDIR:-/tmp}")
        _lizard_probe_file="$_lizard_probe_dir/xp-gate-lizard-probe.py"
        printf 'def _xp_gate_probe(x):\n    if x:\n        return 1\n    return 0\n' > "$_lizard_probe_file" 2>/dev/null
        _lizard_probe_rows=0
        if [ -f "$_lizard_probe_file" ]; then
          _lizard_probe_rows=$(printf '%s\n' "$_lizard_probe_file" \
            | lizard_batches --csv 2>/dev/null \
            | awk -F, 'NF > 1 && $2 ~ /^[0-9]+$/ { c++ } END { print c + 0 }')
        fi
        rm -rf "$_lizard_probe_dir" 2>/dev/null || true
        if [ "${_lizard_probe_rows:-0}" -gt 0 ]; then
          echo "⏭️  SKIPPED - Complexity: the changed source files define no functions (pure data module)."
          echo "   Verified: lizard parsed a probe fixture normally, so this is an empty result set, not a broken tool."
          GATE_3_STATUS="SKIP"
          # Consumed by the sourcing parent (pre-commit report JSON), not here.
          # shellcheck disable=SC2034
          GATE_3_REASON="no_functions_in_input"
        else
          echo "⚠️  WARN - lizard produced no parsable results; complexity not verified"
          GATE_3_STATUS="WARN"
          # Consumed by the sourcing parent (pre-commit report JSON), not here.
          # shellcheck disable=SC2034
          GATE_3_REASON="lizard_output_unparsable"
        fi
      elif [ "$CC_WARNINGS" -gt 0 ]; then
        echo "$CC_OUTPUT"
        echo ""
        echo "❌ BLOCKED - $CC_WARNINGS functions with CCN > $CCN_THRESHOLD found."
        echo "Refactor high-complexity functions to keep below $CCN_THRESHOLD complexity."
        GATE_3_STATUS="BLOCK"
        # Consumed by the sourcing parent (pre-commit report JSON), not here.
        # shellcheck disable=SC2034
        GATE_3_REASON="ccn_over_threshold"
        exit 1
      else
        echo "✅ PASSED - All functions within complexity threshold ($CCN_THRESHOLD)."
        GATE_3_STATUS="PASS"
      fi
      fi
    else
      # #589: "no source files to check" described an empty PROJECT when the real
      # cause is an empty CHANGED_FILES — an empty DIFF, or a `--all` run whose
      # tree genuinely has no sources. The old wording read like a pass, which is
      # why the reporter worked around the gate by running lizard by hand.
      if [ -n "${GATE_SCOPE:-}" ] && [ "$GATE_SCOPE" = "all" ]; then
        echo "⏭️  SKIPPED - Complexity: no tracked source files in this repository (scope: --all, whole tree)."
      else
        echo "⏭️  SKIPPED - Complexity: no changed source files in this run (scope: diff)."
        echo "   Run 'xp-gate check . --all' to scan the whole tree."
      fi
      GATE_3_STATUS="SKIP"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_3_REASON="no_source_files_changed"
    fi
  else
    echo "⚠️  WARN - lizard not installed, complexity check not performed"
    echo "   Install with: pip install --user lizard"
    echo "   Gate 3: Complexity check (WARN, tool not available)"
    GATE_3_STATUS="WARN"
    # Consumed by the sourcing parent (pre-commit report JSON), not here.
    # shellcheck disable=SC2034
    GATE_3_REASON="tool_not_installed"
  fi
fi
# The audit's issues_found comes from whichever mode actually ran. In ratchet
# mode the count lives in CC_VIOLATIONS (functions worse than their recorded
# baseline); the flat-threshold mode parses CC_WARNINGS from lizard's own table.
# Reading only CC_WARNINGS meant every ratchet block recorded issues_found=0 —
# the gate failed while the journal claimed nothing was found.
CC_ISSUES="${CC_VIOLATIONS:-${CC_WARNINGS:-0}}"
# Shared verdict helpers (append-with-de-duplication, strongest-verdict rule).
# Resolve the library from the CALLER's own directory, both absolute and relative.
#
# `cd "$(dirname "$BASH_SOURCE[0]")/../lib"` broke when the file was sourced by a RELATIVE
# path from inside `githooks/`: `dirname ./gate-3.sh` is `.`, `/../lib` climbs to `/lib`,
# the test fails, and `_GATE_STATUS_LIB` becomes the bare `/gate-status.sh` -- not readable,
# so `xp_gate_detail_append` is never defined and every caller of it dies with
# "command not found". Measured: 70 BATS failures from this one line.
# Resolve the SOURCE DIRECTORY first, then look for lib/ next to it and above it.
#
# `dirname` alone is not enough: bats sources `.../githooks/./gate-3.sh`, whose dirname
# is `.../githooks/.`, and `cd .../githooks/./../lib` then climbs to `.../lib` -- one
# level too high. Normalising with `pwd` before joining fixes that, and the `../lib`
# fallback covers a gate script that lives in adapters/.
_GATE_STATUS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
_GATE_STATUS_LIB=""
for _gsc_try in "$_GATE_STATUS_DIR/lib/gate-status.sh" "$_GATE_STATUS_DIR/../lib/gate-status.sh"; do
  if [ -r "$_gsc_try" ]; then _GATE_STATUS_LIB="$_gsc_try"; break; fi
done
unset _gsc_try
if [ -r "$_GATE_STATUS_LIB" ]; then
  # shellcheck source=/dev/null
  . "$_GATE_STATUS_LIB"
fi
unset _GATE_STATUS_DIR _GATE_STATUS_LIB

# The audit detail must say WHY when the gate skipped.
#
# This used to record only `ccn_threshold=<n>` plus whatever GATE_3_DETAIL held.
# GATE_3_DETAIL carries configuration and mode facts (mode=ratchet, verifier=
# MISSING), never a skip reason -- those live in GATE_3_REASON. Measured
# 2026-11-24: 26 of 34 gate-3 rows were SKIP and every one of them recorded
# "ccn_threshold=5", which is not a reason. A reader could not tell "no added
# PowerShell files" from "documentation project" from "the gate is broken".
#
# A SKIP with no reason is the exact defect githooks/AGENTS.md names, so the
# reason is now appended when the gate did not run.
_g3_audit_detail="ccn_threshold=${CCN_THRESHOLD:-5}"
if [ -n "${GATE_3_DETAIL:-}" ]; then
  xp_gate_detail_append _g3_audit_detail "$GATE_3_DETAIL"
fi
if [ "$GATE_3_STATUS" = "SKIP" ]; then
  if [ -n "${GATE_3_REASON:-}" ]; then
    xp_gate_detail_append _g3_audit_detail "skip_reason=${GATE_3_REASON}"
  else
    # Fail loudly in the record rather than leaving a blank: an unexplained skip
    # must be visible as a defect, not read as a normal run.
    xp_gate_detail_append _g3_audit_detail "skip_reason=UNRECORDED"
  fi
fi
record_gate_audit "gate-3" "complexity" "$GATE_3_STATUS" "$CC_ISSUES" "$GATE_3_START" "$_g3_audit_detail"
unset _g3_audit_detail
