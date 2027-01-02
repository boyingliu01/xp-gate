#!/usr/bin/env bash
#
# Stage split for test and coverage judgment (#907).
#
# "Did the tests pass" and "is the coverage floor met" are two questions with
# different budgets. Measured on this repository, one test file:
#
#     vitest run              12.9 s   243 MB RSS
#     vitest run --coverage   26.6 s   474 MB RSS
#
# -- the instrumentation doubles both. On an 8 GB box a full instrumented suite
# exhausted swap and the machine had to be restarted. On a consumer PHP project
# the same file measured 150 ms without a coverage report and 1448 ms with one,
# of which ~79 ms was the tests themselves.
#
# So: pre-commit judges the TESTS (incremental is fine). pre-push runs the FULL
# suite with coverage and enforces the floor.
#
# WHY THE HELPER EXISTS AT ALL. Half of this change is worse than neither half: if
# commit stops measuring coverage and push never starts, the floor is verified
# nowhere while every gate stays green. Both halves live here so a future edit to
# one is visible next to the other, and so the push half can be unit-tested
# without building a project that really has a coverage report.
#
# This file is sourced; it must not execute anything at load time.

# The reason recorded at commit time when coverage was deliberately not judged.
#
# It must name the stage that WILL judge it. "Not checked" without "checked
# later, by pre-push" reads like a gap; with it, it reads as a decision. #903 made
# SKIP mean "not judged" -- this reuses that state and does NOT turn it back into
# a PASS, which would re-open #903.
XP_GATE_COMMIT_COVERAGE_REASON="coverage_deferred_to_push: the commit stage judges tests only; the coverage floor is enforced by pre-push"

# Mark the commit stage's coverage gap on a gate's status/detail pair.
#
# Variables are set INDIRECTLY (the caller passes names) so this works with any
# gate's naming scheme without a second copy per gate.
#
# Escalates rather than assigns: a gate that already recorded BLOCK keeps it.
#
#   $1 status variable name, e.g. GATE_5_STATUS
#   $2 detail variable name, e.g. GATE_5_DETAIL
xp_gate_stage_mark_commit_coverage_gap() {
  local _status_var="${1:?status variable name required}"
  local _detail_var="${2:?detail variable name required}"
  xp_gate_status_escalate "$_status_var" "SKIP"
  xp_gate_detail_append "$_detail_var" "$XP_GATE_COMMIT_COVERAGE_REASON"
}

# The push-stage verdict for a measured coverage percentage.
#
# Fails CLOSED on an unmeasurable number (#570). An empty or non-numeric value
# means the measurement did not happen, and "did not happen" must never reach the
# comparison -- `[ "" -lt 80 ]` is a syntax error that old code read as "not
# below", which is how a missing report became a pass.
#
#   $1 exit-code variable name  -> 0 pass, 1 block
#   $2 status variable name     -> PASS or BLOCK (the vocabulary gate-status.sh
#                                  accepts; "FAIL" is not a status there)
#   $3 measured percentage (may be empty)
#   $4 floor
xp_gate_coverage_gate_verdict() {
  local _rc_var="${1:?rc variable required}"
  local _status_var="${2:?status variable required}"
  local _pct="${3:-}"
  local _floor="${4:-80}"
  case "$_pct" in
    ''|*[!0-9.]*)
      # #928: a coverage figure that was never MEASURED is not the same claim as
      # one measured below the floor. Both block -- a suite that did not report is
      # not evidence of coverage -- but the caller must be able to say which
      # happened. Callers that cannot tell print "coverage % below floor 80%",
      # with the percentage MISSING, sending the operator to add tests for a
      # project measured at 97.92%.
      printf -v "$_rc_var" '%s' 2
      printf -v "$_status_var" '%s' BLOCK
      return 0
      ;;
  esac
  xp_gate_status_escalate "$_status_var" "PASS"
  # Integer comparison after a decimal strip: the floor is an integer and a
  # fractional point does not change whether the floor was met.
  local _int=${_pct%%.*}
  if [ "$_int" -lt "$_floor" ]; then
    printf -v "$_rc_var" '%s' 1
    xp_gate_status_escalate "$_status_var" "BLOCK"
  else
    printf -v "$_rc_var" '%s' 0
  fi
  return 0
}

# Whether the push stage should skip the full suite.
#
#   $1 "true" when the push is documentation-only
#   $2 skip variable name   -> true/false
#   $3 reason variable name -> why
xp_gate_push_suite_selection() {
  local _doc_only="${1:-false}"
  local _skip_var="${2:?skip variable name required}"
  local _why_var="${3:?reason variable name required}"
  if [ "$_doc_only" = "true" ]; then
    printf -v "$_skip_var" '%s' true
    printf -v "$_why_var" '%s' "docs_only_push"
    return 0
  fi
  printf -v "$_skip_var" '%s' false
  printf -v "$_why_var" '%s' ""
  return 0
}

# Run the FULL suite with coverage and print the measured percentage.
#
# Prints nothing and returns 1 when the suite failed or produced no number: the
# caller must treat both as "not measured", never as "fine".
#
# This is the push-stage entry point; pre-push calls it by this exact name
# (AC-907-04 asserts the call site exists, because a helper nobody calls is how
# the coverage floor would silently stop being enforced).
# `xp_gate_without_git_context` lives in `lib/git-context.sh` so pre-commit can use
# it too (G-COMPILER runs the project's typecheck). Sourced lazily: pre-push already
# loads this file, and a missing optional helper must not break the push path.
if ! declare -F xp_gate_without_git_context >/dev/null 2>&1; then
  # shellcheck source=githooks/lib/git-context.sh
  [ -f "$(dirname "${BASH_SOURCE[0]}")/git-context.sh" ] \
    && source "$(dirname "${BASH_SOURCE[0]}")/git-context.sh"
fi


xp_gate_run_full_suite_with_coverage() {
  local _root="${1:-.}"
  local _out _rc
  # The repository's own runner first: a consumer with a `test:coverage` script
  # owns its own flags (xdist workers, memory ceilings), and overriding them from
  # here is how `pytest -n auto` exhausted the issue reporter's swap.
  if [ -f "$_root/package.json" ] && grep -q '"test:coverage"' "$_root/package.json" 2>/dev/null; then
    # #949: no git context. A test that runs `git init` or `git branch -D` must
    # act on its own fixture, never on the repository that invoked this hook.
    _out=$(cd "$_root" && xp_gate_without_git_context npm run --silent test:coverage 2>&1)
    _rc=$?
  elif [ -x "$_root/node_modules/.bin/vitest" ]; then
    _out=$(cd "$_root" && xp_gate_without_git_context ./node_modules/.bin/vitest run --coverage 2>&1)
    _rc=$?
  else
    # No JavaScript runner. A PHP / Python / Go / C# project reaches this branch.
    #
    # #957: this used to be `_out='' ; _rc=0` -- a recorded SUCCESS without running
    # anything -- and the helper then read a coverage artefact. Measured on a .NET 8
    # project with 251 xunit tests: a push with no artefact blocked on "coverage could
    # not be measured", and a push after running `dotnet test` by hand passed. The two
    # differed only in whether a file existed; whether the suite passed was never asked.
    #
    # The adapters have owned `run_coverage` for 17 languages all along. Call it.
    #
    # Two requirements meet here and both must hold:
    #
    #   #957  the SUITE has to run, or "the tests passed" is a claim nobody checked
    #   #907   a project whose toolkit writes an artefact still has to be READABLE
    #         (AC-907-10: a PHP repo that only produces cobertura.xml)
    #
    # So: run the adapter when one exists, and fall through to the artefact reader
    # either way. A failed suite still fails; a language with no adapter is kept as
    # "not run by us" so the artefact reader can still answer -- and if it cannot, the
    # caller fails closed exactly as before.
    _adapter_lang=$(xp_gate_detect_adapter_lang "$_root") || _adapter_lang=""
    if [ -n "$_adapter_lang" ]; then
      _out=$(xp_gate_run_adapter_suite "$_root" 2>&1)
      _rc=$?
      # A suite that RAN and FAILED is a failure -- pushing it would be the #957 defect
      # with the sign flipped.
      [ "$_rc" -eq 0 ] || { printf '%s\n' ""; return 1; }
    else
      _out=''
      _rc=0
    fi
  fi
  [ "$_rc" -eq 0 ] || { printf '%s\n' ""; return 1; }

  # Read the MACHINE-READABLE summary before scraping the human table.
  #
  # The first version of this helper parsed the printed table only. Measured
  # against a real run that wrote the JSON but printed no table (a runner wrapper,
  # a custom reporter, `--silent`): the helper returned an empty string, which the
  # verdict correctly treated as fail-closed and BLOCKED the push -- safe, but
  # with the reason "coverage % is below the floor", which names a measurement
  # that never happened. The JSON is the contract; the table is presentation.
  local _json
  for _json in "$_root/coverage/coverage-summary.json" "$_root/coverage/coverage-final.json"; do
    if [ -f "$_json" ]; then
      local _pct
      _pct=$(node -e '
        try {
          const s = require(process.argv[1])
          const total = s.total || s
          const lines = total.lines && total.lines.pct
          const stmts = total.statements && total.statements.pct
          const v = Number(lines !== undefined ? lines : stmts)
          if (Number.isFinite(v)) console.log(v)
        } catch { /* unreadable summary: fall through to the table */ }
      ' "$_json" 2>/dev/null)
      if [ -n "$_pct" ]; then
        printf '%s\n' "$_pct"
        return 0
      fi
    fi
  done

  # NON-JS PROJECTS (#907 AC7). The JS branches above serve JavaScript and
  # nothing else, so a PHP or Python consumer produced no number, failed closed, and
  # could not push at all -- while the projects that motivated this change are
  # exactly those (the issue reproduces on PHPUnit/PCOV and on pytest).
  #
  # Rather than teach this helper six toolchains, read the ARTEFACTS each adapter's
  # own `run_coverage` leaves behind. An adapter already owns "how to run the suite
  # with coverage"; duplicating that here is how the two drift.
  local _cov
  _cov=$(xp_gate_read_coverage_artefact "$_root")
  if [ -n "$_cov" ]; then
    printf '%s\n' "$_cov"
    return 0
  fi

  # Fall back to the printed table for runners that report only there.
  # No early `exit` in the action block (#774): under `set -o pipefail` an awk
  # that stops reading closes the pipe, the producer takes SIGPIPE, and the
  # pipeline's status becomes the signal instead of awk's. Reading to EOF and
  # printing once from END costs nothing here -- the output is a summary table.
  printf '%s\n' "$_out" | awk '
    /All files|^ *Total/ {
      for (i = 1; i <= NF; i++) if (!found && $i ~ /^[0-9]+(\.[0-9]+)?$/) { value = $i; found = 1 }
    }
    END { if (found) print value }
  '
  return 0
}

# Which language adapter, if any, owns this project's suite.
#
# Reads the config `init` / `detect-languages` writes, then falls back to the
# extensions of tracked files. Deliberately NOT `PROJECT_LANGS`: that is set by G-VERSION
# during pre-commit, and pre-push has no G-VERSION -- which is exactly why this helper
# existed in a JS-only form for so long.
#
# Prints the adapter name, or nothing when no adapter applies.
#
# @param $1 project root
xp_gate_detect_adapter_lang() {
  local _root="${1:-.}" _langs="" _ext
  if [ -f "$_root/.xp-gate-config.json" ] && command -v node >/dev/null 2>&1; then
    _langs=$(node -e "
      try {
        const c = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
        console.log(Object.keys(c.languages || {}).join(' '));
      } catch (e) { console.log(''); }
    " "$_root/.xp-gate-config.json" 2>/dev/null || echo "")
  fi
  if [ -z "$_langs" ]; then
    # Extension probe. Reads tracked files only, so a vendored tree cannot pick the
    # language for a repository that has no config yet.
    _ext=$(cd "$_root" && git ls-files 2>/dev/null | sed -E 's/.*\.([A-Za-z0-9]+)$/\1/' | sort -u || true)
    case " $(printf '%s' "$_ext" | tr '\n' ' ') " in
      *" cs "*) _langs="csharp" ;;
      *" go "*) _langs="go" ;;
      *" py "*) _langs="python" ;;
      *" java "*) _langs="java" ;;
      *" kt "*) _langs="kotlin" ;;
      *" php "*) _langs="php" ;;
      *" rs "*) _langs="rust" ;;
      *" swift "*) _langs="swift" ;;
      *" cpp "*) _langs="cpp" ;;
      *" rb "*) _langs="ruby" ;;
      *) _langs="" ;;
    esac
  fi
  local _candidate
  for _candidate in $_langs; do
    if [ -f "$(dirname "${BASH_SOURCE[0]}")/../adapters/${_candidate}.sh" ]; then
      printf '%s' "$_candidate"
      return 0
    fi
  done
  return 1
}

# Run this project's suite through its language adapter.
#
# Returns 0 when the adapter ran a suite that PASSED, non-zero otherwise. A language
# with no adapter returns 1: nobody ran the suite, and "nobody ran it" must not be
# recorded as a passing run (#957).
#
# @param $1 project root
xp_gate_run_adapter_suite() {
  local _root="${1:-.}" _lang _adapter
  _lang=$(xp_gate_detect_adapter_lang "$_root") || return 1
  [ -n "$_lang" ] || return 1
  _adapter="$(dirname "${BASH_SOURCE[0]}")/../adapters/${_lang}.sh"
  [ -f "$_adapter" ] || return 1
  (
    # #949: the adapter's suite may run `git init` in a fixture; it must act on that
    # fixture, never on the repository that invoked the hook.
    cd "$_root" || exit 1
    if declare -F xp_gate_without_git_context >/dev/null 2>&1; then
      xp_gate_without_git_context bash -c "source '$_adapter' 2>/dev/null; declare -F run_coverage >/dev/null && run_coverage" 2>&1
    else
      bash -c "source '$_adapter' 2>/dev/null; declare -F run_coverage >/dev/null && run_coverage" 2>&1
    fi
  )
}

# Read the coverage percentage from whatever artefact this project's toolchain
# writes, or print nothing when there is none.
#
# Prints a number (possibly fractional) or nothing. "Nothing" is a real answer: the
# caller must treat it as unmeasured and fail closed.
#
#   $1 project root
xp_gate_read_coverage_artefact() {
  local _root="${1:-.}"

  # 1. Cobertura XML (PHPUnit/PCOV, pytest-cov, coverage.py, gcovr, and the
  #    default `--coverage` format of several others). `line-rate` is a 0..1
  #    fraction per the Cobertura schema.
  #
  # #932: coverlet (.NET) writes to `TestResults/<guid>/coverage.cobertura.xml`,
  # one GUID-named directory per run, under the TEST project rather than the repo
  # root. None of the fixed paths above can reach it, so a .NET project measured at
  # 90.1% was reported as "coverage % below floor 80%" -- with the percentage
  # blank -- and blocked. The glob is UNQUOTED on purpose: the GUID is not known
  # in advance. `find` rather than shell globbing so `nullglob` settings in the
  # sourcing shell cannot change the answer.
  local _xml _coverlet
  _coverlet=$(find "$_root" -name 'coverage.cobertura.xml' -path '*TestResults*' \
      -not -path '*/node_modules/*' 2>/dev/null | head -1)
  for _xml in "$_root/coverage/cobertura.xml" "$_root/coverage.xml" "$_root/coverage/coverage.xml" "$_coverlet"; do
    [ -n "$_xml" ] || continue
    if [ -f "$_xml" ]; then
      local _rate
      _rate=$(sed -n 's/.*line-rate="\([0-9.]*\)".*/\1/p' "$_xml" | head -1)
      if [ -n "$_rate" ]; then
        # awk, not bc: bc is absent on many minimal images and a missing calculator
        # must not turn into a missing measurement.
        awk -v r="$_rate" 'BEGIN { printf "%.1f\n", r * 100 }'
        return 0
      fi
    fi
  done

  # 2. Clover XML (PHPUnit's other format): a top-level `line-rate` is not always
  #    present, so the project-level metrics element is preferred.
  local _clover
  for _clover in "$_root/coverage/clover.xml" "$_root/build/logs/clover.xml"; do
    if [ -f "$_clover" ]; then
      local _rate
      _rate=$(sed -n 's/.*<metrics[^>]*coveredstatements="\([0-9]*\)"[^>]*statements="\([0-9]*\)".*/\1 \2/p' "$_clover" | head -1)
      if [ -n "$_rate" ]; then
        # shellcheck disable=SC2086  # two integers split on purpose
        awk -v pair="$_rate" 'BEGIN { split(pair, a, " "); if (a[2] > 0) printf "%.1f\n", (a[1] / a[2]) * 100 }'
        return 0
      fi
    fi
  done

  # 3. LCOV (Python/JS/Rust/Go via various tools): LF/LH records.
  local _lcov
  for _lcov in "$_root/coverage/lcov.info" "$_root/lcov.info" "$_root/coverage/lcov-report/lcov.info"; do
    if [ -f "$_lcov" ]; then
      local _pair
      _pair=$(awk '/^LF:/{lf=$0} /^LH:/{lh=$0} END { if (lf && lh) { sub(/^LF:/,"",lf); sub(/^LH:/,"",lh); printf "%s %s\n", lh, lf } }' "$_lcov")
      if [ -n "$_pair" ]; then
        awk -v pair="$_pair" 'BEGIN { split(pair, a, " "); if (a[2] > 0) printf "%.1f\n", (a[1] / a[2]) * 100 }'
        return 0
      fi
    fi
  done

  # 4. Go: `coverage.out` in the go tool's own format.
  local _go
  for _go in "$_root/coverage.out" "$_root/coverage/coverage.out"; do
    if [ -f "$_go" ]; then
      if grep -q "^mode:" "$_go" 2>/dev/null; then
        awk 'BEGIN{t=0;c=0} !/^mode:/{ split($0, a, " "); split(a[3], b, ":"); t += $2 + 0; c += $2 * (b[2]+0) } END { if (t > 0) printf "%.1f\n", (c/t)*100 }' "$_go"
        return 0
      fi
    fi
  done

  return 0
}
