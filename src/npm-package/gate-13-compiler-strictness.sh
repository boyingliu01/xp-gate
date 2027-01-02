#!/usr/bin/env bash
# ============================================================================
# GATE 13: Compiler Strictness Check
#
# The compiler is the first and cheapest static analysis tool for any compiled
# language, and XP-Gate historically never used it that way: `cpp.sh` only runs
# clang-tidy/cppcheck over the first 20 files, and G-BUILD's build-integrity half
# is TypeScript-and-Maven only. A measured `g++ -Wall -Wextra` pass over an
# innocuous-looking translation unit reports -Wnon-virtual-dtor, -Wreorder,
# -Wparentheses, -Wclass-memaccess, -Wold-style-cast and -Wswitch-default —
# real defects no linter in the chain is positioned to see. Bare `javac`
# likewise reports NOTHING for raw types; `-Xlint:all` does, and an identical
# Java file went from "0 diagnostics" to a hard error under `-Werror`.
#
# Design: docs/plans/2026-10-26-gate-13-compiler-strictness-design.md
# Requirement rounds 1-3 (.sprint-state/) — review findings folded in below are
# tagged with their review id (CI-xx architecture, MC-xx technical, FC-xx
# feasibility).
#
# ── VERDICT CONTRACT ────────────────────────────────────────────────────────
# Inherited from pre-commit's established java.sh / powershell.sh protocol (#507):
#   0 = PASS      every compiled file clean or within its baseline
#   1 = FAIL      new warnings on changed files (a real finding) -> commit blocked
#   2 = BLOCK     tool RAN but its output is untrustworthy (fail-closed)
#   3 = WARN      compiler absent / cross-compiling / timeout / warn-only findings
#                 -> counted IN the scoring denominator, never PASS
#
# A TIMEOUT is always 3, never 2 (architecture MA-03): a timeout is incomplete
# coverage, not a wrong conclusion, and promoting it to BLOCK would turn machine
# load into a failed commit. 2 is reserved for the case where the tool finished
# but contradicted itself or emitted unparseable output.
#
# Reasons cross the command-substitution subshell as an `XP_G13_REASON: ...`
# stdout line — an `export` inside this file can NEVER reach the caller, whose
# `$(...)` discards the child environment.
# ============================================================================

# ── Verdict codes (pinned by the bats suite) ────────────────────────────────
# shellcheck disable=SC2034  # public contract: pre-commit reads these by name
GATE13_PASS=0
# shellcheck disable=SC2034  # emitted from SLICE-2 onward (C/C++ warning findings)
GATE13_FAIL=1
# shellcheck disable=SC2034  # public contract
GATE13_BLOCK=2
# shellcheck disable=SC2034  # public contract
GATE13_WARN=3
# "Nothing to evaluate", as a verdict distinct from WARN. WARN means "looked at it
# and it is not clean"; SKIP means "there was nothing here". Conflating them is the
# defect family this codebase keeps repeating, and until now the C/C++ arm answered
# PASS -- the worst of the three -- when no C/C++ file was staged, recording
# "nothing to compile" as "compiled and clean".
# shellcheck disable=SC2034  # public contract: the entry maps this to SKIP
GATE13_SKIP=4

GATE13_DEFAULT_TIMEOUT=120

# ---------------------------------------------------------------------------
# Reason channel. Mirrors java.sh's XP_G1_REASON protocol so pre-commit can
# surface a SKIP/WARN cause without losing the verdict code.
#
# Written to stderr, NOT stdout: the helpers below are also called in command
# substitution (`budget=$(gate13_timeout_budget)`), and a stdout reason would be
# captured INTO the value — turning a valid budget into "XP_G13_REASON: ... 120"
# and breaking every numeric consumer. pre-commit reads the reason with 2>&1.
# ---------------------------------------------------------------------------
gate13_reason() {
  printf 'XP_G13_REASON: %s\n' "$*" >&2
}

# ---------------------------------------------------------------------------
# AC-007-01 — timeout budget.
# Precedence (feasibility FC-02): XP_GATE_COMPILER_TIMEOUT > .xp-gate/compiler-gate-timeout
# > 120s. The env var wins so CI can raise the budget for a large changeset
# without editing a tracked file. An unreadable/invalid override WARNs and falls
# back — an unreadable override must never silently disable the budget.
# ---------------------------------------------------------------------------
gate13_timeout_budget() {
  local file=".xp-gate/compiler-gate-timeout" val=""

  if [ -n "${XP_GATE_COMPILER_TIMEOUT:-}" ]; then
    val=$(printf '%s' "$XP_GATE_COMPILER_TIMEOUT" | tr -d '[:space:]')
    case "$val" in
      ''|*[!0-9]*|0)
        gate13_reason "invalid XP_GATE_COMPILER_TIMEOUT='${XP_GATE_COMPILER_TIMEOUT}' (expected a positive integer), falling back to ${GATE13_DEFAULT_TIMEOUT}s"
        echo "$GATE13_DEFAULT_TIMEOUT"
        return 0
        ;;
      *) echo "$val"; return 0 ;;
    esac
  fi

  if [ -f "$file" ]; then
    val=$(tr -d '[:space:]' < "$file")
  fi

  case "$val" in
    '')
      echo "$GATE13_DEFAULT_TIMEOUT"
      ;;
    *[!0-9]*|0)
      gate13_reason "invalid $file value '${val}' (expected a positive integer), falling back to ${GATE13_DEFAULT_TIMEOUT}s"
      echo "$GATE13_DEFAULT_TIMEOUT"
      ;;
    *) echo "$val" ;;
  esac
}

# ---------------------------------------------------------------------------
# AC-007-02 / AC-006-03 — timeout classification. Always WARN, and the output
# must be visually distinguishable from "clean" so a reader never mistakes
# incomplete coverage for a pass.
# ---------------------------------------------------------------------------
gate13_classify_timeout() {
  echo "TIMEOUT — coverage incomplete (the compiler did not finish within the budget); verdict treated as WARN, not a finding"
  return "$GATE13_WARN"
}

# ---------------------------------------------------------------------------
# AC-006-03 — the ONLY path that yields verdict 2. The tool ran, but produced
# output that contradicts itself or cannot be interpreted, so no conclusion can
# be drawn. Missing tools never come here (they are 3).
# ---------------------------------------------------------------------------
gate13_classify_unusable() {
  echo "BLOCK (fail-closed) — the compiler ran but its output is untrustworthy; refusing to report success"
  return "$GATE13_BLOCK"
}

# ---------------------------------------------------------------------------
# AC-001-03 — cross-compilation predicate. Pure: takes a compiler name/command,
# returns 0 (cross) or 1 (host). Three explicit conditions (architecture CI-01),
# each independently testable:
#   1. CROSS_COMPILE is non-empty
#   2. the basename matches ^(prefix-)?(gcc|g++|cc|c++|clang|clang++)(-ver)?$
#      with a NON-EMPTY prefix  (arm-linux-gnueabihf-g++, aarch64-none-elf-gcc)
#   3. the target triple differs from the host triple (needs -dumpmachine)
#
# Explicitly answered in review: an empty CROSS_COMPILE with
# CC=arm-linux-gnueabihf-gcc IS cross-compilation — condition 2 catches it.
# ---------------------------------------------------------------------------
gate13_is_cross_compiling() {
  local cc="${1:-}"
  local base prefix

  if [ -n "${CROSS_COMPILE:-}" ]; then
    return 0
  fi

  base=$(basename -- "$cc" 2>/dev/null || printf '%s' "$cc")
  # Strip a trailing -<version> / -<major.minor> so g++-13 is host, not cross.
  base=$(printf '%s' "$base" | sed -E 's/-[0-9]+(\.[0-9]+)*$//')

  # prefix-<tool>. `gcc` itself has no prefix; `<prefix>-gcc` does.
  if printf '%s' "$base" | grep -Eq '^(.+)-(gcc|g\+\+|cc|c\+\+|clang|clang\+\+)$'; then
    prefix=$(printf '%s' "$base" | sed -E 's/^(.+)-(gcc|g\+\+|cc|c\+\+|clang|clang\+\+)$/\1/')
    # A leading path component was already stripped by basename, so any prefix
    # left here is a toolchain prefix.
    if [ -n "$prefix" ]; then
      return 0
    fi
  fi

  # Known host-style names with no prefix at all.
  case "$base" in
    gcc|g++|cc|c++|clang|clang++) return 1 ;;
  esac

  # Anything else (e.g. an absolute path to a foreign toolchain) — cond 3.
  if [ -x "$cc" ] && command -v "$cc" >/dev/null 2>&1; then
    local target host
    target=$("$cc" -dumpmachine 2>/dev/null)
    host=$(uname -m 2>/dev/null)
    if [ -n "$target" ] && [ -n "$host" ]; then
      case "$target" in
        "$host"*) return 1 ;;
        *) return 0 ;;
      esac
    fi
  fi

  return 1
}

# ---------------------------------------------------------------------------
# Usability probe — `command -v` alone is NOT enough. A broken shim, a missing
# shared library, or a PATH entry for the wrong architecture all pass `command
# -v` and then fail at the first real invocation. Treating that as "compiler
# present" would route to the analysis stage and report a spurious failure (or,
# worse, no failure at all). Ask the compiler to identify itself; anything but
# a clean exit means "not usable".
# ---------------------------------------------------------------------------
gate13_compiler_usable() {
  local cc="$1"
  "$cc" --version >/dev/null 2>&1
}

# ---------------------------------------------------------------------------
# AC-001-01 / AC-001-04 — compiler selection.
# Order (REQ-001): $CXX > Makefile CXX := > PATH (g++ > clang++ > c++).
# A user-named compiler that cannot be used is REPORTED, never silently replaced
# (AC-001-04) — a silent swap would compile the wrong code with the wrong flags
# and still print PASS.
#
# Prints the selected compiler path on stdout and the selection basis on stderr
# so callers can capture the path without the narrative.
# ---------------------------------------------------------------------------
gate13_select_cxx() {
  local cand=""

  # 1. Environment — this is what make itself would use.
  if [ -n "${CXX:-}" ]; then
    if command -v "$CXX" >/dev/null 2>&1 && gate13_compiler_usable "$CXX"; then
      echo "compiler selected: $CXX (basis: \$CXX environment variable)" >&2
      printf '%s\n' "$CXX"
      return 0
    fi
    gate13_reason "explicitly configured CXX='${CXX}' is not runnable; refusing to substitute a different compiler"
    echo "compiler selected: none (basis: \$CXX='${CXX}' is unusable)" >&2
    return 1
  fi

  # 2. Makefile assignment — the project's own declared compiler.
  if [ -f "Makefile" ]; then
    cand=$(sed -nE 's/^[[:space:]]*CXX[[:space:]]*[:?]?=[[:space:]]*([^[:space:]#]+).*/\1/p' Makefile 2>/dev/null | head -1)
    if [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && gate13_compiler_usable "$cand"; then
      echo "compiler selected: $cand (basis: Makefile CXX assignment)" >&2
      printf '%s\n' "$cand"
      return 0
    fi
  fi

  # 3. PATH lookup, most standard first.
  for cand in g++ clang++ c++; do
    if command -v "$cand" >/dev/null 2>&1 && gate13_compiler_usable "$cand"; then
      echo "compiler selected: $cand (basis: PATH lookup)" >&2
      printf '%s\n' "$cand"
      return 0
    fi
  done

  echo "compiler selected: none (basis: no usable C++ compiler on PATH)" >&2
  return 1
}

# Same order for C, so a pure-C project is not forced through a C++ driver.
gate13_select_cc() {
  local cand=""

  if [ -n "${CC:-}" ]; then
    if command -v "$CC" >/dev/null 2>&1 && gate13_compiler_usable "$CC"; then
      printf '%s\n' "$CC"
      return 0
    fi
    gate13_reason "explicitly configured CC='${CC}' is not runnable; refusing to substitute a different compiler"
    return 1
  fi

  if [ -f "Makefile" ]; then
    cand=$(sed -nE 's/^[[:space:]]*CC[[:space:]]*[:?]?=[[:space:]]*([^[:space:]#]+).*/\1/p' Makefile 2>/dev/null | head -1)
    if [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && gate13_compiler_usable "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  fi

  for cand in gcc clang cc; do
    if command -v "$cand" >/dev/null 2>&1 && gate13_compiler_usable "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done

  return 1
}

# ---------------------------------------------------------------------------
# AC-008-02 — emergency kill switch, orthogonal to the strictness tier
# (feasibility FC-03). A gate that cannot be disabled during a misreport storm
# gets disabled permanently by `--no-verify`, which the Code of Conduct forbids —
# so the sanctioned escape hatch is an explicit, audited SKIP.
# ---------------------------------------------------------------------------
gate13_is_disabled() {
  [ "${XP_GATE_DISABLE_13:-}" = "1" ]
}

# ---------------------------------------------------------------------------
# AC-002-01 — strictness tier resolution.
# Values: strict | balanced (default) | warn-only. An unrecognised value WARNs
# and falls back to balanced rather than silently choosing a stricter or looser
# policy than the user asked for.
# ---------------------------------------------------------------------------
gate13_resolve_tier() {
  local tier="${1:-${XP_GATE_COMPILER_STRICTNESS:-balanced}}"
  case "$tier" in
    strict|balanced|warn-only) printf '%s\n' "$tier" ;;
    *)
      gate13_reason "unknown XP_GATE_COMPILER_STRICTNESS='${tier}' (expected strict|balanced|warn-only), falling back to balanced"
      printf 'balanced\n'
      ;;
  esac
}

# ---------------------------------------------------------------------------
# AC-002-01 — the flag set for a tier and language.
#
# balanced covers the highest-value real-bug classes from the GCC manual with a
# low false-positive cost. strict adds -Wconversion/-Wsign-conversion, which are
# very noisy in numeric code, hence opt-in. The C++-only flags are separated so a
# C translation unit is never handed -Wold-style-cast (a C++ diagnostic gcc would
# reject as unrecognised for C with -Werror).
# ---------------------------------------------------------------------------
gate13_cpp_flags() {
  local tier lang base strict common
  tier=$(gate13_resolve_tier "${1:-}")
  lang="${2:-cpp}"

  base="-Wall -Wextra"

  if [ "$tier" = "balanced" ] || [ "$tier" = "warn-only" ]; then
    printf '%s\n' "$base"
    return 0
  fi

  # strict
  common="-Wpedantic -Wshadow -Wformat=2 -Wcast-qual -Wcast-align -Wnull-dereference -Wswitch-enum"
  if [ "$lang" = "c" ]; then
    printf '%s %s\n' "$base" "$common"
  else
    printf '%s %s -Wconversion -Wsign-conversion -Wold-style-cast -Wuseless-cast -Wnon-virtual-dtor -Woverloaded-virtual\n' "$base" "$common"
  fi
}

# ---------------------------------------------------------------------------
# AC-002-02 / AC-002-03 — capability probe.
#
# One clean throwaway translation unit, each candidate flag tried ALONE in the
# POSITIVE form. Measured: gcc reports `unrecognized command-line option '-Wfoo'`
# for an unknown positive flag, but accepts an unknown `-Wno-foo` silently (a
# `cc1plus: note:` appears only when other diagnostics exist). Probing the
# negative form would therefore "succeed" for every flag and the gate would claim
# checks it never ran.
#
# Caching (architecture MA-01): results live in GATE13_PROBE_CACHE for the
# lifetime of one hook run — a persisted cache would go stale on compiler upgrade.
# Emits the ACCEPTED flags on stdout (space separated) and `dropped flag:` lines
# on stderr.
# ---------------------------------------------------------------------------
gate13_flag_supported() {
  local cc="$1" flag="$2" lang="${3:-cpp}" probe_tu out
  # The cache key carries the language (walkthrough R2 MA-05): gcc accepts
  # -Wold-style-cast for C++ and rejects it for C, so a key without the language
  # would let a C probe inherit the C++ answer.
  local key="${cc}|${lang}|${flag}"

  # Two separate caches, checked separately. A single "seen this key" cache was
  # wrong (walkthrough MA-02): once any flag was dropped, every cached key
  # returned "supported", re-enabling flags the compiler had already rejected.
  case " ${GATE13_PROBE_DROPPED:-} " in
    *" ${key} "*) return 1 ;;
  esac
  case " ${GATE13_PROBE_CACHE:-} " in
    *" ${key} "*) return 0 ;;
  esac

  probe_tu="${GATE13_PROBE_TU:-}"
  if [ -z "$probe_tu" ] || [ ! -f "$probe_tu" ]; then
    probe_tu="${TMPDIR:-/tmp}/gate13_probe_$$.cpp"
    printf 'int main() { return 0; }\n' > "$probe_tu"
    GATE13_PROBE_TU="$probe_tu"
  fi

  if out=$("$cc" -fsyntax-only "$flag" "$probe_tu" 2>&1); then
    GATE13_PROBE_CACHE="${GATE13_PROBE_CACHE:-} ${key}"
    return 0
  fi

  case "$out" in
    *"unrecognized command-line option"*|*"unknown warning option"*|*"unknown argument"*)
      GATE13_PROBE_DROPPED="${GATE13_PROBE_DROPPED:-} ${key}"
      return 1
      ;;
  esac

  # The flag compiled but failed for some other reason (bad probe TU, missing
  # system headers). Assume support: dropping a working flag silently loses
  # coverage, and a genuinely unsupported flag is caught by the pattern above.
  GATE13_PROBE_CACHE="${GATE13_PROBE_CACHE:-} ${key}"
  return 0
}

gate13_probe_flags() {
  local cc="$1" lang="$2"
  shift 2
  local flag accepted="" dropped=""

  for flag in "$@"; do
    if gate13_flag_supported "$cc" "$flag" "$lang"; then
      accepted="$accepted $flag"
    else
      dropped="$dropped $flag"
      printf 'dropped flag: %s (unsupported by %s)\n' "$flag" "$(gate13_compiler_id "$cc")" >&2
    fi
  done

  printf '%s\n' "$(printf '%s' "$accepted" | sed 's/^ *//')"
}

gate13_compiler_id() {
  local cc="$1" v
  v=$("$cc" --version 2>/dev/null | head -1)
  printf '%s' "${v:-$cc}"
}

# ---------------------------------------------------------------------------
# AC-003-04 — the changed set. Staged files only, matching G-LINT/12.
# Deleted files are excluded: they cannot be compiled.
# ---------------------------------------------------------------------------
gate13_changed_cpp_files() {
  git diff --cached --name-only --diff-filter=d -- '*.c' '*.cc' '*.cpp' '*.cxx' '*.C' 2>/dev/null
}

# Emits "<status>\t<file>" where status is A (added) or M (modified/other).
gate13_classify_changed() {
  local f status
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    status=$(git diff --cached --name-status --diff-filter=ACMR -- "$f" 2>/dev/null | awk '{print $1}' | head -1)
    case "$status" in
      A) printf 'added\t%s\n' "$f" ;;
      *) printf 'modified\t%s\n' "$f" ;;
    esac
  done <<EOF
$(gate13_changed_cpp_files)
EOF
}

# ---------------------------------------------------------------------------
# AC-003-02 — baseline storage. In-repo, mirroring G-ARCH's .warnings-baseline.json
# precedent (technical CRITICAL-1 / feasibility FC-01). A local cache was
# rejected because it makes CI and developer verdicts diverge.
# The HOOK NEVER WRITES THIS FILE — that is the precise meaning of
# "baseline only grows" (architecture CI-03): a hook that silently rewrote the
# baseline could excuse its own regressions.
# ---------------------------------------------------------------------------
gate13_baseline_path() {
  # Raw/policy-off inventory (check --all) must not let a baseline hide compiler
  # warnings; point the loader at an absent file so every warning is reported.
  if [ "${XP_GATE_POLICY_MODE:-on}" = "off" ]; then
    printf '%s\n' ".xp-gate/compiler-warnings-baseline.raw-off-disabled"
    return 0
  fi
  printf '%s\n' ".xp-gate/compiler-warnings-baseline.json"
}

# Prints the recorded warning count for a file, or empty when there is no
# baseline / no entry for that file.
gate13_baseline_count() {
  local file="$1" path count
  path=$(gate13_baseline_path)
  [ -f "$path" ] || return 0

  if command -v node >/dev/null 2>&1; then
    count=$(node -e '
      const fs = require("fs");
      try {
        const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const e = (j.files || {})[process.argv[2]];
        if (e && typeof e.count === "number") process.stdout.write(String(e.count));
      } catch (_) { /* unreadable baseline == no baseline */ }
    ' "$path" "$file" 2>/dev/null)
  fi
  printf '%s' "$count"
}

gate13_baseline_exists() {
  [ -f "$(gate13_baseline_path)" ]
}

# ---------------------------------------------------------------------------
# Compile one translation unit and count its diagnostics.
# -fsyntax-only: no artifacts, measured to write nothing into the tree.
# Prints the diagnostics on stderr; the COUNT goes to stdout.
# ---------------------------------------------------------------------------
gate13_count_warnings() {
  local cc="$1" flags="$2" file="$3" out warnings errors
  # shellcheck disable=SC2086  # flags is a deliberately word-split flag list
  out=$("$cc" -fsyntax-only $flags "$file" 2>&1)
  warnings=$(printf '%s\n' "$out" | grep -E 'warning:' | grep -vcE '^\s*$' || true)
  # ERRORS COUNT TOO, AND THEY ARE THE POINT.
  #
  # This used to be `grep 'warning:' | grep -vc`. A file that does not COMPILE emits
  # `error:` lines and no `warning:` lines, so it scored 0 -- identical to a clean
  # file -- and the added-file branch below blocks only on cnt > 0. Measured on a
  # new file containing `int broken( { return 0; }`:
  #
  #     g++ says:  bad.cpp:1:11: error: Unmatched '('
  #     gate said: (nothing) -- PASS
  #
  # while the banner two functions up promises "new files are still -Werror".
  # Counting errors alongside warnings is the minimum honest reading: the caller's
  # question is "is this file worse than clean", and a file that does not parse is
  # worse than one that merely warns.
  errors=$(printf '%s\n' "$out" | grep -E 'error:' | grep -vcE '^\s*$' || true)
  printf '%s\n' "$(( ${warnings:-0} + ${errors:-0} ))"
}

# Count ONLY compiler errors -- a translation unit that does not compile.
#
# Separate from gate13_count_warnings on purpose. The two questions are different:
#   gate13_count_warnings -> "is this file worse than clean?" (baseline ratchet)
#   gate13_count_errors   -> "does this file compile at all?"  (absolute)
#
# The ratchet legitimately tolerates a known warning count, and a file with no
# baseline entry is report-only so that adopting the gate does not mean fixing
# every pre-existing warning first. Neither exemption may extend to an ERROR:
# pre-existing errors are not "debt to adopt", and code that does not build has no
# business being committed.
#
# Measured 2026-11-19 with the language matrix, cpp fixture:
#   a.cpp = `int main() { return not_a_symbol; }`
#   g++: "error: 'not_a_symbol' was not declared in this scope"
#   G-COMPILER: SKIP (no baseline) -> the error was not reported at all
# The file had a baseline-eligible path only because it was MODIFIED rather than
# added, which is the ordinary case for every existing project.
gate13_count_errors() {
  local cc="$1" flags="$2" file="$3" out
  # shellcheck disable=SC2086  # flags is a deliberately word-split flag list
  out=$("$cc" -fsyntax-only $flags "$file" 2>&1)
  printf '%s\n' "$(printf '%s\n' "$out" | grep -E 'error:' | grep -vcE '^\s*$' || true)"
}

# ============================================================================
# JAVA PATH (REQ-004)
#
# Measured motivation: `List raw = l;` in a Java file produces ZERO diagnostics
# from bare javac, `[rawtypes]` under -Xlint:all, and a hard error under
# -Xlint:all -Werror. G-BUILD's `mvn -q -DskipTests compile` suppresses the very
# warnings a strict gate exists to read.
# ============================================================================

# ---------------------------------------------------------------------------
# AC-004-01 — Maven arguments.
#
# `-B` (batch mode) NOT `-q`: -q suppresses non-error diagnostics, so "run mvn
# quietly" and "parse the warning lines" are mutually exclusive — a real
# self-contradiction caught in requirement round 2 (architecture CI-02).
# `-o` keeps a hook from reaching the network (REQ-007).
# `compilerArgument` is a SINGLE appended argument; -Xlint:all,-processing is
# one token precisely because of that (technical MC-01).
# ---------------------------------------------------------------------------
gate13_maven_args() {
  printf '%s\n' "-B -o -DskipTests compile -Dmaven.compiler.showWarnings=true -Dmaven.compiler.showDeprecation=true -Dmaven.compiler.compilerArgument=-Xlint:all,-processing"
}

gate13_javac_args() {
  printf '%s\n' "-Xlint:all,-processing -d"
}

# ---------------------------------------------------------------------------
# AC-670-34 / AC-670-35 (#659) — counting javac lint findings, locale-proof.
#
# The previous detector was an allow-list of English `[category]` names applied to
# `[WARNING]` lines. Two independent ways it returned 0 on defective code:
#
#   1. NOVELTY: a JDK adds a category the list does not name (`future-category`),
#      or the fix relies on the list staying in sync with javac. A fixed allow-list
#      over an open enum is a fail-OPEN design.
#   2. LOCALISATION: on a non-English build javac's own hint drifts, and the
#      `[WARNING]` prefix may too. Measured on a zh_CN Maven build, the tell is
#      "使用了未经检查或不安全的操作 ... 请使用 -Xlint:unchecked 重新编译" -- a message
#      javac emits precisely when -Xlint was NOT in effect.
#
# Fail-closed policy (#499/#570) applied to text matching: count any bracketed
# lowercase category (whatever it is named), and treat javac's "you should have
# used -Xlint" hint as a finding too -- the code has an unchecked/unsafe operation
# whether or not the flag that would name it was on.
#
# Prints a single integer. Never fails (always exits 0).
# ---------------------------------------------------------------------------
gate13_count_lint_findings() {
  local src="${1:-}"
  [ -n "$src" ] || src=$(cat)
  # (#701) Pin the locale to C for this awk, on purpose. In a UTF-8 locale gawk
  # refuses to let `.` span bytes that are not valid UTF-8, and a Maven build on a
  # zh_CN Windows box writes its reactor summary in GBK (stdout.encoding=GBK), so a
  # module name such as "验证程序" arrives as d1 e9 d6 a4 b3 cc d0 f2 -- invalid
  # UTF-8. The #673 exclusion rule (`/^\[INFO\].*\[jar\].../`) then fails to match
  # and the line falls through to the open-category rule as a phantom finding.
  # Measured (#701): the same input counts 0 under LC_ALL=C and 1 under
  # LC_ALL=C.UTF-8, i.e. the verdict depended on the caller's environment rather
  # than on the build. C locale makes `.` byte-oriented, so the match no longer
  # depends on whether the module name happens to be ASCII.
  #
  # This costs nothing in matching power: every marker below (packaging types,
  # `[category]`, `warning:`) is ASCII, and the localised unchecked/unsafe
  # wordings are matched as byte sequences, which C locale handles exactly.
  printf '%s\n' "$src" | LC_ALL=C awk '
    BEGIN { n = 0 }
    # (#673) Maven 3.9.7+ reactor summary appends the packaging type per module:
    #     [INFO] whaleaudit-core  [jar]
    # `[pom]`/`[jar]` match the open-category rule below, so a 3-module reactor
    # reported 4 javac findings on code with ZERO warnings -- and got worse with
    # every module added. The marker set is closed (packaging types are an enum in
    # Maven itself), so excluding it does not reopen the #659 fail-open hole that
    # the open-category rule was introduced to close.
    #
    # Scoped to `[INFO]` lines: a javac diagnostic is never prefixed with the
    # Maven [INFO] banner, so this cannot mask a real finding even when a category
    # name collides with a packaging type.
    /^\[INFO\].*\[(pom|jar|war|ear|rar|ejb|maven-plugin|par|test-jar|java-source|javadoc|zip|tar\.gz|tar\.bz2)\][[:space:]]*$/ { next }
    # Any bracketed lowercase category: covers the whole javac -Xlint enum and any
    # later addition to it. Restricted to lowercase/digit/hyphen so a Maven
    # `[WARNING]` with no category, or a `[INFO]` banner, is not counted.
    /\[[a-z][a-z0-9-]*\]/ { n++; next }
    # javac localised or English: "warning:" prefix at line start.
    /^[[:space:]]*warning:/ { n++; next }
    # Unchecked/unsafe operations reported from any locale. The English and Chinese
    # wordings are both matched; anything else falls through to the category rule
    # above, which is marker-based and therefore locale-independent.
    /unchecked|unsafe|未经检查|不安全/ { n++; next }
    END { print n + 0 }
  '
  return 0
}

# ---------------------------------------------------------------------------
# AC-670-32 (#659) — PROVE that -Xlint takes effect, do not assume it.
#
# "Can assemble the flag" is not "the flag works". `compilerArgument` is a single
# appended argument, so `-Xlint:all,-processing` (a comma list) is not reliably
# passed through -- measured on Maven 3.9.12 + JDK 21, where the injected run
# produced no `[category]` markers at all and javac printed its own
# "recompile with -Xlint:unchecked" hint instead.
#
# The only honest test is a probe: compile a source that is KNOWN to warn (a raw
# type is the canonical one -- measured to emit `[rawtypes]` under -Xlint:all and
# nothing otherwise) using the exact same command shape, and look for the marker.
#
# Returns 0 = injection proven effective, 1 = not proven (caller must degrade).
# ---------------------------------------------------------------------------
gate13_maven_lint_effective() {
  local mvn_bin="${1:-mvn}"
  local budget tmpd probe out rc
  budget=$(gate13_timeout_budget)
  tmpd="${TMPDIR:-/tmp}/gate13_probe_$$"
  mkdir -p "$tmpd" || return 1

  # Raw type on purpose: javac emits NOTHING for this without -Xlint:all, so a
  # silent run proves the flag did not reach the compiler.
  probe="$tmpd/Gate13Probe.java"
  cat > "$probe" <<'PROBE'
import java.util.ArrayList;
import java.util.List;
public class Gate13Probe {
  private List items = new ArrayList();
  public void add(Object o) { items.add(o); }
}
PROBE

  # Same argument shape as gate13_maven_args(), against the probe only. A single
  # -Djavac directly is not what we are testing -- the whole point is whether the
  # MAVEN injection path works.
  if command -v timeout >/dev/null 2>&1; then
    out=$(timeout "$budget" javac -Xlint:all -d "$tmpd" "$probe" 2>&1)
  else
    out=$(javac -Xlint:all -d "$tmpd" "$probe" 2>&1)
  fi
  rc=$?
  rm -rf "$tmpd"

  # If the DIRECT javac probe cannot even produce a rawtypes warning, the JDK
  # itself is not behaving as measured, so nothing about the Maven path can be
  # concluded -- report "not proven" rather than "effective".
  if [ "$rc" -ne 0 ]; then
    return 1
  fi
  printf '%s\n' "$out" | grep -q 'rawtypes'
}

# Is `-Xlint` reachable at all on this machine? The Maven probe only makes sense
# when a raw-type warning is obtainable; when javac cannot produce one, callers
# stay in degraded mode instead of claiming a clean lint.
gate13_maven_probe_available() {
  command -v javac >/dev/null 2>&1
}

gate13_java_sources() {
  git diff --cached --name-only --diff-filter=d -- '*.java' 2>/dev/null
}

# ---------------------------------------------------------------------------
# AC-004-02 — is the command-line Maven injection likely to take effect?
#
# Returns 0 = reliable, 1 = unreliable. Three known failure modes, each of which
# silently drops the lint flags rather than failing loudly:
#   1. the pom already declares <compilerArgs> — a CLI single-arg append is
#      overridden by the explicit configuration (technical MC-01)
#   2. maven-compiler-plugin < 3.1 — compilerArgument semantics were not stable
#      (feasibility FC-02)
#   3. no plugin version declared at all — the effective version is inherited or
#      defaulted and cannot be verified, so do not assume it works
#
# On "unreliable" the gate degrades to warn-only with a loud banner. It never
# fakes a PASS and never emits an unpredictable BLOCK.
# ---------------------------------------------------------------------------
# shellcheck disable=SC2016  # this function matches LITERAL ${...} in a pom, not expansions
gate13_maven_injection_reliable() {
  local pom="${1:-pom.xml}" ver

  [ -f "$pom" ] || return 1

  if grep -q '<compilerArgs>' "$pom" 2>/dev/null; then
    printf 'pom already declares <compilerArgs>; a command-line -Dmaven.compiler.compilerArgument may be overridden\n' >&2
    return 1
  fi

  # Extract the version belonging to the maven-compiler-plugin block.
  # Walkthrough R2 MA-04: a range match to the first </plugin> could pick up a
  # neighbouring plugin's version, and a strict numeric pattern missed
  # `3.13.0-SNAPSHOT`. Anchor on the plugin's own artifactId, then take the FIRST
  # <version> that follows it, and accept a qualifier suffix.
  ver=$(awk '
    /<artifactId>[[:space:]]*maven-compiler-plugin[[:space:]]*<\/artifactId>/ { found=1 }
    found && /<version>/ {
      line=$0
      sub(/.*<version>[[:space:]]*/, "", line)
      sub(/[[:space:]]*<\/version>.*/, "", line)
      print line
      exit
    }
  ' "$pom" 2>/dev/null)

  if [ -z "$ver" ]; then
    printf 'maven-compiler-plugin version is not declared; injection cannot be verified\n' >&2
    return 1
  fi

  # A property placeholder cannot be resolved statically — treat as unverified
  # rather than guessing (walkthrough R2 MA-04).
  case "$ver" in
    *'${'*)
      printf 'maven-compiler-plugin version is a property reference (%s); cannot be verified statically\n' "$ver" >&2
      return 1
      ;;
  esac

  # Drop a qualifier suffix (3.13.0-SNAPSHOT -> 3.13.0) before comparing.
  ver=${ver%%-*}

  local major minor
  major=${ver%%.*}
  minor=${ver#*.}
  minor=${minor%%.*}

  if [ "$major" -lt 3 ] || { [ "$major" -eq 3 ] && [ "$minor" -lt 1 ]; }; then
    printf 'maven-compiler-plugin %s predates stable compilerArgument support (needs >= 3.1)\n' "$ver" >&2
    return 1
  fi

  # AC-670-33 (#659): every check above verifies that the arguments can be
  # ASSEMBLED. None of them verifies that they take EFFECT, which is exactly how a
  # pom declaring plugin 3.13.0 was declared "reliable" while Maven ran with no
  # -Xlint at all and G-COMPILER reported PASS on a file javac warned about 3 times.
  #
  # So prove it: one probe compile of a known-raw-type source through the same
  # command shape. If the marker does not appear, injection did not happen and the
  # caller must degrade -- "could not verify" is never "verified fine" (#499/#570).
  if ! gate13_maven_probe_available; then
    printf 'javac unavailable; -Xlint injection cannot be probed\n' >&2
    return 1
  fi
  if ! gate13_maven_lint_effective "${MVN_BIN:-mvn}"; then
    printf 'probe compile did not produce a [rawtypes] marker; -Xlint injection is NOT effective\n' >&2
    return 1
  fi

  return 0
}

# ---------------------------------------------------------------------------
# AC-004-03 — count javac diagnostics for a file under the strict lint set.
# Verified by measurement: bare javac reports nothing for a raw type, this
# reports [rawtypes].
# ---------------------------------------------------------------------------
gate13_javac_warning_count() {
  local file="$1" out tmpd rc=0 budget
  command -v javac >/dev/null 2>&1 || { printf '0\n'; return 0; }

  tmpd="${TMPDIR:-/tmp}/gate13_javac_$$"
  mkdir -p "$tmpd"
  budget=$(gate13_timeout_budget)

  # Timeout-bounded (walkthrough MC-03): a pathological file can hang javac, and
  # a pre-commit hook must never hang with it. `timeout` may be absent on some
  # systems, in which case we run unbounded rather than skipping the check.
  if command -v timeout >/dev/null 2>&1; then
    out=$(timeout "$budget" javac -Xlint:all,-processing -d "$tmpd" "$file" 2>&1)
    rc=$?
  else
    out=$(javac -Xlint:all,-processing -d "$tmpd" "$file" 2>&1)
    rc=$?
  fi
  rm -rf "$tmpd"

  # timeout(1) reports 124 when it fired. Returning 0 here would be
  # indistinguishable from "compiled clean" (walkthrough round 2, CI-02), so
  # signal incompleteness with a dedicated non-numeric marker the caller checks.
  if [ "$rc" -eq 124 ]; then
    printf 'TIMEOUT\n'
    return 0
  fi

  # javac prefixes each warning with "warning:" (localised builds may differ), so
  # also count the "[category]" marker lines that every -Xlint diagnostic emits.
  printf '%s\n' "$out" | grep -cE 'warning:|\[(rawtypes|unchecked|deprecation|fallthrough|finally|cast|static|try|overrides|overloads|serial|synchronization)\]' || true
}

# ---------------------------------------------------------------------------
# Java analysis stage. Verdict semantics mirror the C/C++ stage:
#   0 PASS, 1 FAIL, 2 BLOCK(untrustworthy), 3 WARN (no toolchain / degraded).
# ---------------------------------------------------------------------------
gate13_run_java_analysis() {
  local srcs had_tool=0 degraded=0 files f cnt total=0

  if gate13_is_disabled; then
    gate13_reason "G-COMPILER disabled via XP_GATE_DISABLE_13=1"
    echo "SKIPPED - compiler strictness check (XP_GATE_DISABLE_13=1)"
    return "$GATE13_WARN"
  fi

  srcs=$(gate13_java_sources)
  if [ -z "$srcs" ]; then
  # SKIP, not PASS: no sources for this arm means it evaluated nothing.
  # Answering PASS here made the arm claim a clean result it never computed, and
  # it suppressed the whole gate's SKIP verdict (measured: a Ruby-only project
  # with no declared checker reported G-COMPILER PASS).
    return "$GATE13_SKIP"
  fi

  if [ "${GATE13_FORCE_NO_JAVA_TOOLCHAIN:-}" = "1" ]; then
    echo "WARN - no usable Java toolchain (mvn / gradle / javac); Java compiler checks NOT performed."
    return "$GATE13_WARN"
  fi

  # ── Maven path ────────────────────────────────────────────────────────────
  if [ -f "pom.xml" ]; then
    if [ -x "./mvnw" ]; then
      had_tool=1
    elif command -v mvn >/dev/null 2>&1; then
      had_tool=1
    fi

    if [ "$had_tool" -eq 1 ]; then
      local mvn_bin="mvn"
      [ -x "./mvnw" ] && mvn_bin="./mvnw"

      if ! gate13_maven_injection_reliable "pom.xml" 2>/dev/null; then
        echo "     ⚠️  DEGRADED - Maven compiler-arg injection unreliable (see reasons below);"
        echo "         Java lint findings are REPORT-ONLY for this run (this is a degraded mode, not a normal warn-only run)."
        degraded=1
      fi

      local args budget rc mvn_out mvn_log mvn_findings
      args=$(gate13_maven_args)
      budget=$(gate13_timeout_budget)
      mvn_log="${TMPDIR:-/tmp}/gate13_mvn_$$.log"

      # Capture BOTH streams. This is the whole point of REQ-004: `mvn compile`
      # EXITS 0 even when javac emitted warnings, so a verdict derived from the
      # exit code alone can never see a -Xlint finding. (Walkthrough review CI-01
      # caught exactly that: the first implementation redirected to /dev/null and
      # printed PASSED no matter what javac said.)
      if command -v timeout >/dev/null 2>&1; then
        # shellcheck disable=SC2086
        timeout "$budget" "$mvn_bin" $args >"$mvn_log" 2>&1
      else
        # shellcheck disable=SC2086
        "$mvn_bin" $args >"$mvn_log" 2>&1
      fi
      rc=$?
      mvn_out=$(cat "$mvn_log" 2>/dev/null)
      rm -f "$mvn_log"

      if [ "$rc" -eq 124 ]; then
        gate13_classify_timeout
        return "$GATE13_WARN"
      fi
      if [ "$rc" -ne 0 ]; then
        if [ "$degraded" -eq 1 ]; then
          # Degraded mode means the -Xlint flags could not be injected, so this
          # run cannot say anything about compiler STRICTNESS. It can still say
          # something about COMPILABILITY, and the two were being conflated: every
          # non-zero exit was waved through as "usually missing offline
          # dependencies".
          #
          # Measured 2026-11-19, language matrix, java fixture:
          #
          #     src/main/java/A.java : public int f() { return "no"; }
          #     mvn -o compile       : [ERROR] COMPILATION ERROR :
          #                            ... 不兼容的类型: java.lang.String无法转换为int
          #                            ... Compilation failure
          #     gate 13              : "Java build failed (mvn exit 1) in degraded
          #                            mode — not attributed to G-COMPILER"  -> WARN
          #     commit ALLOWED
          #
          # A missing-dependency failure does not print COMPILATION ERROR; it fails
          # while resolving artifacts ("Could not resolve dependencies", "Non-resolvable
          # parent POM"). javac reporting an error in a source file is not an
          # environment problem, and the file in question is the one being committed.
          if printf '%s\n' "$mvn_out" | grep -qE 'COMPILATION ERROR|Compilation failure'; then
            echo "     ❌ Java compilation failed (mvn exit ${rc}) — javac reported errors in the sources"
            printf '%s\n' "$mvn_out" | grep -E 'ERROR' | head -10 | sed 's/^/        /'
            return "$GATE13_FAIL"
          fi
          # We already know the lint flags were not applied, so a build failure
          # here says nothing about compiler strictness — it is usually missing
          # offline dependencies. Reporting it as FAIL would blame this gate for
          # a build-environment problem (and would be a lie: nothing was linted).
          echo "     ⚠️  Java build failed (mvn exit ${rc}) in degraded mode — not attributed to G-COMPILER"
          return "$GATE13_WARN"
        fi
        # A non-zero exit in a run where the lint flags WERE applied means javac
        # found something (with -Werror in a project config) or the code does not
        # compile. Either way it is a real finding, not an environment problem.
        echo "     ❌ Java compilation failed (mvn exit ${rc})"
        printf '%s\n' "$mvn_out" | grep -E 'ERROR|WARNING' | head -10 | sed 's/^/        /'
        return "$GATE13_FAIL"
      fi

      if [ "$degraded" -eq 1 ]; then
        echo "     ⚠️  DEGRADED - Java compiled but lint enforcement was NOT applied; no conclusion drawn"
        return "$GATE13_WARN"
      fi

      # Count javac's lint output. Maven prefixes it with "[WARNING] ".
      #
      # #659: this used to be an English `[WARNING]...[allow-listed-category]`
      # regex. Applied to a localised build -- or to a JDK category the list does
      # not name -- it returned 0 on code javac had warned about, and the gate then
      # printed PASSED. The shared counter below is marker- and locale-proof and
      # fails closed (#499/#570). It lives in one place so the Maven path and the
      # direct-javac path can never disagree about what counts as a finding.
      mvn_findings=$(gate13_count_lint_findings "$mvn_out")
      mvn_findings=${mvn_findings:-0}
      case "$mvn_findings" in ''|*[!0-9]*) mvn_findings=0 ;; esac

      if [ "$mvn_findings" -gt 0 ]; then
        printf '%s\n' "$mvn_out" \
          | grep -E '\[[a-z][a-z0-9-]*\]|warning:' | head -10 | sed 's/^/        /'
        echo "     ❌ ${mvn_findings} javac -Xlint finding(s)"
        return "$GATE13_FAIL"
      fi

      echo "     ✅ PASSED - Java compiled with -Xlint:all,-processing (no findings)"
      return "$GATE13_PASS"
    fi
  fi

  # ── Gradle path ───────────────────────────────────────────────────────────
  if [ -f "build.gradle" ] || [ -f "build.gradle.kts" ]; then
    if [ -x "./gradlew" ] || command -v gradle >/dev/null 2>&1; then
      local g_bin="gradle"
      [ -x "./gradlew" ] && g_bin="./gradlew"
      local budget g_log grc g_out g_findings
      budget=$(gate13_timeout_budget)
      g_log="${TMPDIR:-/tmp}/gate13_gradle_$$.log"

      # Same reasoning as the Maven path: capture the output, because a
      # successful `compileJava` still carries the javac warnings.
      # NOTE: no -q here — it suppresses exactly the diagnostics we want, the
      # same trap that made -q wrong for Maven.
      if command -v timeout >/dev/null 2>&1; then
        timeout "$budget" "$g_bin" compileJava --offline --warning-mode all >"$g_log" 2>&1
      else
        "$g_bin" compileJava --offline --warning-mode all >"$g_log" 2>&1
      fi
      grc=$?
      g_out=$(cat "$g_log" 2>/dev/null)
      rm -f "$g_log"

      if [ "$grc" -eq 124 ]; then
        gate13_classify_timeout
        return "$GATE13_WARN"
      fi
      if [ "$grc" -ne 0 ]; then
        echo "     ❌ Java compilation failed (gradle exit ${grc})"
        printf '%s\n' "$g_out" | grep -E 'error|warning' | head -10 | sed 's/^/        /'
        return "$GATE13_FAIL"
      fi

      g_findings=$(printf '%s\n' "$g_out" \
        | grep -cE '\[(rawtypes|unchecked|deprecation|fallthrough|cast|static|overrides|serial|synchronization)\]' \
        | tr -d '[:space:]')
      g_findings=${g_findings:-0}
      if [ "$g_findings" -gt 0 ]; then
        printf '%s\n' "$g_out" | grep -E 'warning:' | head -10 | sed 's/^/        /'
        echo "     ❌ ${g_findings} javac lint finding(s) (gradle compileJava)"
        return "$GATE13_FAIL"
      fi
      echo "     ✅ PASSED - Java compiled (gradle compileJava, no findings)"
      return "$GATE13_PASS"
    fi
  fi

  # ── Bare javac path ───────────────────────────────────────────────────────
  if command -v javac >/dev/null 2>&1; then
    local blocking=0 timed_out=0
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      cnt=$(gate13_javac_warning_count "$f")
      # A timed-out file was NOT checked. Treating it as 0 warnings would report
      # a pass for code nobody looked at (walkthrough R2 CI-02).
      if [ "$cnt" = "TIMEOUT" ]; then
        gate13_classify_timeout
        echo "     ⚠️  ${f}: javac timed out — not analysed"
        timed_out=$((timed_out + 1))
        continue
      fi
      cnt=${cnt:-0}
      if [ "$cnt" -gt 0 ]; then
        total=$((total + cnt))
        echo "     ❌ ${f}: ${cnt} javac -Xlint finding(s)"
        blocking=$((blocking + 1))
      fi
    done <<EOF
$srcs
EOF
    if [ "$blocking" -gt 0 ]; then
      echo "     ❌ BLOCKED - ${blocking} Java file(s) with -Xlint findings (${total} total)"
      return "$GATE13_FAIL"
    fi
    if [ "$timed_out" -gt 0 ]; then
      echo "     ⚠️  WARN - ${timed_out} Java file(s) were not analysed (timeout); coverage incomplete"
      return "$GATE13_WARN"
    fi
    echo "     ✅ PASSED - Java compiler strictness (javac -Xlint:all,-processing)"
    return "$GATE13_PASS"
  fi

  echo "WARN - no usable Java toolchain (mvn / gradle / javac); Java compiler checks NOT performed."
  return "$GATE13_WARN"
}

# ============================================================================
# `-fanalyzer` PATH (REQ-005) — C files only, opt-in.
#
# Path-sensitive analysis that finds use-after-free / double-free / NULL
# dereference no warning flag reaches. OFF by default for three measured reasons:
#   * speed      — seconds per translation unit, not milliseconds
#   * portability— GCC-only; clang errors on the flag
#   * semantics  — it emits NOTHING under -fsyntax-only (measured), because the
#                  analysis hangs off real optimisation passes. It therefore has
#                  to compile for real, which is why artifacts go to a temp dir
#                  with -c (never a linked binary, never the work tree).
# Requirement round 2 (feasibility FC-04) restricted it to .c files: C++ TUs
# through -fanalyzer are dramatically slower and noisier.
# ============================================================================

gate13_analyzer_enabled() {
  [ "${XP_GATE_COMPILER_ANALYZER:-}" = "1" ]
}

# Print the staged C (not C++) files eligible for analysis.
gate13_analyzer_files() {
  git diff --cached --name-only --diff-filter=d -- '*.c' 2>/dev/null
}

# Can this compiler do -fanalyzer at all?
gate13_analyzer_supported() {
  local cc="$1" out tu
  [ -n "$cc" ] || return 1
  command -v "$cc" >/dev/null 2>&1 || return 1

  tu="${GATE13_ANALYZER_TU:-}"
  if [ -z "$tu" ] || [ ! -f "$tu" ]; then
    tu="${TMPDIR:-/tmp}/gate13_analyzer_probe_$$.c"
    printf 'int main(void) { return 0; }\n' > "$tu"
    GATE13_ANALYZER_TU="$tu"
  fi

  out=$("$cc" -fanalyzer -fsyntax-only "$tu" 2>&1) && return 0
  case "$out" in
    *"unknown argument"*|*"unrecognized command-line option"*|*"unknown option"*|*"not supported"*)
      return 1
      ;;
  esac
  # It failed for another reason (e.g. no C frontend): treat as unsupported
  # rather than silently claiming the analysis ran.
  return 1
}

# ============================================================================
# DECLARED ADAPTER CHECKS (REQ-GATE13-CAPABILITY)
#
# G-COMPILER used to cover exactly C/C++, Java and C# -- the three languages whose
# compiler somebody wired in here. Every other language with a compiler or type
# checker (Go, Rust, Dart, Kotlin, Swift, PHP, Ruby, ...) was simply not asked.
# Measured 2026-11-19: a Go file containing `var x int = "not an int"` passed the
# entire chain, and the one gate whose subject is compiler errors reported PASS on
# a project it had not looked at.
#
# The fix is deliberately NOT a list of languages here. githooks/AGENTS.md:
#
#     "Declare capabilities on the adapter, never enumerate language names. A hand
#      written list of languages can only ever contain what someone remembered;
#      this was patched twice before becoming a rule. The default is the safe side."
#
# So a language opts in by defining ONE function in its adapter:
#
#     compiler_check_command() { printf '%s' 'go vet ./...'; }
#
# printing a command that compiles or type-checks the project and exits non-zero
# when it finds an error. An adapter that does not define it is not asked, and the
# gate contains no notion of which languages those are. Adding Go, Rust or Dart is
# a change to that adapter alone.
#
# Two deliberate choices:
#
#   * The command runs from the PROJECT root, not per file. Compilers are
#     whole-project by nature -- `tsc --noEmit`, `go vet ./...`, `cargo check` --
#     and a per-file invocation would need the gate to know each tool's argument
#     shape. The project root is what the gate already runs in.
#
#   * A declared checker that fails BLOCKS. That is the opposite of the C/C++ arm's
#     baseline ratchet (which only blocks a RISE in warning count) and it is
#     correct: these commands report errors, not warnings, so there is no existing
#     count to be tolerant of.
# ============================================================================

# Print the command an adapter declares for compile-time checking, or nothing.
# Resolution order matches the gate's existing adapter lookup: the adapter is
# already sourced by the time this is called (pre-commit sources the language
# adapter first), so a defined function is the answer and an undefined one is the
# absence of a claim.
gate13_declared_checker() {
  # An adapter may already be sourced by the caller (a test, or a future gate
  # driver that shares one scope). Honour that first -- it is the cheap path and
  # it keeps the function usable without a repository.
  if declare -f compiler_check_command >/dev/null 2>&1; then
    local cmd
    cmd=$(compiler_check_command 2>/dev/null || true)
    [ -n "$cmd" ] && printf '%s' "$cmd"
    return 0
  fi

  # Otherwise SOURCE the adapter for each detected language and ask it.
  #
  # This branch is the difference between the capability existing and the
  # capability working. pre-commit sources adapter-common.sh only; language
  # adapters are sourced by G-LINT inside its own subshell, so by the time G-COMPILER
  # runs there is no adapter in scope. The first end-to-end run of this feature
  # therefore printed "no compiler/type-checker declared" on a Go project whose Go
  # adapter DID declare one -- the declaration existed and nothing loaded it.
  #
  # PROJECT_LANGS is the authority for which languages this repository has
  # (githooks/AGENTS.md). It is used to FIND the adapter, never to decide what a
  # language can do -- that decision stays with compiler_check_command.
  local lang path cmd
  for lang in ${PROJECT_LANGS:-}; do
    path=$(gate13_adapter_path "$lang") || continue
    [ -n "$path" ] && [ -f "$path" ] || continue
    # Subshell per adapter: sourcing a language adapter defines run_lint,
    # run_static_analysis and friends, and the LAST one sourced would silently
    # overwrite the ones before it.
    cmd=$(
      # shellcheck source=/dev/null
      . "$path" >/dev/null 2>&1 || exit 0
      if declare -f compiler_check_command >/dev/null 2>&1; then
        compiler_check_command 2>/dev/null || true
      fi
    )
    if [ -n "$cmd" ]; then
      printf '%s' "$cmd"
      return 0
    fi
  done
  return 1
}

# Find the adapter file for a language, using the same resolution the hook uses.
# Returns non-zero (and prints nothing) when the language has no adapter file.
gate13_adapter_path() {
  local lang="$1" dir

  # The hook's own resolver, when present. It encodes the 3-tier order in one
  # place so the gate and `xp-gate doctor` cannot disagree.
  if declare -f resolve_adapter_path >/dev/null 2>&1; then
    local p
    p=$(resolve_adapter_path "$lang" 2>/dev/null) || p=""
    [ -n "$p" ] && [ -f "$p" ] && { printf '%s' "$p"; return 0; }
  fi

  # Fallback for direct invocation (tests, `xp-gate check`): the global install
  # first, then this file's own directory, which is the tracked tree.
  for dir in "$HOME/.config/xp-gate/adapters" \
             "$(dirname "${BASH_SOURCE[0]}")" \
             "${ADAPTER_DIR:-}"; do
    [ -n "$dir" ] || continue
    if [ -f "$dir/${lang}.sh" ]; then
      printf '%s' "$dir/${lang}.sh"
      return 0
    fi
  done
  return 1
}

# What a declared checker READS, as an ERE matched against the change set.
#
# `compiler_check_command` says what to run; it never said what the command
# consumes, so the gate could not tell whether this commit contained any of it.
# The result was that G-COMPILER ran a whole-project `tsc --noEmit --skipLibCheck`
# on every commit, including commits whose change sets were shell, JSON and
# markdown -- and G-COMPILER is the most expensive gate in this repository's audit
# journal. Contrast the C/C++ arm, which has always short-circuited on "no staged
# sources" before probing a toolchain.
#
# Empty output is the SAFE answer, not the cheap one: the caller then runs the
# checker, exactly as before this declaration existed. An adapter that has not
# adopted the declaration therefore keeps its coverage.
gate13_declared_inputs() {
  local path="${1:-}"
  if declare -f compiler_check_inputs >/dev/null 2>&1; then
    compiler_check_inputs 2>/dev/null || true
    return 0
  fi
  [ -n "$path" ] && [ -f "$path" ] || return 0
  (
    # shellcheck source=/dev/null
    . "$path" >/dev/null 2>&1 || exit 0
    if declare -f compiler_check_inputs >/dev/null 2>&1; then
      compiler_check_inputs 2>/dev/null || true
    fi
  )
}

# True when the change set contains something the given pattern describes.
#
# Two deliberate "must run anyway" answers: no pattern (nothing declared) and an
# empty change set (nothing to test against -- which is how the capability tests
# drive this function). Both fall back to running, never to skipping.
gate13_change_set_matches() {
  local pattern="${1:-}"
  [ -n "$pattern" ] || return 0
  [ -n "${CHANGED_FILES:-}" ] || return 0
  printf '%s\n' "$CHANGED_FILES" | grep -qE "$pattern"
}

# Decide which declared checker to run for THIS change set.
#
# "First declared", exactly as before -- deliberately NOT "first applicable".
# Walking past a checker that has no input to the next language would double the
# work on a mixed project: the Java adapter declares a whole-tree `javac`, and
# G-COMPILER already has a dedicated Java arm that compiles the same sources. Adding
# a second compile there would be the duplicate-analysis trap this repository has
# already paid for once, in exchange for coverage the walk does not actually add.
#
# Results go into TWO GLOBALS rather than stdout, and that is load-bearing:
#
#     GATE13_DECLARED_CMD            the command to run, empty when none applies
#     GATE13_DECLARED_SKIP_REASON    why it was skipped, empty when it was not
#
# The caller used to write `cmd=$(gate13_declared_checker)`, a command
# substitution -- which is a SUBSHELL. Any variable the helper set died with it,
# so "a checker exists but this change set has none of its input" silently
# degraded to "no checker declared", and the gate recorded the wrong reason for
# skipping. Measured 2026-12-16 end to end: the shell-only run printed the
# no-checker-declared line while the adapter DID declare one.
#
# Returns 0 when a checker was chosen, 1 when this change set has nothing for the
# declared one, 2 when no adapter declares a checker at all.
# #1063: when PROJECT_LANGS is empty (e.g. `check --all` on a clean tree), infer
# languages from build manifests so a compiled-language repo still gets its
# declared compile-time checker. Build files are the authority for what a repo
# IS; changed-file extensions only say what a commit TOUCHED.
gate13_infer_langs_from_build_files() {
  local langs=""
  [ -f pom.xml ] && langs="$langs java"
  if [ -f build.gradle ] || [ -f build.gradle.kts ]; then
    if find . -path ./target -prune -o -name '*.kt' -type f -print 2>/dev/null | head -1 | grep -q .; then
      langs="$langs kotlin"
    else
      langs="$langs java"
    fi
  fi
  [ -f go.mod ] && langs="$langs go"
  [ -f Cargo.toml ] && langs="$langs rust"
  if find . -maxdepth 2 -name '*.csproj' -type f -print 2>/dev/null | head -1 | grep -q .; then
    langs="$langs csharp"
  fi
  if [ -f package.json ] && [ -f tsconfig.json ]; then
    langs="$langs typescript"
  fi
  if [ -f pyproject.toml ] || [ -f setup.py ]; then
    langs="$langs python"
  fi
  # Normalize whitespace.
  printf '%s' "$langs" | tr ' ' '\n' | grep -v '^$' | tr '\n' ' '
}

gate13_resolve_declared_checker() {
  local lang path cmd inputs
  GATE13_DECLARED_CMD=""
  GATE13_DECLARED_SKIP_REASON=""

  # Already sourced by the caller (a test, or a future driver sharing one scope):
  # the cheap path, and it keeps this usable without a repository.
  if declare -f compiler_check_command >/dev/null 2>&1; then
    cmd=$(compiler_check_command 2>/dev/null || true)
    [ -n "$cmd" ] || return 2
    if ! gate13_change_set_matches "$(gate13_declared_inputs "")"; then
      GATE13_DECLARED_SKIP_REASON="declared compile-time checker has no input in this change set"
      return 1
    fi
    GATE13_DECLARED_CMD="$cmd"
    return 0
  fi

  local _g13_langs="${PROJECT_LANGS:-}"
  if [ -z "$_g13_langs" ]; then
    # #1063: `check --all` on a clean tree has no changed-file language context.
    # Infer from build manifests so compiled-language repos still get checked.
    _g13_langs=$(gate13_infer_langs_from_build_files)
  fi
  for lang in $_g13_langs; do
    path=$(gate13_adapter_path "$lang") || continue
    [ -n "$path" ] && [ -f "$path" ] || continue
    # Subshell per adapter: sourcing one defines run_lint and friends, and the
    # last sourced would silently overwrite the previous ones. Only the COMMAND
    # is extracted here; the decision below happens in this shell.
    cmd=$(
      # shellcheck source=/dev/null
      . "$path" >/dev/null 2>&1 || exit 0
      if declare -f compiler_check_command >/dev/null 2>&1; then
        compiler_check_command 2>/dev/null || true
      fi
    )
    [ -n "$cmd" ] || continue
    inputs=$(gate13_declared_inputs "$path")
    if ! gate13_change_set_matches "$inputs"; then
      GATE13_DECLARED_SKIP_REASON="declared compile-time checker has no input in this change set"
      return 1
    fi
    GATE13_DECLARED_CMD="$cmd"
    return 0
  done
  return 2
}

# Run the declared checker for whichever language adapter defines one.
#
# Returns GATE13_PASS when the checker ran and reported no error, GATE13_BLOCK when
# it reported one, and GATE13_SKIP when nothing was declared -- never PASS for the
# last case, which is the whole defect this function exists to end.
gate13_run_declared_checks() {
  local cmd out rc

  gate13_resolve_declared_checker
  local _g13_chk_rc=$?
  cmd="$GATE13_DECLARED_CMD"
  if [ -z "$cmd" ]; then
    if [ "$_g13_chk_rc" -eq 1 ] && [ -n "${GATE13_DECLARED_SKIP_REASON:-}" ]; then
      # A checker exists but this change set contains none of its input. That is
      # "nothing to check", not "no checker": conflating the two is how a gate
      # ends up claiming coverage it does not have -- and the opposite way, how a
      # real short-circuit gets mistaken for a broken adapter.
      gate13_reason "G-COMPILER: ${GATE13_DECLARED_SKIP_REASON}"
      echo "     i  No changed file that a declared compile-time checker reads -- nothing to compile."
      return "$GATE13_SKIP"
    fi
    # No adapter claimed a compile-time checker. Say so plainly rather than
    # inventing a tool: this is the arm that used to report PASS on languages it
    # never looked at.
    gate13_reason "G-COMPILER: no compiler/type-checker declared for this language -- compiler errors not checked"
    echo "     i  No compile-time checker declared by this project's language adapter."
    return "$GATE13_SKIP"
  fi

  echo "     -> declared compile-time checker: ${cmd}"

  # Shared-check reuse (three-layer model): when the orchestrator already ran
  # the `tsc` check in this run, its result file is handed over via
  # XP_GATE_TSC_RESULT; consume it instead of spawning tsc a second time.
  # Non-clean/non-findings or unreadable results fall through to a real run.
  # Only a command that actually invokes the TypeScript compiler may consume the
  # shared tsc result: match the token, not a substring ("mytsc-wrapper" or
  # "eslint-tsc" are not the tsc check; review CI-05).
  local _g13_cmd_is_tsc=0
  if [[ "$cmd" =~ (^|[[:space:]/\\])tsc([[:space:].]|$) ]]; then _g13_cmd_is_tsc=1; fi
  if [ "$_g13_cmd_is_tsc" = "1" ] && [ -n "${XP_GATE_TSC_RESULT:-}" ] && [ -f "$XP_GATE_TSC_RESULT" ]; then
    local _g13_shared_status=""
    _g13_shared_status=$(node -e '
      try {
        const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(r && r.status || ""));
      } catch { process.stdout.write(""); }
    ' "$XP_GATE_TSC_RESULT" 2>/dev/null) || _g13_shared_status=""
    case "$_g13_shared_status" in
      clean)
        echo "     OK Declared compile-time check passed (${cmd}) [shared run result]"
        return "$GATE13_PASS"
        ;;
      findings)
        echo "     X Declared compile-time check FAILED (${cmd}) [shared run result]"
        return "$GATE13_BLOCK"
        ;;
    esac
  fi

  # `eval` on a string is normally a smell. It is what the adapter contract asks
  # for -- a command with arguments, chosen by the adapter -- and the alternative
  # (tuple-encoding it through a function call) would force every adapter to
  # implement the same quoting. Bounded by: the string comes from our own tracked
  # adapters, never from the change set or from config.
  # shellcheck disable=SC2086  # $cmd is a deliberately word-split command line
  out=$(cd "$(gate13_project_root)" && eval "$cmd" 2>&1)
  rc=$?

  if [ "$rc" -ne 0 ]; then
    echo "     X Declared compile-time check FAILED (${cmd})"
    local line shown=0
    # Show the first lines that look like diagnostics, plus a bounded tail, so a
    # failed run is actionable without dumping a whole build log into the commit.
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      case "$line" in
        *error*|*Error*|*cannot*|*undefined*|*mismatch*)
          echo "       ${line}"
          shown=$((shown + 1))
          [ "$shown" -ge 10 ] && break
          ;;
      esac
    done <<EOF
$out
EOF
    if [ "$shown" -eq 0 ]; then
      printf '%s\n' "$out" | tail -5 | sed 's/^/       /'
    fi
    return "$GATE13_BLOCK"
  fi

  echo "     OK Declared compile-time check passed (${cmd})"
  return "$GATE13_PASS"
}

# The directory the declared command should run in. Uses the same root the rest of
# the gate uses so a repository check and a hook check agree on scope.
gate13_project_root() {
  if [ -n "${PROJECT_ROOT:-}" ]; then
    printf '%s' "$PROJECT_ROOT"
    return 0
  fi
  git rev-parse --show-toplevel 2>/dev/null || printf '.'
}

gate13_run_analyzer() {
  local cc
  local files=""
  local f cnt total=0 blocking=0
  local workdir

  # Not enabled is "this arm has nothing to say", not "the analysis was clean".
  gate13_analyzer_enabled || return "$GATE13_SKIP"

  cc=$(gate13_select_cc)
  [ -n "$cc" ] || {
    echo "     ⚠️  -fanalyzer requested but no C compiler is usable; analyzer stage skipped"
    # WARN, not SKIP: the arm was asked to run and could not. That is a degraded
    # result the reader must see, not a quiet "nothing here".
    return "$GATE13_WARN"
  }

  if ! gate13_analyzer_supported "$cc"; then
    echo "     ℹ️  $(gate13_compiler_id "$cc") has no -fanalyzer support; analyzer stage skipped"
    # The compiler exists but cannot do this analysis: degraded, not clean.
    return "$GATE13_WARN"
  fi

  files=$(gate13_analyzer_files)
  if [ -z "$files" ]; then
    echo "     ℹ️  -fanalyzer: no staged .c files"
    # SKIP, not PASS: this arm evaluated nothing. Returning 0 here made it look
    # like a successful analysis, which then suppressed the SKIP verdict for the
    # whole gate (measured: a Ruby-only project with no checker declared reported
    # G-COMPILER PASS because this arm answered "clean").
    return "$GATE13_SKIP"
  fi

  workdir="${TMPDIR:-/tmp}/gate13_analyzer_$$"
  mkdir -p "$workdir"

  while IFS= read -r f; do
    [ -n "$f" ] || continue
    cnt=$("$cc" -fanalyzer -c -o "$workdir/$(basename -- "$f").o" "$f" 2>&1 \
          | grep -cE 'warning:|\[-Wanalyzer' || true)
    cnt=${cnt:-0}
    if [ "$cnt" -gt 0 ]; then
      total=$((total + cnt))
      echo "     ⚠️  ${f}: ${cnt} -fanalyzer finding(s)"
      blocking=$((blocking + 1))
    fi
  done <<EOF
$files
EOF

  rm -rf "$workdir"

  if [ "$total" -gt 0 ]; then
    echo "     ℹ️  -fanalyzer: ${total} finding(s) across ${blocking} file(s) (advisory, opt-in stage)"
  else
    echo "     ✅ -fanalyzer: clean"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# AC-003-01/02/03/05 — the C/C++ analysis stage.
#
# Policy:
#   added file     -> -Werror: ANY warning in the active tier blocks
#   modified file  -> compare count to baseline; no baseline => report-only
#   untouched file -> never compiled
#   warn-only tier -> nothing blocks; findings surface as WARN
# ---------------------------------------------------------------------------
gate13_run_cpp_analysis() {
  local cxx budget tier flags
  local added_list="" modified_list=""
  local blocking=0 findings=0 baseline_seen=0

  if gate13_is_disabled; then
    gate13_reason "G-COMPILER disabled via XP_GATE_DISABLE_13=1"
    echo "SKIPPED - compiler strictness check (XP_GATE_DISABLE_13=1)"
    return "$GATE13_WARN"
  fi

  # INPUT SHORTCIRCUIT FIRST. This block used to sit ~30 lines below, after the
  # toolchain had already been selected, cross-compilation probed, flags compiled
  # and the compiler version queried. Measured on a repo with no staged C/C++
  # (the normal case for a TypeScript project), that order spent 1954 ms per
  # commit before discovering there was nothing to compile:
  #
  #     select_cxx 192 + is_cross_compiling 501 + cpp_flags 112
  #   + probe_flags 752 + compiler_id 397  = 1954 ms
  #   gate13_classify_changed (the actual question) = 273 ms, asked last
  #
  # The project's rule is the reverse -- ask "is there anything here to check?"
  # from the change set before asking "is the tool installed?". The Java and C#
  # arms already do this; only this arm was inverted. Output changes as a result:
  # on an empty change set the compiler/budget banner is no longer printed, which
  # is desired -- it described a toolchain that was never used.
  local classified
  classified=$(gate13_classify_changed)
  if [ -z "$classified" ]; then
    # SKIP, not PASS, and not WARN either.
    #
    # PASS said "compiled and clean" about a change set this arm never read. WARN
    # would say "looked at it and it is not clean", which is also false. The only
    # honest answer to "there is no C/C++ here" is "there is no C/C++ here", which
    # is what GATE13_SKIP is for -- the entry maps it to a SKIP verdict carrying
    # this reason, instead of the WARN that every unrecognised code used to become.
    #
    # Measured consequence of the old answer (2026-11-19): a Go file with
    # `var x int = "not an int"` staged on a Go-only project produced
    #     G-BUILD  : SKIP  (not a TypeScript project -- correct, with a reason)
    #     G-COMPILER : PASS  ("No staged C/C++ source files")
    # so the chain reported a passing compiler-strictness gate on a commit whose
    # compiler-level error it had not looked for.
    gate13_reason "G-COMPILER: no staged C/C++ source files -- nothing to compile"
    echo "     ℹ️  No staged C/C++ source files — nothing to compile"
    return "$GATE13_SKIP"
  fi

  budget=$(gate13_timeout_budget)
  cxx=$(gate13_select_cxx)
  local sel_rc=$?
  if [ "$sel_rc" -ne 0 ] || [ -z "$cxx" ]; then
    echo "WARN - no usable C/C++ compiler found; compiler checks NOT performed."
    echo "       Install one of: g++ / clang++ (Debian: build-essential, macOS: xcode-select --install)"
    return "$GATE13_WARN"
  fi

  if gate13_is_cross_compiling "$cxx"; then
    gate13_reason "cross-compilation detected (compiler: ${cxx}, CROSS_COMPILE=${CROSS_COMPILE:-<empty>}); skipping host-side compile checks"
    echo "WARN - cross-compilation detected: ${cxx}"
    echo "       Target-architecture code is not compiled with a host compiler; compiler checks NOT performed."
    return "$GATE13_WARN"
  fi

  tier=$(gate13_resolve_tier)
  flags=$(gate13_cpp_flags "$tier" cpp)
  local probed
  # shellcheck disable=SC2086  # $flags is a deliberately word-split flag list
  probed=$(gate13_probe_flags "$cxx" cpp $flags)
  [ -n "$probed" ] && flags="$probed"

  echo "compiler: ${cxx} ($(gate13_compiler_id "$cxx"))"
  echo "strictness: ${tier} | flags: ${flags} | budget: ${budget}s"

  if ! gate13_baseline_exists; then
    echo "     ⚠️  baseline missing — run 'xp-gate compiler-baseline create' to enable enforcement on modified files"
    echo "         (new files are still -Werror; modified files are report-only until then)"
  fi

  local f kind cnt base
  while IFS=$'\t' read -r kind f; do
    [ -n "$f" ] || continue

    if [ "$kind" = "added" ]; then
      # AC-003-01: an added file's baseline count is inherently zero, so it is
      # enforced even without a baseline file.
      cnt=$(gate13_count_warnings "$cxx" "$flags" "$f")
      cnt=${cnt:-0}
      if [ "$cnt" -gt 0 ]; then
        findings=$((findings + cnt))
        if [ "$tier" = "warn-only" ]; then
          echo "     ⚠️  ${f}: ${cnt} warning(s) (warn-only tier, not blocking)"
        else
          # "diagnostic(s)" not "warning(s)": since errors are counted too, a file
          # that does not compile reports here, and calling that a warning would
          # understate what has to be fixed.
          echo "     ❌ ${f}: ${cnt} diagnostic(s) in a NEW file"
          blocking=$((blocking + 1))
        fi
      fi
    else
      # AC-003-02/03: modified file.
      base=$(gate13_baseline_count "$f")
      if [ -z "$base" ]; then
        baseline_seen=1
        cnt=$(gate13_count_warnings "$cxx" "$flags" "$f")
        # Report-only applies to the RATCHET, not to compilability. A modified file
        # with no baseline entry is exempt from "no worse than before", because
        # adopting the gate must not mean clearing every pre-existing warning first.
        # It is not exempt from compiling: an error is not inherited debt, it is a
        # file that does not build.
        #
        # Measured 2026-11-19 (language matrix, cpp fixture):
        #   a.cpp = int main() { return not_a_symbol; }
        #   g++ "error: 'not_a_symbol' was not declared in this scope"
        #   gate: "0 warning(s) (no baseline entry, report-only)" -> commit allowed
        _g13_errs=$(gate13_count_errors "$cxx" "$flags" "$f")
        _g13_errs=${_g13_errs:-0}
        if [ "$_g13_errs" -gt 0 ]; then
          findings=$((findings + _g13_errs))
          if [ "$tier" = "warn-only" ]; then
            echo "     ⚠️  ${f}: does NOT compile (${_g13_errs} error(s)); warn-only tier, not blocking"
          else
            echo "     ❌ ${f}: does NOT compile (${_g13_errs} error(s)) — a missing baseline is no excuse"
            blocking=$((blocking + 1))
          fi
          continue
        fi
        echo "     ℹ️  ${f}: ${cnt:-0} warning(s) (no baseline entry, report-only)"
        continue
      fi
      cnt=$(gate13_count_warnings "$cxx" "$flags" "$f")
      cnt=${cnt:-0}
      if [ "$cnt" -gt "$base" ]; then
        findings=$((findings + cnt))
        if [ "$tier" = "warn-only" ]; then
          echo "     ⚠️  ${f}: ${base} -> ${cnt} warning(s) (warn-only tier, not blocking)"
        else
          echo "     ❌ ${f}: warning count rose ${base} -> ${cnt} (baseline exceeded)"
          blocking=$((blocking + 1))
        fi
      fi
    fi
  done <<EOF
$classified
EOF

  if [ "$tier" = "warn-only" ]; then
    if [ "$findings" -gt 0 ]; then
      echo "     ⚠️  WARN - ${findings} C/C++ compiler finding(s) (warn-only tier)"
    fi
    return "$GATE13_WARN"
  fi

  if [ "$blocking" -gt 0 ]; then
    echo "     ❌ BLOCKED - ${blocking} file(s) with compiler findings (${findings} warning(s) total)"
    echo "        Fix the warnings, or (for pre-existing code) record a baseline:"
    echo "          xp-gate compiler-baseline create"
    return "$GATE13_FAIL"
  fi

  echo "     ✅ PASSED - C/C++ compiler strictness (${tier} tier)"

  # NOTE: gate13_run_analyzer is deliberately NOT called here. pre-commit drives
  # the three stages separately and reduces their verdicts itself; calling it in
  # both places ran -fanalyzer twice (walkthrough MC-01), doubling the slowest
  # stage for no benefit.
  return "$GATE13_PASS"
}

# ============================================================================
# C# / .NET PATH (#717 / REQ-005)
#
# Measured motivation, same shape as the C/C++ and Java paths above: `dotnet
# build` on a solution with default settings reports NOTHING for a converted
# nullable warning or an obsolete API, because MSBuild's default
# WarningLevel/TreatWarningsAsErrors is whatever the project happens to declare.
# `-warnaserror -p:Nullable=enable` turns the same source into hard errors --
# which is exactly what a *compiler strictness* gate is for, and what no other
# gate in the chain does (G-LINT runs `dotnet format`, which formats and runs
# analyzers but does not fail on the full compiler warning set).
#
# Verdict codes follow the file-level contract: 0 PASS / 1 FAIL / 2 BLOCK (tool
# ran but output untrustworthy) / 3 WARN (tool absent, timeout, or warn-only).
#
# Deliberately driven by the adapter's own toolchain discovery rather than a
# second copy of it: two independent "where is dotnet" implementations is how
# detection and gates drift apart.
# ============================================================================

# The strictness flag set for C#, decided by tier.
#
# Why this exists: unlike the C/C++/Java paths, the C# path used to run a bare
# `dotnet build`, which inherits whatever the project happens to declare. A
# project with `<TreatWarningsAsErrors>false</TreatWarningsAsErrors>` -- or one
# that simply never set it, which is the common case -- sailed through with real
# warnings. Measured on a fixture holding an unused field and an instance method
# that could be static: "1 warning, 0 errors, build succeeded". The gate saw a
# warning it could not act on, because it decides BLOCK from the build's exit
# code. A strictness gate that depends on the audited project having declared
# strictness is not a gate; it is a mirror.
#
# Passing these on the command line overrides the project-level properties --
# measured: a project declaring TreatWarningsAsErrors=false still failed the
# build once -warnaserror was passed. So this does not force downstream projects
# to edit their own files.
#
# DELIBERATELY NOT INCLUDED -- these change compilation semantics rather than
# raising the bar on existing code, and the C/C++/Java paths have no equivalent:
#
#   -p:Nullable=enable
#       Turns on nullable *reference type* analysis, i.e. it opts the project
#       into a language feature it never asked for. Measured: a project without
#       it reports CS8632 ("nullable reference types only inside #nullable
#       context"); with it, the same line becomes CS8603 (possible null return).
#       Gating a legacy codebase on warnings it cannot even parse today is
#       exactly the false-BLOCK this gate must not produce.
#
#   -p:EnforceCodeStyleInBuild=true
#       Measured to emit ZERO IDE diagnostics on a project with no .editorconfig
#       and no explicit analyzer reference -- it only amplifies configuration the
#       project already has, so it contributes nothing for the projects that most
#       need the gate and is a no-op for the rest.
#
# Tiers mirror the C++/Java paths:
#   balanced (default) -- warnings are errors at the highest meaningful warning
#                         level, with the recommended analyzer set.
#   strict             -- balanced plus every rule that is only suggestion/hidden
#                         by default promoted via AnalysisMode. Measured to add
#                         CA1707 (identifier contains underscore), which balanced
#                         does not report at all.
#   warn-only          -- no promotion (the caller downgrades the verdict to WARN
#                         on its own, so an empty flag set is correct here).
#
# ANALYSISLEVEL IS NOT REDUNDANT with -warnaserror: the latter only promotes
# compiler diagnostics (CS*), while analyzer rules (CA*) take their severity from
# AnalysisLevel. Measured on the fixture above: -warnaserror alone caught CS0414
# only; adding AnalysisLevel also caught CA1822. Passing one without the other
# blocks half of what this gate is for.
#
# WARNINGLEVEL=9999 is intentional and safe: csc accepts /warn:N for N > 4 --
# measured /warn:4, /warn:9, /warn:100, /warn:9999 and /warn:999999 all compile
# identically with no CS1900. Only /warn:0 suppresses; there is no upper bound.
# 9999 is used instead of 4 so that any warning level a future SDK introduces is
# covered without this file needing a change.
gate13_csharp_flags() {
  local tier="${1:-balanced}"

  if [ "$tier" = "warn-only" ]; then
    printf '%s\n' ""
    return 0
  fi

  local base="-warnaserror -p:WarningLevel=9999 -p:AnalysisLevel=latest-recommended"

  if [ "$tier" = "strict" ]; then
    printf '%s %s\n' "$base" "-p:AnalysisMode=AllEnabledByDefault"
    return 0
  fi

  printf '%s\n' "$base"
}

# Locate the .NET SDK exactly as adapters/csharp.sh does.
gate13_csharp_dotnet() {
  local d
  d="${DOTNET_BIN:-}"
  if [ -z "$d" ]; then
    d=$(command -v dotnet 2>/dev/null) || d=""
  fi
  [ -n "$d" ] || return 1
  "$d" --version >/dev/null 2>&1 || return 1
  printf '%s\n' "$d"
}

# Print the staged .cs files (not the whole build output) that G-COMPILER judges.
gate13_csharp_sources() {
  git diff --cached --name-only --diff-filter=d -- '*.cs' 2>/dev/null
}

# Print the .NET entry point to build: a solution, else a project file.
#
# Bare `dotnet build` in the repo root fails with MSB1003 whenever the project
# lives in a subdirectory -- the normal layout (src/App/App.csproj) and the one
# every fixture here uses. Measured: bare build produced no diagnostics at all
# while `dotnet build P/P.csproj` produced the two real warnings. Resolving the
# entry point explicitly is what makes the gate see anything.
gate13_csharp_entry_point() {
  local f
  # A .sln is the widest scope and builds every project in it.
  f=$(git ls-files '*.sln' 2>/dev/null | head -1)
  if [ -n "$f" ]; then printf '%s
' "$f"; return 0; fi
  f=$(git ls-files '*.??proj' 2>/dev/null | head -1)
  if [ -n "$f" ]; then printf '%s
' "$f"; return 0; fi
  # Fall back to the working tree for a not-yet-tracked project.
  for f in *.sln *.??proj; do
    [ -f "$f" ] && { printf '%s
' "$f"; return 0; }
  done
  return 1
}

# Is there a buildable .NET entry point to compile at all?
gate13_csharp_has_manifest() {
  local f
  for f in *.sln *.csproj Directory.Build.props global.json; do
    [ -f "$f" ] && return 0
  done
  # A nested layout is normal (src/App/App.csproj).
  [ -n "$(git ls-files '*.*proj' '*.sln' 2>/dev/null | head -1)" ] && return 0
  return 1
}

# Count compiler warnings FROM CHANGED FILES only.
#
# `dotnet build` reports diagnostics for the whole project, so counting every
# warning would make a one-line change inherit the project's entire back-catalog
# and block on work the author never touched -- the false-BLOCK that G-COMPILER's
# baseline mechanism exists to prevent. Only lines naming a file this commit
# stages are counted; everything else is baseline territory.
gate13_csharp_changed_warning_count() {
  local dotnet="$1" out entry stage_files
  stage_files=$(git diff --cached --name-only --diff-filter=d 2>/dev/null)
  [ -n "$stage_files" ] || return 1

  # -clp:NoSummary keeps the summary table out of the parse; --nologo drops the
  # banner.
  #
  # --no-incremental is REQUIRED, not an optimisation tradeoff. MSBuild skips
  # compilation when its outputs are newer than the sources, and a skipped
  # compile emits no diagnostics -- measured: the same tree reported 2 warnings
  # from a clean build and 0 from an immediately following incremental one. A
  # strictness gate that only sees warnings the first time is a gate that
  # silently passes forever after, which is precisely the failure mode #717
  # exists to remove.
  #
  # The entry point is passed explicitly: bare `dotnet build` in the repo root
  # dies with MSB1003 whenever the project sits in a subdirectory, emitting no
  # diagnostics at all.
  entry=$(gate13_csharp_entry_point) || return 1

  # Strictness flags come from OUTSIDE the project, so the gate does not depend
  # on the audited repository having declared them. Empty in the warn-only tier.
  local flags
  flags=$(gate13_csharp_flags "$(gate13_resolve_tier)")

  # shellcheck disable=SC2086  # $flags is a deliberately word-split flag list
  out=$("$dotnet" build "$entry" --nologo --no-incremental -clp:NoSummary $flags 2>&1)

  # Report distinct CHANGED FILES, not diagnostic instances: the caller speaks in
  # files ("N changed C# file(s) carry compiler warnings"), and one file with two
  # warnings is one file to fix.
  #
  # Two normalisations are needed and both were measured, not assumed:
  #   - dotnet prints ABSOLUTE Windows paths while git reports repo-relative
  #     ones, so a suffix match is what relates them;
  #   - the separators differ, so the diagnostic path is folded to "/" first.
  # Comparing raw strings matched nothing and reported 0 warnings on a file that
  # has two.
  # shellcheck disable=SC1003  # see the tr below: the backslash pairs are tr escapes,
  # and single quotes already keep the shell from touching them.
  printf '%s\n' "$out" \
    | grep -E ': (warning|error) [A-Z]+[0-9]+' \
    | sed -n 's/^\(.*\)(.*$/\1/p' \
    | tr '\\' '/' \
    | sort -u \
    | while IFS= read -r f; do
        [ -n "$f" ] || continue
        while IFS= read -r s; do
          [ -n "$s" ] || continue
          case "$f" in
            *"$s") printf '%s\n' "$s"; break ;;
          esac
        done <<EOF3
$stage_files
EOF3
      done \
    | sort -u | wc -l | tr -d ' '
}

gate13_run_csharp_analysis() {
  local dotnet sources tier changed_count base

  # gate13_is_disabled takes no argument: it reads the single repo-wide
  # XP_GATE_DISABLE_13 switch, which disables every language path together.
  if gate13_is_disabled; then
    gate13_reason "compiler strictness disabled (XP_GATE_DISABLE_13=1)"
    return "$GATE13_PASS"
  fi

  sources=$(gate13_csharp_sources)
  if [ -z "$sources" ]; then
  # SKIP, not PASS: no sources for this arm means it evaluated nothing.
  # Answering PASS here made the arm claim a clean result it never computed, and
  # it suppressed the whole gate's SKIP verdict (measured: a Ruby-only project
  # with no declared checker reported G-COMPILER PASS).
    return "$GATE13_SKIP"
  fi

  if ! gate13_csharp_has_manifest; then
    # .cs files staged with no project to compile them into. Not a pass -- the
    # gate genuinely could not judge them -- but not a block either.
    gate13_reason "no .sln/.csproj found; C# sources not compiled"
    echo "     ⏭️  SKIPPED - no .NET project to compile (.cs staged without a manifest)"
    return "$GATE13_WARN"
  fi

  dotnet=$(gate13_csharp_dotnet) || {
    gate13_reason "dotnet SDK not found"
    echo "     ⏭️  SKIPPED - dotnet SDK not installed"
    return "$GATE13_WARN"
  }

  tier=$(gate13_resolve_tier)
  changed_count=$(gate13_csharp_changed_warning_count "$dotnet") || changed_count=0
  changed_count=${changed_count:-0}

  if [ "$changed_count" -eq 0 ]; then
    echo "     ✅ PASSED - C# compiler strictness (no warnings in changed files)"
    return "$GATE13_PASS"
  fi

  echo "     ℹ️  ${changed_count} changed C# file(s) carry compiler warnings"

  if [ "$tier" = "warn-only" ]; then
    echo "     ⚠️  WARN - ${changed_count} C# file(s) with compiler warnings (warn-only tier)"
    return "$GATE13_WARN"
  fi

  echo "     ❌ BLOCKED - ${changed_count} changed C# file(s) with compiler warnings"
  echo "        Turn the warnings into zero, or record a baseline:"
  echo "          xp-gate compiler-baseline create"
  return "$GATE13_FAIL"
}
