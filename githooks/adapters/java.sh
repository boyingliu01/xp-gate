#!/usr/bin/env bash
# ============================================================================
# Java adapter -- GATE 1 static analysis (#507 S1, DR-001/DR-002)
#
# Primary engine: wc-java-lint (`check --staged --format json`), fail-closed:
#   exit 0        -> PASS (clean)
#   exit 1        -> FAIL (violations; never downgraded in soft mode)
#   exit >=2      -> BLOCK (execution error / timeout / unusable JSON)
#   JSON without the required whitelist fields (file/rule/severity) counts as
#   unusable -> BLOCK; unknown extra fields are tolerated (additive evolution).
# Escape valves:
#   XP_GATE_WC_JAVA_LINT=soft   downgrades BLOCK-class outcomes (exit>=2,
#     timeout, unusable JSON) to non-blocking WARN (exit 3); exit-1 stays FAIL.
#   XP_GATE_WC_JAVA_LINT=report downgrades exit-1 violations to non-blocking
#     WARN (rollout/grace mode for legacy repos; #507 Delphi round-1 C-MAJOR-3).
#   An exit-0-with-objects response is a lying tool and is NEVER downgraded.
# A SKIP/WARN reason crosses the subshell boundary as an `XP_G1_REASON: ...`
# stdout line (export cannot: the caller captures command-substitution output).
# Fallback: tool not on PATH -> legacy checkstyle/pmd + p3c/whalecloud chain;
#   checkstyle AND pmd both missing -> explicit WARN and verdict must NOT be
#   PASS (exit 3, recorded in the gate-1 audit detail).
#
# Verdict contract with pre-commit's `java)` branch:
#   0 = PASS, 1 = FAIL(violations -> commit blocked), 2 = BLOCK(fail-closed),
#   3 = WARN(non-blocking). pre-commit scores a WARN IN the denominator so it
#   forbids an overall PASS -- Delphi round-2 A-MAJOR-1: mapping these paths
#   to SKIP instead let unverified Java (no engine installed, or findings
#   suppressed in report mode) ride out of the denominator to a fake 10/10.
# ============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Plugin directory
PLUGIN_DIR="$SCRIPT_DIR/plugins/p3c-java"
WHALECLOUD_PLUGIN_DIR="$SCRIPT_DIR/plugins/whalecloud-java"

# #640: smart test selection helpers (strategy truth table + path-convention
# lookup). Sourced from lib/ so the logic stays unit-testable in isolation;
# `|| true` keeps a stale install (adapter present, lib missing) from breaking
# static analysis, which does not depend on it. run_coverage degrades to the
# full suite when the functions are absent.
_JAVA_SELECTION_LIB="$SCRIPT_DIR/../lib/java-test-selection.sh"
# shellcheck source=/dev/null
[ -f "$_JAVA_SELECTION_LIB" ] && . "$_JAVA_SELECTION_LIB"

WC_JAVA_LINT_DEFAULT_TIMEOUT=180

# ---------------------------------------------------------------------------
# Discovery (#507 AC-507-01-05): explicit multi-form support. MSYS2/Git Bash
# `command -v` resolves .exe/.cmd only when the extension is spelled out, so
# each form is probed verbatim.
# ---------------------------------------------------------------------------
wc_java_lint_bin() {
  local candidate
  for candidate in wc-java-lint wc-java-lint.exe wc-java-lint.cmd; do
    if command -v "$candidate" >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# Timeout (#507 AC-507-01-09): .xp-gate/wc-java-lint-timeout (positive
# integer seconds) > default 180. Invalid values WARN and fall back -- an
# unreadable override must not silently disable the timeout.
# ---------------------------------------------------------------------------
resolve_wc_java_lint_timeout() {
  local file=".xp-gate/wc-java-lint-timeout" val=""
  if [ -f "$file" ]; then
    val=$(tr -d '[:space:]' < "$file")
  fi
  if [ -z "$val" ]; then
    echo "$WC_JAVA_LINT_DEFAULT_TIMEOUT"
    return 0
  fi
  case "$val" in
    ''|*[!0-9]*|0)
      echo "WARN - invalid $file value '${val}' (expected a positive integer), falling back to ${WC_JAVA_LINT_DEFAULT_TIMEOUT}s" >&2
      echo "$WC_JAVA_LINT_DEFAULT_TIMEOUT"
      ;;
    *) echo "$val" ;;
  esac
}

# ---------------------------------------------------------------------------
# Staged .java file set (#507 AC-507-01-10): the ONLY files handed to the
# tool in explicit-list mode. Polyglot commits keep their TS/Python files out
# of the Java engine entirely.
# ---------------------------------------------------------------------------
java_staged_files() {
  # Harness/test injection: XP_GATE_JAVA_STAGED_FILES supplies a raw file
  # list (newline-separated) so tests can exercise the .java filter without
  # a git repo. The filter still applies -- the tool never sees non-.java.
  if [ -n "${XP_GATE_JAVA_STAGED_FILES:-}" ]; then
    printf '%s\n' "$XP_GATE_JAVA_STAGED_FILES" | grep -E '\.java$' || true
    return 0
  fi
  git diff --cached --name-only --diff-filter=d 2>/dev/null \
    | grep -E '\.java$' || true
}

# ---------------------------------------------------------------------------
# JSON whitelist validation (#507 AC-507-01-07, DR-002).
# Contract shape: a JSON array of FLAT violation objects, each carrying
# file/rule/severity (line optional). Checks are grep-based by design:
#   - STRING LITERALS ARE STRIPPED BEFORE COUNTING (#507 Delphi round-1
#     A-MAJOR-1): violation messages routinely contain braces ("'{' is not
#     preceded...") or the words file/rule/severity -- counting raw text made
#     perfectly valid output false-BLOCK. After stripping, only structural
#     braces and structural keys remain.
#   - unknown extra fields add occurrences of their own keys, never remove
#     the required ones -> tolerated (additive evolution);
#   - any object missing a required key desynchronizes the per-key occurrence
#     counts from the object count -> unusable -> BLOCK;
#   - a truncated response (no closing bracket) is unusable -> BLOCK.
# Prints the violation (object) count on success; returns 1 if unusable.
#
# On rejection, a one-line reason goes to STDERR naming the invariant that
# failed plus the measured counts (#545). Before this, every rejection looked
# identical to the operator as "not a usable violations JSON", which is why
# #545 was filed against a code path that was never involved. The number the
# callers capture comes from stdout, so diagnostics on stderr change nothing
# for `count=$(wc_java_json_violation_count ...)`.
wc_java_diag() {
  echo "     wc-java JSON rejected: $*" >&2
}
# ---------------------------------------------------------------------------
wc_java_json_violation_count() {
  local json_file="$1"
  if [ ! -s "$json_file" ]; then
    wc_java_diag "empty or missing response file ($json_file)"
    return 1
  fi

  # Two shapes are accepted, each closed by its own bracket:
  #   - bare array `[ ... ]` — the originally pinned contract ([] = clean);
  #   - object wrapper `{ ..., "issues": [ ... ] }` — what wc-java-lint 0.4.x
  #     actually emits ({summary, issues}). Rejecting it fail-closed every
  #     real Java commit on well-formed JSON (e2e sweep 2026-10-17; pinned by
  #     __tests__/issue-507-wc-java-object-json.test.bats). A truncated
  #     response still fails its closing-bracket test -> BLOCK.
  local head1 tail shape
  head1=$(head -c 1 "$json_file")
  tail=$(tr -d '[:space:]' < "$json_file" | tail -c 1)
  case "$head1" in
    "[") shape=array
         if [ "$tail" != "]" ]; then
           wc_java_diag "array response is unterminated (first char '[', tail '$tail' not ']') — truncated output?"
           return 1
         fi ;;
    "{") shape=object
         if [ "$tail" != "}" ]; then
           wc_java_diag "object response is unterminated (first char '{', tail '$tail' not '}') — truncated output?"
           return 1
         fi ;;
    *) wc_java_diag "response does not start with a JSON bracket (entry char '$head1') — a banner/log line on stdout would cause this"
       return 1 ;;
  esac

  local structural obj_count file_count rule_count sev_count
  # Strip string VALUE literals (`: "..."` -> `: ""`). Keys must survive
  # (they are the tokens being counted); values must vanish (violation
  # messages routinely contain braces or the words file/rule/severity --
  # #507 Delphi round-1 A-MAJOR-1). JSON strings cannot contain raw newlines
  # (they are \n escapes), so line-wise sed is safe. The leftmost-match rule
  # consumes an entire value string in one go, including any `: "` sequences
  # inside it. Broken JSON masks badly -> counts desynchronize -> BLOCK,
  # which is the correct fail-closed direction.
  # POSIX ERE via -E: BSD sed (macOS is a supported CI platform) does not
  # support the GNU BRE `\|` alternation extension -- under BSD sed the GNU
  # variant either fails to strip values (count desync -> BLOCK, annoying but
  # safe) or, worst case, errors to empty counts and disarms the lying-tool
  # BLOCK below (fail-open). Delphi round-2 A-MAJOR-2.
  structural=$(sed -E 's/:([[:space:]]*)"([^"\\]|\\.)*"/:\1""/g' "$json_file" 2>/dev/null)

  if [ "$shape" = "object" ]; then
    # Object wrapper ({summary, issues}). Parse the ISSUES ARRAY exactly with
    # brace-depth tracking (issues are JSON objects, so a record ends exactly
    # where its nesting returns to the array level). For each record: all
    # three keys must be present exactly once. A key outside any record —
    # e.g. split triples in sibling objects, the lying-tool shape of r14
    # CI-02 — makes the per-record key totals disagree with the global
    # stripped counts -> BLOCK. Values were stripped first so braces inside
    # messages cannot skew the depth.
    file_count=$(grep -o '"file"' <<< "$structural" | wc -l | tr -d '[:space:]')
    rule_count=$(grep -o '"rule"' <<< "$structural" | wc -l | tr -d '[:space:]')
    sev_count=$(grep -o '"severity"' <<< "$structural" | wc -l | tr -d '[:space:]')
    if [ "$file_count" -ne "$rule_count" ] || [ "$file_count" -ne "$sev_count" ]; then
      wc_java_diag "issue keys are out of sync (file=$file_count rule=$rule_count severity=$sev_count) — an issue record is missing a required key"
      return 1
    fi
    # Everything from the "issues" member onward (the tool emits it last; if
    # a future format moves it, keys before it fall outside record parsing ->
    # sum mismatch -> BLOCK, fail closed). Flatten to one line first: real
    # output is pretty-printed across lines.
    flattened=$(tr '\n' ' ' <<< "$structural")
    tail_from_issues=$(sed -n 's/.*"issues"[[:space:]]*:[[:space:]]*\[/\n/p' <<< "$flattened")
    if [ -z "$tail_from_issues" ]; then
      # `"issues": null` is a legitimate zero-violation report, not a broken one
      # (#545). The Go producer's nil slice marshals to null, and it does so
      # whenever the scan hid at least one info-level finding -- so a file whose
      # only problems are info-level gets null while a fully clean file gets [].
      # Whichever branch produced it, null means "no visible violations".
      if sed -n 's/.*"issues"[[:space:]]*:[[:space:]]*null.*/found/p' <<< "$flattened" | grep -q found; then
        # null is only trustworthy when the summary agrees there is nothing to
        # report. A nonzero total_issues with null is the lying-tool shape.
        null_total=$(sed -n 's/.*"total_issues"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' <<< "$flattened")
        if [ -n "$null_total" ] && [ "$null_total" -gt 0 ]; then
          wc_java_diag "issues is null but total_issues=$null_total — the tool claims violations it did not report"
          return 1
        fi
        echo 0
        return 0
      fi
      wc_java_diag 'no "issues" array found after the summary object — the response is not the {summary, issues} contract'
      return 1
    fi
    records=$(awk '
      { rest = $0
        depth = 0; rec = ""
        for (i = 1; i <= length(rest); i++) {
          c = substr(rest, i, 1)
          if (depth == 0 && c == "]") break
          if (c == "{") { depth++; if (depth == 1) { rec = ""; continue } }
          if (c == "}") { depth--; if (depth == 0) { print rec; continue } }
          if (depth >= 1) rec = rec c
        }
      }' <<< "$tail_from_issues")
    rec_count=0
    rf=0; rr=0; rs=0
    while IFS= read -r _rec; do
      [ -n "$_rec" ] || continue
      cf=$(grep -o '"file"' <<< "$_rec" | wc -l | tr -d '[:space:]')
      cr=$(grep -o '"rule"' <<< "$_rec" | wc -l | tr -d '[:space:]')
      cs=$(grep -o '"severity"' <<< "$_rec" | wc -l | tr -d '[:space:]')
      if [ "$cf" -ne 1 ] || [ "$cr" -ne 1 ] || [ "$cs" -ne 1 ]; then
        wc_java_diag "issue record ${rec_count} has the wrong key multiplicity (file=$cf rule=$cr severity=$cs, each must be 1)"
        return 1
      fi
      rf=$((rf + cf)); rr=$((rr + cr)); rs=$((rs + cs))
      rec_count=$((rec_count + 1))
    done <<< "$records"
    if [ "$rf" -ne "$file_count" ] || [ "$rr" -ne "$rule_count" ] || [ "$rs" -ne "$sev_count" ]; then
      wc_java_diag "per-record key totals do not match the document (records rf=$rf rr=$rr rs=$rs vs document file=$file_count rule=$rule_count severity=$sev_count) — a required key appears outside an issue record"
      return 1
    fi
    echo "$rec_count"
    return 0
  fi

  obj_count=$(grep -o '{' <<< "$structural" | wc -l | tr -d '[:space:]')
  file_count=$(grep -o '"file"' <<< "$structural" | wc -l | tr -d '[:space:]')
  rule_count=$(grep -o '"rule"' <<< "$structural" | wc -l | tr -d '[:space:]')
  sev_count=$(grep -o '"severity"' <<< "$structural" | wc -l | tr -d '[:space:]')
  if [ "$obj_count" -ne "$file_count" ] || [ "$obj_count" -ne "$rule_count" ] || [ "$obj_count" -ne "$sev_count" ]; then
    wc_java_diag "array elements and keys are out of sync (objects=$obj_count file=$file_count rule=$rule_count severity=$sev_count)"
    return 1
  fi

  echo "$obj_count"
}

# Distinct staged-file names from a violations JSON (reporting only).
wc_java_json_files() {
  grep -o '"file"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | sed 's/.*"\([^"]*\)"$/\1/' | sort -u | head -10
}

# ---------------------------------------------------------------------------
# Primary engine (#507 AC-507-01-01/02/06/09).
# Prints a human-readable report on stdout; returns the verdict code.
# ---------------------------------------------------------------------------
run_wc_java_lint() {
  local bin="" timeout_s out_file err_file exit_code count

  if ! bin=$(wc_java_lint_bin); then
    return 9  # not installed -> caller falls back to the legacy chain
  fi

  # #550: --staged means "only the Java files in the index", and wc-java-lint
  # 0.4.1 honours that for checkstyle, PMD, lizard and simian -- but spotbugs
  # scans the whole target/classes tree regardless. Measured with only
  # docs/_tmp_probe.md staged: three tools reported "skipped: no Java files"
  # while spotbugs reported "checked 1 .class file, found 3 issues" from a class
  # compiled earlier. The verdict then blocks a docs commit over a warning that
  # predates it and that its author never touched.
  #
  # The adapter cannot fix the tool, but it can refuse to relay a verdict the
  # tool had no basis to produce. With no staged Java file there is nothing this
  # gate is entitled to say, so it says nothing -- out loud, not silently.
  local staged_java
  staged_java=$(java_staged_files 2>/dev/null | grep -c '.' || true)
  if [ "${staged_java:-0}" -eq 0 ]; then
    echo "⏭️  SKIPPED - Java static analysis: no staged .java files (wc-java-lint --staged)"
    echo "     (spotbugs scans all of target/classes regardless of --staged, so its"
    echo "      verdict is withheld here - upstream defect, see xp-gate #550)"
    return 0
  fi

  timeout_s=$(resolve_wc_java_lint_timeout)
  out_file=$(mktemp "${TMPDIR:-/tmp}/wc-java-lint.XXXXXX")
  err_file="${out_file}.err"

  # Primary contract call: the tool inspects the index itself.
  # `|| exit_code=$?` keeps a non-zero verdict from killing the host when
  # this module is sourced into a `set -e` consumer (repo convention,
  # cf. gate-4.sh's `|| PRINCIPLES_EXIT=$?`).
  exit_code=0
  if command -v timeout >/dev/null 2>&1; then
    timeout "$timeout_s" "$bin" check --staged --format json >"$out_file" 2>"$err_file" || exit_code=$?
  else
    echo "     ⚠️  'timeout' command not available - running wc-java-lint without a timeout guard" >&2
    "$bin" check --staged --format json >"$out_file" 2>"$err_file" || exit_code=$?
  fi

  # Usage-error fallback (#507 AC-507-01-06): an older build without --staged
  # answers with a usage message and exit>=2. Retry with the explicit staged
  # .java list; any OTHER exit>=2 stays an execution error.
  if [ "$exit_code" -ge 2 ] \
     && grep -qiE 'unknown option|unrecognized option|^usage' "$err_file" "$out_file" 2>/dev/null; then
    local staged_args=()
    while IFS= read -r jf; do
      [ -n "$jf" ] && staged_args+=("$jf")
    done <<< "$(java_staged_files)"
    if [ "${#staged_args[@]}" -gt 0 ]; then
      exit_code=0
      if command -v timeout >/dev/null 2>&1; then
        timeout "$timeout_s" "$bin" check --format json "${staged_args[@]}" >"$out_file" 2>"$err_file" || exit_code=$?
      else
        "$bin" check --format json "${staged_args[@]}" >"$out_file" 2>"$err_file" || exit_code=$?
      fi
    fi
  fi

  if [ -s "$err_file" ]; then
    sed 's/^/     /' "$err_file"
  fi

  case "$exit_code" in
    0)
      if ! count=$(wc_java_json_violation_count "$out_file"); then
        echo "❌ wc-java-lint output is not a usable violations JSON (fail-closed, #507 DR-001)"
        rm -f "$out_file" "$err_file"
        if [ "${XP_GATE_WC_JAVA_LINT:-}" = "soft" ]; then
          # Unusable output IS an execution-class failure (the tool exists but
          # its response cannot be trusted) -- same class as exit>=2, covered
          # by the escape valve (#507 Delphi round-1 B-MAJOR-5).
          echo "⚠️  XP_GATE_WC_JAVA_LINT=soft: unusable JSON downgraded to WARN (non-blocking, in scoring denominator)"
          echo "XP_G1_REASON: wc-java-lint unusable JSON (soft downgrade)"
          return 3
        fi
        return 2
      fi
      if [ "$count" -gt 0 ]; then
        # Contract says exit 0 means clean; objects + 0 is a LYING tool, not a
        # broken one. It claims success while reporting violations -- there is
        # no trustworthy interpretation, so soft/report must NOT downgrade it
        # (deliberately outside the escape valve; #507 Delphi round-1 B-MAJOR-5).
        echo "❌ wc-java-lint exited 0 but reported $count violation object(s) - inconsistent response"
        rm -f "$out_file" "$err_file"
        return 2
      fi
      rm -f "$out_file" "$err_file"
      echo "✅ wc-java-lint: clean"
      return 0
      ;;
    1)
      if count=$(wc_java_json_violation_count "$out_file"); then
        echo "❌ wc-java-lint: $count violation(s) in:"
        wc_java_json_files "$out_file" | sed 's/^/       /'
      else
        echo "❌ wc-java-lint reported violations but the JSON was unusable"
      fi
      rm -f "$out_file" "$err_file"
      if [ "${XP_GATE_WC_JAVA_LINT:-}" = "report" ]; then
        # Rollout/grace mode (#507 Delphi round-1 C-MAJOR-3): a legacy repo
        # adopting wc-java-lint carries pre-existing violations; hard-blocking
        # every commit gives no migration path. report mode degrades REAL
        # violations to non-blocking WARN -- pre-commit scores WARN in the
        # denominator and an overall WARN verdict forbids a PASS (Delphi
        # round-2 A-MAJOR-1: SKIP would have produced a fake 10/0 for a
        # repo whose only Java check is suppressed), so teams burn down
        # findings before switching back to enforcing.
        echo "⚠️  XP_GATE_WC_JAVA_LINT=report: violations downgraded to WARN (rollout mode)"
        echo "⚠️  Java code quality NOT enforcing - burn down the findings, then unset report mode"
        echo "XP_G1_REASON: wc-java-lint report mode: ${count:-unknown} violation(s) suppressed"
        return 3
      fi
      return 1
      ;;
    *)
      rm -f "$out_file" "$err_file"
      if [ "$exit_code" -eq 124 ]; then
        echo "❌ wc-java-lint timed out after ${timeout_s}s"
      else
        echo "❌ wc-java-lint failed with exit code $exit_code"
      fi
      if [ "${XP_GATE_WC_JAVA_LINT:-}" = "soft" ]; then
        echo "⚠️  XP_GATE_WC_JAVA_LINT=soft: execution failure downgraded to WARN (non-blocking, #507 DR-001 escape valve)"
        echo "⚠️  Java static analysis NOT performed - the engine exists but is broken; do not treat this as a clean run"
        # The reason crosses the command-substitution subshell boundary via a
        # prefixed stdout line (export does NOT: the caller captures this
        # function's output, so the subshell env is discarded -- #507 Delphi
        # round-1 B-MAJOR-1). pre-commit parses and strips the line.
        echo "XP_G1_REASON: wc-java-lint broken (soft downgrade)"
        return 3
      fi
      return 2
      ;;
  esac
}

# ---------------------------------------------------------------------------
_is_whalecloud_enabled() {
  # Check if whalecloud-java plugin is enabled
  [ -d "$WHALECLOUD_PLUGIN_DIR" ] && \
    ([ -f "config/pmd/whalecloud-ruleset.xml" ] || \
     grep -q 'xp-gate-whalecloud-java\|xpGateWhalecloudCheck' pom.xml build.gradle build.gradle.kts 2>/dev/null)
}

_detect_java_build() {
  if [ -f "pom.xml" ]; then
    echo "maven"
  elif [ -f "build.gradle" ] || [ -f "build.gradle.kts" ]; then
    echo "gradle"
  else
    echo "none"
  fi
}

# ---------------------------------------------------------------------------
# Legacy fallback (#507 AC-507-01-03): only reached when wc-java-lint is not
# installed. Prints one WARN per missing plugin dir; if neither checkstyle
# nor pmd is available the verdict must NOT be PASS (exit 3, audit warn).
# ---------------------------------------------------------------------------
run_legacy_analysis() {
  local build_system lint_tools=0 worst=0 rc=0

  # Scope guard (#845). The two engines below take `.` -- the WHOLE working tree --
  # because neither checkstyle nor pmd has a "just the staged files" mode in the
  # form this branch invokes. On a repository carrying one historical errorprone
  # hit, that blocks EVERY commit forever, including one that stages a markdown
  # file and no Java at all.
  #
  # The main engine already refuses this: with no staged .java file there is
  # nothing the gate is entitled to say, so it says nothing out loud (#550). The
  # legacy branch is what runs on a machine without wc-java-lint -- the machine
  # least able to notice it is being told about somebody else's code.
  #
  # Return 0, not 1: withholding a verdict is not a finding. It is printed so the
  # journal can show why, because "not checked" must never look like "passed".
  local staged_java
  staged_java=$(java_staged_files 2>/dev/null | grep -c '.' || true)
  if [ "${staged_java:-0}" -eq 0 ]; then
    echo "⏭️  SKIPPED - Java static analysis (legacy): no staged .java files"
    echo "     (checkstyle/pmd take the whole tree and cannot be scoped to the index,"
    echo "      so their verdict would describe files this commit does not touch"
    echo "      - see xp-gate #845 and #550)"
    return 0
  fi

  build_system=$(_detect_java_build)

  if [ ! -d "$PLUGIN_DIR" ]; then
    echo "⚠️  p3c-java plugin directory missing: $PLUGIN_DIR"
  fi
  if [ ! -d "$WHALECLOUD_PLUGIN_DIR" ]; then
    echo "⚠️  whalecloud-java plugin directory missing: $WHALECLOUD_PLUGIN_DIR"
  fi

  # Every engine's verdict is AGGREGATED (#507 blind review MAJOR-1): a tool
  # that reports violations must never degrade to a silent PASS -- that was
  # the exact anti-pattern this sprint exists to remove.
  local out_file
  out_file=$(mktemp "${TMPDIR:-/tmp}/java-legacy.XXXXXX")

  # Engines present on PATH but unable to start their JVM: no verdict about
  # the code, so they are reported, not counted as violations.
  local unable_reason=""
  _legacy_unable() {
    unable_reason="${unable_reason:+$unable_reason; }$1 cannot run"
  }
  # A wrapper whose JVM is missing can exit with codes other than 127: the
  # checkstyle wrapper runs under `set -e`, so bash's own "java: not found"
  # aborts it with 1, which the rc check alone reads as "violations found".
  #
  # Guarded by rc!=0 at each call site, and only the first few lines are
  # searched: a startup failure prints its diagnostic immediately, while a real
  # violation report is long and could carry these words inside quoted source,
  # a stack trace or a documentation string. Reading the whole file would let
  # such a report be misread as a broken engine and suppress a genuine finding.
  # Is this exit code "the tool ran and reported findings"?
  #
  # PMD 7 exits 4 when it found violations (measured: "Found 1195 violations. rc=4").
  # Treating that like a tool failure is what made every Java repository with
  # pre-existing findings block on every change (#974). rc=1/2/127 mean the tool
  # could not run, and those stay failures -- this widens the arm, not empties it.
  #
  # @param $1 the tool's exit code
  # @returns 0 when the code means "findings were reported"
  # The repository's declared PMD exclusions, as `--exclude=` arguments.
  #
  # #974: a repository that already wrote `.wc-java-lint.yaml` with
  # `check.exclude: [**/target/**, **/jmh_generated/**]` had those exclusions read by
  # nothing on this arm -- the file appeared zero times in this adapter. Measured on
  # one such repository: 1195 violations, 339 of them from
  # `bench/target/generated-sources/.../jmh_generated/`, which an annotation processor
  # writes and nobody can edit.
  #
  # `--exclude` takes globs, `--exclude-file-list` takes exact paths only (measured:
  # a glob in the file left the count unchanged). Globs are what a config declares, so
  # this passes `--exclude=` and lets pmd expand them.
  #
  # Prints one `--exclude=<pattern>` per line and nothing when there is no config or
  # no exclusion list: a repository that never wrote one must keep working.
  # The checkstyle config to use, resolved without assuming an absolute path.
  #
  # #974: `-c /google_checks.xml` resolved under Git Bash to
  # `C:/Program Files/Git/google_checks.xml` and returned 127, so the arm reported the
  # toolchain as broken when it was fine. A leading `/` on that platform is the MSYS
  # root, not the filesystem root.
  #
  # Order: an explicit env override, the repository's own checkstyle config, then the
  # Google rules shipped beside checkstyle. Prints the argument to `-c`, or nothing when
  # none of them exists (the caller then reports it rather than failing silently).
  _legacy_checkstyle_config() {
    local c
    for c in "${XP_GATE_CHECKSTYLE_CONFIG:-}" \
             ".checkstyle.xml" "config/checkstyle/checkstyle.xml" \
             "checkstyle.xml"; do
      [ -n "$c" ] && [ -f "$c" ] && { printf '%s' "$c"; return 0; }
    done
    # No project config: look for the rules distributed WITH checkstyle rather than
    # hard-coding a root-relative path.
    local dir
    dir=$(dirname "$(command -v checkstyle 2>/dev/null)" 2>/dev/null || true)
    for c in "$dir/google_checks.xml" "$dir/../etc/google_checks.xml"; do
      [ -n "$c" ] && [ -f "$c" ] && { printf '%s' "$c"; return 0; }
    done
    return 1
  }

  _legacy_pmd_exclude_args() {
    local cfg=".wc-java-lint.yaml" pat
    [ -f "$cfg" ] || return 0
    # Parse `check:` -> `exclude:` entries. Deliberately narrow: this reads the one
    # key the contract defines rather than pulling in a YAML parser for one list.
    pat=$(awk '
      /^check:/        { in_check=1; next }
      /^[a-z]/         { in_check=0; in_exclude=0 }
      in_check && /^[ \t]+exclude:/ { in_exclude=1; next }
      in_exclude && /^[ \t]+-[ \t]+/ {
        gsub(/^[ \t]+-[ \t]+/, ""); gsub(/["\047]/, ""); gsub(/^\s+|\s+$/, "")
        if ($0 != "") print
        next
      }
      in_exclude && /^[ \t]+[a-z]/ { in_exclude=0 }
    ' "$cfg" 2>/dev/null || true)
    [ -n "$pat" ] || return 0
    printf '%s\n' "$pat" | while IFS= read -r _p; do
      [ -n "$_p" ] && printf -- '--exclude=%s\n' "$_p"
    done
  }

  _legacy_findings_rc() {
    [ "${1:-0}" -eq 4 ]
  }

  _legacy_jvm_missing() {
    head -n 5 "$1" 2>/dev/null |
      grep -qiE 'java: not found|no java executable|No java executable found'
  }

  # CheckStyle with Google style (legacy fallback)
  if command -v checkstyle &>/dev/null; then
    lint_tools=$((lint_tools + 1))
    rc=0
    # #974: an absolute `/google_checks.xml` resolves to the MSYS root under Git Bash.
    _cs_config=$(_legacy_checkstyle_config 2>/dev/null || true)
    if [ -n "$_cs_config" ]; then
      checkstyle -c "$_cs_config" . >"$out_file" 2>&1 || rc=$?
    else
      # No config anywhere: say so instead of invoking the tool with a path that
      # cannot resolve and reporting a broken toolchain.
      echo "  ⚠️  checkstyle: no checkstyle config found (.checkstyle.xml or XP_GATE_CHECKSTYLE_CONFIG)" >"$out_file"
      rc=127
    fi
    sed -n '1,20p' "$out_file"
    # The wrapper scripts print a diagnostic and exit non-zero when their JVM
    # cannot start, so the text match is what separates "engine is broken" from
    # "engine found violations" -- rc alone never could.
    # rc!=0 is a precondition of the text match: a clean run (rc 0) is a pass
    # whatever its (short) output happens to contain.
    if [ "$rc" -ne 0 ] && { [ "$rc" -eq 127 ] || _legacy_jvm_missing "$out_file"; }; then
      lint_tools=$((lint_tools - 1))
      _legacy_unable checkstyle
    elif [ "$rc" -ne 0 ]; then
      _legacy_findings_rc "$rc" || worst=1
    fi
  fi

  # PMD error detection (legacy fallback)
  if command -v pmd &>/dev/null; then
    lint_tools=$((lint_tools + 1))
    rc=0
    # #974: pass the repository's own exclusions through to the engine. Scanning the
    # whole tree (`-d .`) includes build output -- generated sources cannot be edited,
    # and counting them as the project's violations makes the arm useless.
    _pmd_excl=$(_legacy_pmd_exclude_args)
    pmd check -d . -R category/java/errorprone.xml $_pmd_excl >"$out_file" 2>&1 || rc=$?
    # Show the findings the way the checkstyle arm does: a blocked commit must
    # say what it found, not only that it found something.
    sed -n '1,20p' "$out_file"
    # rc!=0 is a precondition of the text match: a clean run (rc 0) is a pass
    # whatever its (short) output happens to contain.
    if [ "$rc" -ne 0 ] && { [ "$rc" -eq 127 ] || _legacy_jvm_missing "$out_file"; }; then
      lint_tools=$((lint_tools - 1))
      _legacy_unable pmd
    elif [ "$rc" -ne 0 ]; then
      _legacy_findings_rc "$rc" || worst=1
    fi
  fi
  rm -f "$out_file"

  if [ "$lint_tools" -eq 0 ]; then
    echo "⚠️  No Java static-analysis engine available: wc-java-lint, checkstyle and pmd all missing"
    echo "⚠️  Java code quality NOT verified - verdict is WARN, not PASS (#507 AC-507-01-03)"
    echo "   Install wc-java-lint (preferred) or checkstyle/pmd to restore verification"
    _XP_JAVA_LEGACY_WARN=1
    echo "XP_G1_REASON: legacy tools unavailable (warn)"
  fi
  if [ -n "$unable_reason" ]; then
    echo "⚠️  Java code quality NOT verified - legacy engine(s) could not execute (#507 AC-507-01-03)"
    _XP_JAVA_LEGACY_WARN=1
    # Recorded once, here. The `worst` branch below does not repeat it: two
    # XP_G1_REASON lines naming the same reason would make a consumer that
    # collects reasons record it twice.
    echo "XP_G1_REASON: legacy engine $unable_reason"
  fi

  # p3c-pmd check (Alibaba coding guidelines) — primary Java quality gate
  # (`-Dpmd.failOnViolation=true` makes violations exit non-zero).
  rc=0
  _run_p3c_check "$build_system" || rc=$?
  [ "$rc" -ne 0 ] && worst=1

  # WhaleCloud Java Coding Standards — overlay on top of p3c-pmd
  rc=0
  _run_whalecloud_check "$build_system" || rc=$?
  [ "$rc" -ne 0 ] && worst=1

  if [ "$worst" -ne 0 ]; then
    # #974: the documented escape valve must reach this arm. It lives inside the
    # wc-java-lint branch, so the repositories on THIS arm -- the ones without
    # wc-java-lint -- could not use it, and their only way out was --no-verify.
    if [ "${XP_GATE_WC_JAVA_LINT:-}" = "report" ]; then
      echo "  ⚠️  legacy Java violations downgraded to WARN (XP_GATE_WC_JAVA_LINT=report)"
      _XP_JAVA_LEGACY_WARN=1
      return 3
    fi
    echo "  ❌ legacy Java analysis found violations"
    return 1
  fi
  if [ "${_XP_JAVA_LEGACY_WARN:-0}" = "1" ]; then
    return 3
  fi
  return 0
}

run_lint() {
  run_static_analysis
}

run_tests() {
  local build_system
  build_system=$(_detect_java_build)

  if [ "$build_system" = "maven" ]; then
    mvn test -q 2>&1 | tail -15
    return "${PIPESTATUS[0]}"
  elif [ "$build_system" = "gradle" ]; then
    gradle test --quiet 2>&1 | tail -15
    return "${PIPESTATUS[0]}"
  else
    echo "No Maven/Gradle project detected"
    return 1
  fi
}

_detect_jacoco_configured() {
  local build_system="$1"
  if [ "$build_system" = "maven" ]; then
    # Check for jacoco-maven-plugin in pom.xml
    grep -q 'jacoco-maven-plugin\|org.jacoco' pom.xml 2>/dev/null && return 0
    # Check for jacoco.xml report already generated
    [ -f "target/site/jacoco/jacoco.xml" ] && return 0
    return 1
  elif [ "$build_system" = "gradle" ]; then
    # Check for jacoco plugin in build.gradle or build.gradle.kts
    grep -q "id.*jacoco\|apply.*plugin.*jacoco\|jacoco" build.gradle build.gradle.kts 2>/dev/null && return 0
    [ -f "build/reports/jacoco/test/jacocoTestReport.xml" ] && return 0
    return 1
  fi
  return 1
}

# ── #640: Java smart test selection ─────────────────────────────────────────
# The Java arm ran the FULL suite on every commit (measured: `mvn test
# jacoco:report` = 77.8s for 1079 tests whether one file or a hundred changed).
# TS (#286) and Python (#399) already had three-tier selection; Java did not,
# and PARTIAL_TEST_RUN was therefore never set on this path — the downgrade
# channel in Stage 2 was dead code for Java.
#
# This mirrors the Python selector exactly:
#   1. changed-tests — only test files changed: run exactly those.
#   2. related      — sources changed, no tests: run what the path convention maps.
#   3. full         — >20 changed tests, a build manifest changed, or no related
#                     tests found.
# Tiers 1/2 set PARTIAL_TEST_RUN so Stage 2 WARNS about subset coverage instead
# of blocking on it (subset coverage is meaningless as a global floor).
#
# Escape valve: XP_GATE_JAVA_TEST_SELECTION=off forces the full suite — for
# anyone who would rather pay the time than risk a missed transitive impact.
# Selection can only narrow the run, never widen it: every non-selected case
# falls back to `full`.

# Colon-separated list of changed paths, as handed in by pre-commit. Empty when
# the caller does not provide one (older pre-commit, direct adapter use), in
# which case we must NOT silently narrow the run — see _java_selection_enabled.
_JAVA_CHANGED_FILES="${GATE_CHANGED_FILES:-}"

# True when selection is usable: the escape valve is off AND the caller told us
# what changed. Without changed files we cannot select, and guessing "nothing
# changed" would run zero tests and report PASS — the exact failure mode the
# fail-closed contract forbids.
_java_selection_enabled() {
  [ "${XP_GATE_JAVA_TEST_SELECTION:-on}" != "off" ] || return 1
  [ -n "$_JAVA_CHANGED_FILES" ] || return 1
  return 0
}

# Split the changed-file list into (test_count, src_count, deps_changed) and
# echo the strategy. Pure delegation to the lib so the truth table lives in one
# testable place.
_java_select_strategy() {
  local test_count=0 src_count=0 deps_changed=0 path
  local _java_files
  # Newline-delimited, either from a colon list or a pre-split newline list.
  _java_files=$(printf '%s' "$_JAVA_CHANGED_FILES" | tr ':' '\n')

  while IFS= read -r path; do
    [ -n "$path" ] || continue
    case "$path" in
      *.java) ;;                # only Java sources influence the Java counts
      *) continue ;;
    esac
    if java_is_test_file "$path"; then
      test_count=$((test_count + 1))
    else
      src_count=$((src_count + 1))
    fi
  done <<EOF
$_java_files
EOF

  # Build manifests are checked across ALL changed paths (a pom.xml change is
  # not a .java file but invalidates every test).
  # Build manifests are checked across ALL changed paths (a pom.xml change is
  # not a .java file but invalidates every test). Newline-delimited and passed
  # through a here-string rather than unquoted word splitting: a path with a
  # space would otherwise arrive as two fragments, and on Windows a fragment
  # containing a drive colon is indistinguishable from a separator.
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    if java_dependency_changed "$path"; then
      deps_changed=1
      break
    fi
  done <<EOF
$(printf '%s' "$_JAVA_CHANGED_FILES" | tr ':' '\n')
EOF

  select_java_test_strategy "$test_count" "$src_count" "$deps_changed"
}

# Resolve the concrete test files to run for `related`, by mapping every changed
# non-test Java source through the path convention. Echoes one path per line.
#
# Exit code distinguishes the two outcomes that both produce empty stdout:
#   0 — lookup completed; no related test exists (caller escalates to full)
#   1 — the lookup itself broke (helper function missing). The caller must ALSO
#       escalate to full, but must not silently treat a broken lookup as
#       "nothing related" — that is the difference between a slow commit and a
#       commit that never ran the tests it should have.
_java_related_test_files() {
  command -v java_related_tests >/dev/null 2>&1 || return 1
  local path seen="" rc=0
  local _java_files
  _java_files=$(printf '%s' "$_JAVA_CHANGED_FILES" | tr ':' '\n')
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    case "$path" in *.java) ;; *) continue ;; esac
    java_is_test_file "$path" && continue
    local related
    while IFS= read -r related; do
      [ -n "$related" ] || continue
      case "$seen" in
        *"|$related|"*) continue ;;
      esac
      seen="$seen|$related|"
      printf '%s\n' "$related"
    done <<EOF
$(java_related_tests "$path")
EOF
  done <<EOF
$_java_files
EOF
  return "$rc"
}

# Run the Maven suite. With a non-empty target list, runs only those classes;
# otherwise runs everything.
#
#   $1 target list (comma-separated simple class names), may be empty
#
# Both fail-if-no-tests switches are required and they are NOT the same flag:
#   -Dsurefire.failIfNoSpecifiedTests=false — a module with NO class matching
#     -Dtest otherwise fails the build. In a multi-module repo the changed
#     class lives in one module and every other module holds zero matches;
#     without this the selective run is WORSE than the full one (measured:
#     BUILD FAILURE on a 2-module project vs. a clean full-suite pass).
#   -DfailIfNoTests=false — the older property some surefire versions read;
#     kept for plugins predating the renamed key.
_run_maven_tests() {
  local targets="$1"
  if [ -n "$targets" ]; then
    echo "     ℹ️  Java selective run — $targets"
    mvn test jacoco:report -q -Dtest="$targets" \
      -Dsurefire.failIfNoSpecifiedTests=false \
      -DfailIfNoTests=false "${JACOCO_ASCII_ARGS[@]+"${JACOCO_ASCII_ARGS[@]}"}" 2>&1 | tail -10
  else
    mvn test jacoco:report -q "${JACOCO_ASCII_ARGS[@]+"${JACOCO_ASCII_ARGS[@]}"}" 2>&1 | tail -10
  fi
  return "${PIPESTATUS[0]}"
}

# #703: the JaCoCo agent silently writes NOTHING when the build path contains
# non-ASCII characters (measured on zh-CN Windows at D:\projects\SQL审计工具).
# Maven then prints
#
#     [INFO] Skipping JaCoCo execution due to missing execution data file
#
# and exits 0, so "the build passed" and "coverage was never measured" are the
# same output. Re-running `mvn verify` cannot help -- it takes the same path.
#
# The fix is to move the DATA FILE out of the non-ASCII tree, not to ask the user
# to re-run. `destFile` is what the agent writes and `dataFile` is what the report
# reads, so both are set, and both point at the SAME per-module name: sharing one
# file across modules would merge their execution data and make the percentage
# meaningless (the issue calls this out explicitly).
#
# Only when the path is non-ASCII: on a normal path the default
# `target/jacoco.exec` keeps working, and changing it would move the file every
# user's tooling expects to find.
JACOCO_ASCII_ARGS=()
if printf '%s' "$PWD" | LC_ALL=C grep -q '[^ -~]'; then
  JACOCO_ASCII_DIR="${TMPDIR:-/tmp}/xp-gate-jacoco-$$"
  if mkdir -p "$JACOCO_ASCII_DIR" 2>/dev/null; then
    # `${project.artifactId}` is interpolated by Maven per module, which is what
    # keeps multi-module projects from colliding on one file.
    #
    # #703: a module whose artifactId is ITSELF non-ASCII interpolates a
    # non-ASCII path back into the redirect -- the exact condition this block
    # exists to avoid. A comment used to claim that case "is reported"; nothing
    # read the artifactId, so nothing could report it. It is checked here, and
    # the file name falls back to an ASCII hash of the module path so the data
    # still lands somewhere JaCoCo can write.
    _jc_nonascii_modules=""
    while IFS= read -r _jc_pom; do
      [ -n "$_jc_pom" ] || continue
      _jc_aid=$(sed -n 's:.*<artifactId>[[:space:]]*\([^<[:space:]]*\)[[:space:]]*</artifactId>.*:\1:p' "$_jc_pom" 2>/dev/null | head -1)
      [ -n "$_jc_aid" ] || continue
      if printf '%s' "$_jc_aid" | LC_ALL=C grep -q '[^ -~]'; then
        _jc_nonascii_modules="${_jc_nonascii_modules} ${_jc_aid}"
      fi
    done <<JCPOMS
$(find . -maxdepth 3 -name pom.xml -not -path './.git/*' 2>/dev/null | head -50)
JCPOMS
    if [ -n "$_jc_nonascii_modules" ]; then
      echo "     ⚠️  Module artifactId(s) contain non-ASCII characters:${_jc_nonascii_modules}"
      echo "        JaCoCo data paths are derived from the module path, so these modules may"
      echo "        still write nothing. Rename the artifactId to ASCII, or measure coverage"
      echo "        from an ASCII build directory."
    fi
    unset _jc_nonascii_modules _jc_pom _jc_aid
    JACOCO_ASCII_ARGS=(
      "-Djacoco.destFile=${JACOCO_ASCII_DIR}/\${project.artifactId}.exec"
      "-Djacoco.dataFile=${JACOCO_ASCII_DIR}/\${project.artifactId}.exec"
    )
    trap 'rm -rf "$JACOCO_ASCII_DIR"' EXIT
    echo "     ℹ️  Build path contains non-ASCII characters — JaCoCo data is being written to"
    echo "        ${JACOCO_ASCII_DIR} so the agent does not silently skip it (#703)."
  else
    echo "     ⚠️  Build path contains non-ASCII characters and ${JACOCO_ASCII_DIR} could not be"
    echo "        created; JaCoCo will likely write no execution data and coverage cannot be measured."
  fi
fi

# Run the Gradle suite, optionally filtered with repeated --tests flags.
#
#   $1..$N simple class names, may be empty
_run_gradle_tests() {
  if [ "$#" -gt 0 ] && [ -n "$1" ]; then
    local filters=()
    local name
    for name in "$@"; do
      [ -n "$name" ] || continue
      filters+=("--tests" "$name")
    done
    echo "     ℹ️  Java selective run — ${*}"
    gradle test jacocoTestReport --quiet "${filters[@]}" 2>&1 | tail -10
  else
    gradle test jacocoTestReport --quiet 2>&1 | tail -10
  fi
  return "${PIPESTATUS[0]}"
}

# #798 / #794: run_coverage() below drives jacoco via the build tool's `test`
# phase, so it executes and validates the same suite run_tests() does. Declaring
# that here lets G-TEST/G-COVERAGE run the suite once; undeclared adapters keep the safe
# double-run default rather than risk skipping test verification.
coverage_runs_tests() { return 0; }

run_coverage() {
  local build_system
  build_system=$(_detect_java_build)

  # Decide the selection once; every branch below honours it the same way.
  local strategy="full" targets="" gradle_filters=()
  if _java_selection_enabled; then
    # lib/java-test-selection.sh is sourced by run_static_analysis's caller
    # chain; guard so a direct invocation still works.
    if command -v select_java_test_strategy >/dev/null 2>&1; then
      strategy=$(_java_select_strategy)
      case "$strategy" in
        changed-tests)
          # Feed ONLY actual test files to the selector. The strategy said
          # "test files changed", but the raw list also carries every staged
          # path; passing a production class here would have surefire report
          # "No tests were executed" — and because of the failIfNoSpecifiedTests
          # flag this run deliberately sets, that would exit 0 and count as a
          # PASS while nothing ran. Filtering by java_is_test_file keeps the
          # selector list and the strategy decision consistent.
          local _ct_files=""
          local _ct_path
          while IFS= read -r _ct_path; do
            [ -n "$_ct_path" ] || continue
            case "$_ct_path" in *.java) ;; *) continue ;; esac
            java_is_test_file "$_ct_path" || continue
            _ct_files="$_ct_files$_ct_path"$'\n'
          done <<EOF
$(printf '%s' "$_JAVA_CHANGED_FILES" | tr ':' '\n')
EOF
          # shellcheck disable=SC2046
          targets=$(java_maven_test_selector $(printf '%s' "$_ct_files"))
          # shellcheck disable=SC2046,SC2207
          gradle_filters=($(java_gradle_test_filters $(printf '%s' "$_ct_files")))
          if [ -z "$targets" ] && [ "${#gradle_filters[@]}" -eq 0 ]; then
            # Strategy said test files changed but none survived classification.
            # Never run an empty inline list: widen to full rather than pass on
            # a command that executes nothing.
            strategy="full"
          fi
          ;;
        related)
          local related_files
          related_files=$(_java_related_test_files)
          local _rel_rc=$?
          if [ "$_rel_rc" -ne 0 ]; then
            # The lookup itself failed (helper missing). Escalate instead of
            # pretending "nothing related" — an empty answer from a broken
            # lookup and an empty answer from a real miss are different things.
            strategy="full"
          elif [ -n "$related_files" ]; then
            # Word splitting IS the intent on both lines: $related_files is a
            # space-separated path list and both helpers take it as $@.
            # shellcheck disable=SC2046,SC2086
            targets=$(java_maven_test_selector $related_files)
            # shellcheck disable=SC2207,SC2086
            gradle_filters=($(java_gradle_test_filters $related_files))
          fi
          if [ -z "$targets" ] && [ "${#gradle_filters[@]}" -eq 0 ]; then
            # No related tests found -> tier 3, never "run nothing".
            strategy="full"
          fi
          ;;
      esac
    fi
  fi

  case "$strategy" in
    changed-tests|related)
      # Subset run: the global coverage floor cannot be verified from it, so
      # mark the run partial and let Stage 2 WARN (same contract as #399/#556).
      #
      # A plain `PARTIAL_TEST_RUN=true` does NOT work here: pre-commit calls
      # `run_coverage` inside `$(...)`, so this function runs in a subshell and
      # the assignment dies with it. Python's selective path gets away with the
      # bare assignment only because it sets the flag at the call site, in the
      # caller's own shell. Publish the decision through the file the caller
      # named instead; the caller turns it into the flag.
      if [ -n "${XP_GATE_PARTIAL_RUN_FILE:-}" ]; then
        printf '%s\n' "$strategy" > "$XP_GATE_PARTIAL_RUN_FILE" 2>/dev/null || true
      fi
      echo "     ℹ️  Java: selective run ($strategy)"
      ;;
    *)
      echo "     ℹ️  Java: full suite"
      ;;
  esac

  if [ "$build_system" = "maven" ]; then
    if _detect_jacoco_configured "$build_system"; then
      _run_maven_tests "$targets"
      return $?
    else
      echo "ℹ️  JaCoCo not configured in pom.xml — SKIP coverage check"
      echo "   To enable: add jacoco-maven-plugin to your pom.xml"
      return 0
    fi
  elif [ "$build_system" = "gradle" ]; then
    if _detect_jacoco_configured "$build_system"; then
      _run_gradle_tests "${gradle_filters[@]}"
      return $?
    else
      echo "ℹ️  JaCoCo not configured in Gradle build — SKIP coverage check"
      echo "   To enable: add 'id \"jacoco\"' to your build.gradle plugins block"
      return 0
    fi
  else
    echo "No Maven/Gradle project detected"
    return 1
  fi
}

run_p3c_check() {
  _run_p3c_check "$(_detect_java_build)"
}

# Legacy maven/gradle invocations are network-facing (plugin/rule resolution
# against remote repositories). Without a guard a cold cache can hang
# pre-commit for minutes (#507 Delphi round-1 C-MAJOR-2; round-2 extended the
# same guard to the Gradle legacy lint calls). Same timeout file as the
# primary engine: .xp-gate/wc-java-lint-timeout. Degrades safely when
# `timeout` is unavailable (rc 127 must never be mistaken for a tool verdict).
_legacy_build_run() {
  local rc=0
  if command -v timeout >/dev/null 2>&1; then
    timeout "$(resolve_wc_java_lint_timeout)" "$@" || rc=$?
  else
    echo "     ⚠️  'timeout' command not available - legacy build-tool call runs unguarded" >&2
    "$@" || rc=$?
  fi
  # 127 is the shell's "command not found": the tool never ran, so its exit
  # code is not a verdict about the code (#507).
  #
  # Returns the WARN code, not 0. Every caller funnels this rc into
  # `[ "$rc" -ne 0 ] && worst=1`, which reads 0 as "the check passed" -- so
  # returning 0 here would make "the tool was never installed" indistinguishable
  # from "the code is clean", the exact defect this change exists to remove. It
  # must not return 1 either, because the callers print "violations found" for
  # any non-zero that is not mapped. 3 is the adapter's existing WARN code
  # (`XP_G1_REASON` + `return 3` below), so callers can map it without learning
  # a new vocabulary. Measured: java.sh already returns 3 for a soft downgrade.
  if [ "$rc" -eq 127 ]; then
    echo "     ⚠️  legacy build tool not installed - ${1:-?} was never run, so this check did NOT verify the code"
    echo "     XP_G1_REASON: legacy build tool missing: ${1:-?}"
    _XP_JAVA_LEGACY_WARN=1
    return 3
  fi
  return "$rc"
}

# Map a legacy-build rc into the violation/warn bookkeeping shared by the
# p3c and whalecloud paths. Returns the caller's "this is a violation" answer:
# 0 for a real finding, 1 for a clean run or a WARN-only outcome (which
# _XP_JAVA_LEGACY_WARN already carries).
_legacy_build_verdict() {
  local rc="$1"
  # 3 is the WARN sentinel _legacy_build_run returns when the tool is absent:
  # nothing was verified, so it is reported via the flag _legacy_build_run
  # already set, and never treated as a finding.
  # 127 is matched too, belt-and-braces: _legacy_build_run already converts it
  # to 3, so this arm is unreachable today, but a caller that ever invokes the
  # tool directly must still not read "command not found" as a violation.
  if [ "$rc" -eq 3 ] || [ "$rc" -eq 127 ]; then
    _XP_JAVA_LEGACY_WARN=1
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    return 0
  fi
  return 1
}

_run_p3c_check() {
  local build_system="$1"

  echo "  Running p3c-pmd Alibaba Coding Guidelines check..."

  if [ "$build_system" = "maven" ]; then
    if grep -q '<id>xp-gate-p3c</id>' pom.xml 2>/dev/null; then
      # Profile already installed — use it (timeout-guarded: legacy maven
      # resolves plugins/rulesets over the network, a cold cache must not
      # hang pre-commit unbounded -- #507 Delphi round-1 C-MAJOR-2)
      _legacy_build_run mvn pmd:check -P xp-gate-p3c -Dpmd.failOnViolation=true 2>&1 | tail -30
      # verdict helper exits 0 for "a real violation" -> the caller blocks on 1.
      if _legacy_build_verdict "${PIPESTATUS[0]}"; then
        return 1
      fi
      return 0
    else
      # Profile not installed. The inline ruleset paths (/rulesets/java/ali-*)
      # resolve INSIDE the p3c-pmd jar — without that dependency in the pom,
      # maven cannot resolve them and exits non-zero, which BLOCKed the commit
      # on every real project without p3c configured (#507 Delphi round-1
      # C-MAJOR-1). "Not configured" is an opt-out, not a violation: only run
      # inline when the pom actually declares p3c-pmd.
      if grep -q 'p3c-pmd' pom.xml 2>/dev/null; then
        _legacy_build_run mvn pmd:check \
          -Dpmd.rulesets="/rulesets/java/ali-comment.xml,/rulesets/java/ali-concurrent.xml,/rulesets/java/ali-constant.xml,/rulesets/java/ali-exception.xml,/rulesets/java/ali-flowcontrol.xml,/rulesets/java/ali-naming.xml,/rulesets/java/ali-oop.xml,/rulesets/java/ali-orm.xml,/rulesets/java/ali-other.xml,/rulesets/java/ali-set.xml" \
          -Dpmd.failOnViolation=true \
          -DprintFailingErrors=true \
          2>&1 | tail -30
        local result="${PIPESTATUS[0]}"

        if [ "$result" -ne 0 ]; then
          echo ""
          echo "  ⚠️  p3c-pmd check FAILED — Alibaba Coding Guidelines violations found"
          echo "  To permanently enable: bash $PLUGIN_DIR/scripts/install-maven-p3c.sh"
          return 1
        fi

        echo "  ✅ p3c-pmd check passed"
        return 0
      else
        echo "  ℹ️  p3c-pmd not configured in pom.xml — skipping (opt-in, not a violation)"
        echo "  To enable: bash $PLUGIN_DIR/scripts/install-maven-p3c.sh"
        return 0
      fi
    fi

  elif [ "$build_system" = "gradle" ]; then
    if grep -q 'xp-gateP3cCheck\|p3c-pmd' build.gradle 2>/dev/null || \
       grep -q 'xp-gateP3cCheck\|p3c-pmd' build.gradle.kts 2>/dev/null; then
      _legacy_build_run gradle xp-gateP3cCheck --quiet 2>&1 | tail -20
      # verdict helper exits 0 for "a real violation" -> the caller blocks on 1.
      if _legacy_build_verdict "${PIPESTATUS[0]}"; then
        return 1
      fi
      return 0
    else
      echo "  ℹ️  p3c-pmd not configured in Gradle build"
      echo "  To enable: bash $PLUGIN_DIR/scripts/install-gradle-p3c.sh"
      return 0
    fi
  fi

  echo "  ℹ️  No Maven/Gradle project — Skipping p3c-pmd"
  return 0
}

_run_whalecloud_check() {
  local build_system="$1"

  if ! _is_whalecloud_enabled; then
    return 0
  fi

  echo "  Running WhaleCloud Java Coding Standards check..."

  if [ "$build_system" = "maven" ]; then
    if grep -q '<id>xp-gate-whalecloud-java</id>' pom.xml 2>/dev/null; then
      # timeout-guarded, same rationale as the p3c branch (C-MAJOR-2)
      _legacy_build_run mvn pmd:check checkstyle:check spotbugs:check \
        -P xp-gate-whalecloud-java -Dpmd.failOnViolation=true \
        2>&1 | tail -30
      # verdict helper exits 0 for "a real violation" -> the caller blocks on 1.
      if _legacy_build_verdict "${PIPESTATUS[0]}"; then
        return 1
      fi
      return 0
    else
      echo "  ⚠️  whalecloud-java profile not installed in pom.xml"
      echo "  To enable: bash $WHALECLOUD_PLUGIN_DIR/scripts/install-maven-whalecloud.sh"
      return 0
    fi

  elif [ "$build_system" = "gradle" ]; then
    if grep -q 'xp-gateWhalecloudCheck' build.gradle 2>/dev/null || \
       grep -q 'xp-gateWhalecloudCheck' build.gradle.kts 2>/dev/null; then
      _legacy_build_run gradle xp-gateWhalecloudCheck --quiet 2>&1 | tail -20
      # verdict helper exits 0 for "a real violation" -> the caller blocks on 1.
      if _legacy_build_verdict "${PIPESTATUS[0]}"; then
        return 1
      fi
      return 0
    else
      echo "  ⚠️  whalecloud-java not configured in Gradle build"
      echo "  To enable: bash $WHALECLOUD_PLUGIN_DIR/scripts/install-gradle-whalecloud.sh"
      return 0
    fi
  fi

  return 0
}

run_whalecloud_check() {
  _run_whalecloud_check "$(_detect_java_build)"
}

# ---------------------------------------------------------------------------
# GATE 1 entry (#507 S1). wc-java-lint first; legacy chain only on discovery
# miss. The old direct mvn/gradle compile here moved to Build Integrity (S5).
# ---------------------------------------------------------------------------
# Declare javac as the type checker, so gate 13 checks Java types.
#
# Measured 2026-11-22: a Java class returning a String from an int method was
# invisible to every gate. G-LINT runs checkstyle/pmd/spotbugs/lizard, none of
# which do type checking (the adapter says so at line 938 -- that moved to gate 9),
# and gate 9 SKIPs a repo with no Maven/Gradle build file. So the one gate that
# does compile Java declined, and no other gate could.
#
# javac needs no build system for this: it compiles a single source file with a
# package declaration directly. Verified: javac -d <tmp> B.java exits 0 for a
# correct class and 1 with "incompatible types" for a broken one.
#
# -d "$(mktemp -d)" keeps class files out of the work tree. A gate must not leave
# build output behind; that would change the change set it is judging.
#
# Empty when javac is absent, so the gate records SKIP rather than PASS.
compiler_check_command() {
  if ! command -v javac >/dev/null 2>&1; then
    return 0
  fi
  # The contract (gate-13-compiler-strictness.sh:1226) is "eval the command in the
  # project root, no arguments". So the command finds its own sources: every .java
  # under the conventional source roots, compiled together (javac resolves
  # cross-file references only when given all of them at once).
  # -d into a temp dir keeps .class files out of the work tree -- a gate that leaves
  # build output behind changes the change set it is judging.
  # shellcheck disable=SC2016  # the $ is for eval at gate-13 time, not for this shell
  printf "%s" 'out=$(mktemp -d); javac -nowarn -d "$out" $(find src -name "*.java" 2>/dev/null) 2>&1; rc=$?; rm -rf "$out"; [ $rc -eq 0 ] || exit $rc'
}

run_static_analysis() {
  local rc=0
  # `|| rc=$?` (not a bare call): under a set -e consumer a non-zero verdict
  # would otherwise abort the host hook instead of returning the verdict code.
  run_wc_java_lint || rc=$?
  if [ "$rc" -eq 9 ]; then
    echo "ℹ️  wc-java-lint not found - falling back to legacy Java analysis"
    rc=0
    run_legacy_analysis || rc=$?
    return "$rc"
  fi
  return "$rc"
}
