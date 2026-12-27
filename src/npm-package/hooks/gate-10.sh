# shellcheck shell=bash
# ============================================================================
# GATE 10: Semgrep SAST Security Scan
# Detects security vulnerabilities (SQL injection, XSS, etc.) in staged files
# Tool: semgrep -- https://semgrep.dev
# ============================================================================

 2>&1 echo ""
 2>&1 echo "→ Gate 10: Semgrep SAST Security Scan..."
GATE_10_START=$(gate_start_ms)

GATE_10_STATUS=""
# #536: audit trail for "did this commit actually get scanned?". The report
# surfaces reason + scanned_files so a non-scan never reads as a clean PASS.
#
# GATE_10_REASON and GATE_10_SCANNED_FILES are consumed by the sourcing parent
# (pre-commit builds its report JSON from them after `source gate-10.sh`), not
# inside this file. The linter checks one file at a time and cannot see the
# consumer, so each assignment is flagged SC2034 "appears unused" -- which
# blocks Gate 1 for any repo that vendors this adapter, because that repo's own
# lint pass runs over the vendored copy (#548). Each assignment carries a
# scoped directive with that reason stated at the site.
#
# Consumed by the sourcing parent (pre-commit report JSON), not here.
# shellcheck disable=SC2034
GATE_10_REASON=""
# Consumed by the sourcing parent (pre-commit report JSON), not here.
# shellcheck disable=SC2034
GATE_10_SCANNED_FILES=0

# ---------------------------------------------------------------------------
# Which path runs semgrep: the sastd daemon (fast) or a direct invocation.
#
# A direct `semgrep scan` costs ~9s on Windows, and the bill is almost entirely
# Python import tax: `--version` alone takes 4-5s because semgrep's CLI eagerly
# imports commands.ci -> app.auth -> telemetry -> opentelemetry -> requests ->
# urllib3. Paying that once per machine in a resident process is the point of
# sastd (measured: a second in-process import costs 0ms).
#
# GATE_10_SEMGREP_PATH records what actually happened, so a reader of the report
# can tell a fast run from a degraded one without timing it.
#
# The daemon exists but is NOT the default. It is opt-in via XP_GATE_SASTD=on,
# and `auto` resolves to direct on purpose -- see the `auto` case below, which
# records the measurement that made the default a direct scan. Everything here is
# a switch plus a report field; with the default settings the gate behaves exactly
# as it did before the daemon was written.
# ---------------------------------------------------------------------------
# Consumed by the sourcing parent (pre-commit report JSON), not here.
# shellcheck disable=SC2034
GATE_10_SEMGREP_PATH="direct"
# Set to 1 when sastd was requested but unusable, so "we fell back" is a fact in
# the report rather than an inference from a missing log line. Never set when the
# daemon was not requested at all -- a plain direct run is not a degraded run.
# Consumed by the sourcing parent (pre-commit report JSON), not here.
# shellcheck disable=SC2034
GATE_10_SASTD_DEGRADED=0

# shellcheck disable=SC2034
case "${XP_GATE_SASTD:-direct}" in
  off|direct|0|false|"")
    # Explicitly or implicitly off: the direct path. Not a degradation.
    GATE_10_SEMGREP_PATH="direct"
    ;;
  auto)
    # `auto` deliberately does NOT select the daemon. It was meant to mean "use one
    # if available", but measurement killed that default: with Gate 10's real
    # ruleset (p/security-audit, 225 rules) the daemon saves ~20% in steady state
    # (6.6-6.9s -> 5.2-5.4s) and is SLOWER end to end (10.5s -> 14.6s), because each
    # gate run is a fresh process that pays the daemon's own startup without
    # amortising it over a second call. Making that the automatic choice would tax
    # every user for a benefit most of them never see.
    #
    # `auto` therefore behaves as "off" but says so through the `path` field, and it
    # never sets degraded -- a plain direct run is not a degraded run.
    GATE_10_SEMGREP_PATH="direct"
    ;;
  on|1|true)
    # Opt-in only. The user asserted a daemon SHOULD be here; whether one actually
    # answers can only be known after the probe, so the degrade flag is set there.
    # Setting it at parse time would report a failure before anything has failed.
    # This is the branch that must never become "skip the scan and call it a pass".
    GATE_10_SEMGREP_PATH="daemon"
    ;;
  *)
    # An unrecognised value is a configuration mistake, not a reason to scan
    # less. Use the direct path and name the value so it can be fixed.
    GATE_10_SEMGREP_PATH="direct"
    GATE_10_SASTD_DEGRADED=1
    echo "     ⚠️  XP_GATE_SASTD='${XP_GATE_SASTD}' is not recognised (expected off|auto|on) — using direct semgrep" >&2
    ;;
esac

# ============================================================================
# SEMGREP RULESET CACHE
#
# `--config=p/security-audit` is a REGISTRY name: semgrep fetches the ruleset
# from semgrep.dev on every invocation. Nothing local is reused (~/.semgrep is
# settings only), so the gate waits on the network on every commit.
#
# Measured over the 420 gate-10 rows in .xp-gate/audit.jsonl:
#     p10 314 ms | p50 10231 ms | p90 180118 ms | mean 43620 ms
#     243 runs <= 15 s, but 106 over 60 s and 42 at the 180 s timeout.
# The distribution is bimodal and the long half is not analysis. ABBA on this
# machine, one small file, alternating arms:
#     A registry, network up    : 5498 ms / 5370 ms   (spread 2.4%)
#     B registry, network DOWN  : 108926 ms / 108791 ms (spread 0.1%)
# A 20x effect with near-zero within-arm spread. The 109 s is urllib3 retry
# backoff (MaxRetryError) against semgrep.dev, not scanning.
#
# Fetching the ruleset ONCE and passing the FILE removes the network entirely:
#     local file, network up   : 5578 ms
#     local file, network DOWN : 5754 ms
# So the offline case drops 109 s -> 5.8 s, the online case is unchanged within
# noise, and verdicts are identical (a command-injection file reports 1 finding
# either way).
#
# The ruleset is a plain YAML document served at https://semgrep.dev/c/<name>
# (measured: 492566 bytes for p/security-audit).
#
# STALENESS IS THE RISK, and it is handled explicitly rather than ignored:
#   - a cache younger than XP_GATE_SEMGREP_RULES_TTL_H (default 168 = 7 days) is
#     used as-is;
#   - an older cache is refreshed, and if the refresh fails the stale copy is
#     still used BUT the gate announces it, because "checked with week-old rules"
#     and "checked with current rules" are different claims and the operator has
#     to be able to tell them apart;
#   - no cache and no network falls back to the registry NAME so semgrep fails on
#     its own terms and the existing runtime-error arm reports SKIP. A gate that
#     cannot load rules must never PASS.
#
# The cache only ever holds a fetched document. It is not a place to hand-edit a
# ruleset and then be graded against it.
# @@RULES-RESOLVER-START@@
gate10_rules_cache_dir() {
  printf '%s' "${XP_GATE_SEMGREP_RULES_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/xp-gate/semgrep-rules}"
}

# Download one registry ruleset to a file. Returns non-zero on any failure so the
# caller can decide, rather than leaving a truncated file behind that semgrep
# would reject as an unparseable config.
gate10_download() {
  local ruleset="$1" dest="$2" url tmp
  # p/security-audit -> https://semgrep.dev/c/p/security-audit
  url="https://semgrep.dev/c/${ruleset}"
  tmp="${dest}.part.$$"
  if command -v curl >/dev/null 2>&1; then
    # --fail so an HTTP error is a non-zero exit instead of an HTML body written
    # to a file named .yml. Bounded timeouts: an unreachable registry must cost
    # seconds, not the 109 s urllib3 backoff this whole block exists to avoid.
    curl -fsS --max-time 30 --connect-timeout 10 -o "$tmp" "$url" 2>/dev/null || { rm -f "$tmp"; return 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 30 -O "$tmp" "$url" 2>/dev/null || { rm -f "$tmp"; return 1; }
  else
    return 1
  fi
  # A ruleset is a YAML document whose top level is a `rules:` list. Validate
  # before installing, so a captive-portal page can never become the ruleset.
  if [ ! -s "$tmp" ] || ! grep -q '^rules:' "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$dest" 2>/dev/null || { rm -f "$tmp"; return 1; }
  return 0
}

# Resolve a registry name to a local file when possible.
#
# Prints the path to use for --config. Falls back to the registry name itself
# when no usable cache exists, which keeps semgrep's own diagnostics intact.
# #939: `gate10_resolve_ruleset` returns POSIX paths, but `semgrep` is a NATIVE
# Windows binary under Git-Bash/MSYS: it resolves a leading `/` to `<current
# drive>:\`, so `/c/Users/...` becomes `\c\Users\...` and semgrep reports
#
#     WARNING: unable to find a config; path `\c\Users\...` does not exist
#     invalid configuration file found (2 configs were invalid)
#
# then exits 7, and Gate 10 can only say "nothing to judge" -- on every commit, for
# every language. `lib/native-path.sh` already decides this by reading the
# binary's magic bytes (ELF vs MZ), which is the only evidence that separates
# "this host is WSL" from "this consumer is a Windows binary".
_xp_g10_dir="${BASH_SOURCE[0]%/*}"
if [ -f "$_xp_g10_dir/../lib/native-path.sh" ]; then
  # shellcheck source=githooks/lib/native-path.sh
  . "$_xp_g10_dir/../lib/native-path.sh"
fi
unset _xp_g10_dir

# Convert a ruleset path for the semgrep binary this host actually runs.
#
# A no-op on Linux and on a Linux semgrep under WSL; on MSYS/Windows it produces
# the `C:/...` form the executable can open. Returns the input unchanged when the
# helper is unavailable, so a missing library degrades to today's behaviour rather
# than to an empty argument.
gate10_native_ruleset_path() {
  local _p="$1"
  if declare -F to_native_path >/dev/null 2>&1; then
    # NATIVE_PATH_CONSUMER is read by the helper to decide whether conversion is
    # needed at all; the binary's own header is the evidence it uses.
    NATIVE_PATH_CONSUMER="${SEMGREP_CMD:-semgrep}" to_native_path "$_p"
    return 0
  fi
  printf '%s' "$_p"
}

# A cached ruleset is only trusted when it still looks like a ruleset YAML
# document: a non-empty file whose first content line declares the top-level
# `rules:` list. The download path validates this once, but the file sits in a
# user-writable cache for a week; re-check it before handing it to semgrep as
# --config so a poisoned/stale/garbage cache cannot silently weaken the scan
# (and the file is not accepted on its mere presence).
gate10_rules_file_ok() {
  local f="$1"
  [ -s "$f" ] && grep -q '^rules:' "$f" 2>/dev/null
}

gate10_resolve_ruleset() {
  local ruleset="$1" dir file ttl now age_days
  dir=$(gate10_rules_cache_dir)
  # Registry names contain '/', so flatten them: p/security-audit ->
  # p__security-audit.yml. A flat name keeps the cache portable and greppable.
  file="$dir/$(printf '%s' "$ruleset" | tr '/' '_').yml"
  ttl="${XP_GATE_SEMGREP_RULES_TTL_H:-168}"

  if [ -f "$file" ] && gate10_rules_file_ok "$file"; then
    now=$(date +%s)
    local mtime
    mtime=$(stat -c %Y "$file" 2>/dev/null || stat -f %m "$file" 2>/dev/null || echo 0)
    age_days=$(( (now - mtime) / 86400 ))
    if [ "$mtime" -gt 0 ] && [ "$age_days" -lt "$ttl" ]; then
      printf '%s' "$file"
      return 0
    fi
    # Stale: try to refresh, and fall back to the stale copy with a warning.
    if gate10_download "$ruleset" "$file" 2>/dev/null; then
      printf '%s' "$file"
      return 0
    fi
    echo "     ⚠️  semgrep ruleset cache is ${age_days}d old and could not be refreshed;" >&2
    echo "        scanning with the cached ruleset (${file##*/})." >&2
    printf '%s' "$file"
    return 0
  fi

  # No cache: fetch once. This is the only path that pays a network round trip,
  # and it happens once per TTL rather than once per commit.
  if mkdir -p "$dir" 2>/dev/null && gate10_download "$ruleset" "$file" 2>/dev/null; then
    printf '%s' "$file"
    return 0
  fi

  # Nothing local and nothing fetchable: hand the registry name back so semgrep
  # fails visibly and the runtime-error arm reports SKIP with its own output.
  printf '%s' "$ruleset"
  return 0
}
# @@RULES-RESOLVER-END@@


# --- Telemetry: never let an upload be the gate's runtime -------------------
#
# This file's own header already named telemetry as part of the import chain
# behind semgrep's ~9s startup -- and then never disabled it. Measured
# 2026-11-19, one trivial file, ABBA-alternated so a time trend cannot explain it:
#
#     semgrep scan --config=auto ...            8095ms / 98595ms
#     SEMGREP_SEND_METRICS=off (same command)    402ms /   481ms
#
# A 20x difference that moves with the network. That is exactly the bimodal shape
# the audit journal had recorded all along and nobody read: of 445 credible
# sast-security rows, 184 finished under 2s (the metrics POST failed fast) and 225
# took over 10s (it hung), with the fastest at 191ms and the slowest at 247s.
# Gate 10 was the single largest p90 share in the chain -- 35.6% -- because its
# runtime was network wait, which is the one thing a commit gate may not spend
# time on.
#
# Default OFF. The override exists because a team may legitimately want its own
# semgrep metrics for central rule tuning; what must not be true is that
# contacting semgrep.dev is the DEFAULT for every commit on every checkout.
SEMGREP_SEND_METRICS="${XP_GATE_SEMGREP_METRICS:-off}"
export SEMGREP_SEND_METRICS
# Semgrep availability check
SEMGREP_CMD=""
if command -v semgrep >/dev/null 2>&1; then
  SEMGREP_CMD="semgrep"
elif [ -f "$HOME/.local/bin/semgrep" ]; then
  SEMGREP_CMD="$HOME/.local/bin/semgrep"
else
  # #572: Windows pip --user installs land in
  # %APPDATA%\Python\<ver>\Scripts\semgrep.exe, which git-bash does NOT inherit
  # on PATH -- so a working, installed semgrep read as "not installed" and this
  # SAST gate degraded to WARN on the platform the project is developed on.
  # The glob is expanded by the shell (one candidate per Python version) and
  # probed by EXIT CODE, never by parsing `semgrep --version` output: a broken
  # install can still print a plausible version string, and the probe must
  # distinguish "runnable" from "present".
  for candidate in "$HOME"/AppData/Roaming/Python/*/Scripts/semgrep.exe; do
    [ -f "$candidate" ] || continue
    if "$candidate" --version >/dev/null 2>&1; then
      SEMGREP_CMD="$candidate"
      break
    fi
  done
fi

if [ -z "$SEMGREP_CMD" ]; then
  echo "     ⚠️  WARN - semgrep not installed — SAST scanning unavailable"
  echo "     Install: brew install semgrep (macOS) | pip install semgrep (Linux) | pip install semgrep (Windows)"
  echo "     Pre-cache rules: semgrep --config=p/security-audit"
  echo "     Gate 10: SAST Security (WARN, semgrep not installed)"
  GATE_10_STATUS="WARN"
  # Consumed by the sourcing parent (pre-commit report JSON), not here.
  # shellcheck disable=SC2034
  GATE_10_REASON="tool_not_installed"
else
  # Get staged files filtered to Semgrep-supported languages.
  # #547 finding 3: ps1|psm1 were missing, so a PowerShell-only commit never
  # reached semgrep even when Gate 10 ran -- the SAST gate was simply absent
  # for that language.
  # #732: one shared extension list. This gate's literal had forgotten
  # mjs/cjs/mts/cts, so a .cjs file was never a candidate and a SKIP for "no
  # changed source files" was factually wrong about a file that HAD changed.
  # Three places to look, in order: the driver's own resolution ($GATE_DIR),
  # this file's own directory (covers a test that `source`s the gate directly,
  # where no driver ran and $GATE_DIR is unset), and the repo root.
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
  # A caller-supplied change set (pre-push scenario) wins; otherwise the staged index.
  if [ -n "${XP_STAGED_ACM+x}" ]; then
    SEMGREP_FILES=$(printf '%s\n' "${XP_STAGED_ACM}" | grep -E "$(xp_gate_ext_regex "$(xp_gate_source_exts semgrep)")" || true)
  else
    SEMGREP_FILES=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null | grep -E "$(xp_gate_ext_regex "$(xp_gate_source_exts semgrep)")" || true)
  fi

  if [ -z "$SEMGREP_FILES" ]; then
    echo "     ⏭️  SKIPPED - SAST (no supported language files changed)"
    GATE_10_STATUS="SKIP"
    # Consumed by the sourcing parent (pre-commit report JSON), not here.
    # shellcheck disable=SC2034
    GATE_10_REASON="no_supported_files"
  else
    # One path per line into an array. Quoting the newline-joined list would hand
    # semgrep ONE argument containing newlines -> "Invalid scanning root" once
    # >=2 files are staged (#490). Same defect class as the Gate 4 --files fix
    # (#457): an array is the only form that keeps spaces intact AND splits files.
    #
    # Each element gets a ./ prefix: a tracked path may legitimately start with
    # '-' (`git add -- ./-o.ts`), and bare in argv that element reads as an option
    # and rewrites the scan it was meant to constrain. ./ is a path to every
    # argument parser.
    #
    # The unquoted heredoc below expands $SEMGREP_FILES once, then feeds literal
    # lines to `read`; bash never rescans the result for separators. Its correct
    # reading rests on one property of the producer above, not of the loop:
    # `git diff --cached --name-only` terminates paths with LF and quotes control
    # by AC-490-04.
    #
    # #543: semgrep 1.171 ignores .semgrepignore ENTIRELY when files are passed
    # as explicit targets (measured: file target -> an ignored finding survives
    # every suppression form — ignore patterns, --exclude, --exclude-rule,
    # --project-root; directory target + --include -> the ignore file is honored,
    # proven fail-closed by removing it and watching the findings return). The
    # gate therefore passes each staged file's DIRECTORY as a target plus one
    # --include per staged basename. Coverage stays exact for the staged set
    # (verified: scanned == staged); the only widening is same-basename siblings
    # outside the staged set, which scan too — scanning MORE is the safe side.
    SEMGREP_ARGS=()
    SEMGREP_FILE_COUNT=0
    SEMGREP_DIRS_SEEN=$'\n'
    while IFS= read -r _semgrep_file; do
      [ -n "$_semgrep_file" ] || continue
      SEMGREP_FILE_COUNT=$((SEMGREP_FILE_COUNT + 1))
      SEMGREP_ARGS+=("--include=${_semgrep_file##*/}")
      # A repo-root file has no slash at all, so "%/*" returns it unchanged and
      # the old comment's assumption (`"./x.ts" strips to "./"`) never held:
      # the target became the FILE path dressed as a directory ("./x.ts").
      # Strip only when a slash is present; otherwise the target is the repo
      # root, spelled ".". Scanning "." widens the scan to the whole tree, which
      # is the safe side (see the note above) and is what a root-level staged
      # file requires in order to be analysed at all.
      case "$_semgrep_file" in
        */*) _semgrep_dir="./${_semgrep_file%/*}" ;;
        *)   _semgrep_dir="." ;;
      esac
      # #558: dedup must match WHOLE lines. The previous `case "$SEEN" in
      # *"$_semgrep_dir"*)` was an unanchored substring test: once
      # ./fastdl/tests was recorded, the parent ./fastdl matched it and was
      # never added as a target, so a staged fastdl/a.py contributed an
      # --include= with no directory to scan it in. Nothing errored and nothing
      # was reported -- the file was simply not analysed, which for a security
      # gate is the worst outcome: a silent net loss that looks like a pass.
      # Sibling prefixes (src/api vs src/app) collapsed the same way.
      case "$SEMGREP_DIRS_SEEN" in
        *$'\n'"$_semgrep_dir"$'\n'*) : ;;
        *) SEMGREP_ARGS+=("$_semgrep_dir"); SEMGREP_DIRS_SEEN="$SEMGREP_DIRS_SEEN$_semgrep_dir"$'\n' ;;
      esac
    done <<EOF
$SEMGREP_FILES
EOF

    # The verdict is parsed from the JSON with node (see below), so node is a
    # hard dependency of this gate — check it BEFORE spending a semgrep run
    # (#518 R2): without it we would silently SKIP every finding as
    # "unparseable" and lose the whole security net on minimal CI images.
    if ! command -v node >/dev/null 2>&1; then
      echo "     ⚠️  WARN - node is not installed — Gate 10 needs it to parse semgrep's JSON verdict"
      echo "     Install node (https://nodejs.org); without it SAST findings cannot be classified"
      echo "     ⏭️  SKIPPED - SAST (node not installed)"
      GATE_10_STATUS="SKIP"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_10_REASON="tool_not_installed"
    else

    # Run semgrep with JSON output. stdout and stderr are captured SEPARATELY:
    # --json writes findings to stdout, progress/summary lines to stderr, and the
    # old `2>&1` merge poisoned the very JSON the verdict now depends on (#518).
    # SEMGREP_OUTPUT keeps its name and role — what the tool said, printed on the
    # SKIP path (AC-475-04).
    #
    # #518: the exit code does NOT carry the verdict. semgrep exits 0 even with
    # ERROR-severity findings, and its exit-code semantics have drifted across
    # versions and platforms (upstream currently reports findings WITH --error
    # as exit 1 and failures as 2, but that mapping is not something a gate
    # should bet on). The JSON carries what the exit code never could —
    # per-severity counts — so the verdict is read from the JSON and the exit
    # code is demoted to "did the tool itself run". --error stays OFF: it would
    # add nothing the JSON does not already provide, and keeping it off leaves
    # failure exit codes unambiguous for the #475 diagnostics path.
    # #559: bound the run. Without a timeout, a wedged semgrep blocks the
    # invocation for as long as its process lives; the fail-closed verdict logic
    # below is correct but unreachable, so the hook hangs instead of judging.
    # A gate that can wedge an interactive `git commit` gets bypassed with
    # --no-verify, which is worse than any verdict it could have produced.
    # `-k` after the primary signal: pysemgrep spinning in a syscall ignores
    # SIGTERM, and the shipped 0.29 code used the same `-k 10` shape.
    # #717: p/security-audit carries NO C# rules. Measured on a .cs file with
    # a textbook SQL injection (string-concatenated SqlCommand) plus a
    # Process.Start command injection: p/security-audit 0 findings, p/csharp 1
    # ERROR (csharp-sqli). Line 69 has listed `cs` in the filter all along, so
    # .cs was accepted and then scanned by a ruleset that cannot see C# -- the
    # identical "filter looks like coverage" defect this issue removed from
    # Gate 4. p/csharp is loaded IN ADDITION so the security-audit rules still
    # cover the other languages in a mixed commit.
    # Resolved through the cache above: a local FILE when one is available, else
    # the registry name so semgrep fails on its own terms. Measured effect on the
    # unreachable-registry case is 109 s -> 5.8 s.
    SEMGREP_RULES=(--config="$(gate10_native_ruleset_path "$(gate10_resolve_ruleset "p/security-audit")")")
    if printf '%s
' "$SEMGREP_FILES" | grep -qE ".cs$"; then
      SEMGREP_RULES+=(--config="$(gate10_native_ruleset_path "$(gate10_resolve_ruleset "p/csharp")")")
    fi
    SEMGREP_TIMEOUT_S="${XP_GATE_SEMGREP_TIMEOUT:-180}"
    SEMGREP_TIMED_OUT=false
    SEMGREP_STDOUT_FILE=$(mktemp)
    SEMGREP_EXIT=0
    SEMGREP_OUTPUT=""

    # Daemon path (E3). One long-lived semgrep process, so its ~2.5s import tax is
    # paid once per machine instead of once per gate run: direct 3.8-4.0s vs daemon
    # hot 2.1-2.3s measured on this repo.
    #
    # A SWITCHED path, never a replacement: every failure below falls through to
    # the direct scan. The daemon may make this gate SLOWER; it must never make it
    # greener (#518/#559).
    if [ "$GATE_10_SEMGREP_PATH" = "daemon" ] && command -v node >/dev/null 2>&1; then
      # The protocol carries exactly ONE config. Counting rather than overwriting
      # matters: the previous loop kept only the last --config, so a repo with two
      # would have been scanned with one and reported on as if fully checked.
      rules_for_daemon=""
      config_count=0
      for _arg in "${SEMGREP_RULES[@]}"; do
        case "$_arg" in
          --config=*)
            rules_for_daemon="${_arg#--config=}"
            config_count=$((config_count + 1))
            ;;
        esac
      done
      # Anything the protocol cannot express exactly is left to the direct path
      # rather than approximated:
      #  - more than one config (nothing would report the dropped one);
      #  - p/csharp (Gate 10 adds it for C# repos);
      #  - "auto" (semgrep's own rule selection, not a spec we can pass through);
      #  - anything with a comma, which is semgrep's multi-config shorthand;
      #  - a remote URL, which the daemon would resolve against its own cwd and
      #    registry cache instead of the one the CLI would have used.
      if [ "$config_count" -ne 1 ]; then
        rules_for_daemon=""
      fi
      case "$rules_for_daemon" in
        *p/csharp*|*","*|*"://"*|auto|"") rules_for_daemon="" ;;
      esac
      if [ -n "$rules_for_daemon" ]; then
        daemon_roots=$(printf '%s\n' "${SEMGREP_ARGS[@]}" | grep -v '^--include=' || true)
        # ARGV TRAP: under `node -e` there is NO script path in argv, so the first
        # user argument is argv[1]. Indexing it as argv[2] passes undefined as the
        # config, semgrep raises a python TypeError, and the gate "degrades" for a
        # reason unrelated to the daemon -- which is how this looked like a flaky
        # integration instead of an off-by-one.
        # shellcheck disable=SC2086  # one argv entry per scanning root: word splitting is intended
        if DAEMON_JSON=$(XP_GATE_SASTD=on node -e 'const NL = String.fromCharCode(10);
const { requestScan } = require(process.argv[1]);
requestScan({ config: process.argv[2], roots: process.argv.slice(3) }).then((r) => {
  if (!r.ok) { process.stderr.write("SASTD_UNAVAILABLE: " + r.error + NL); process.exit(3); }
  process.stdout.write(JSON.stringify(r.payload));
}).catch((e) => { process.stderr.write("SASTD_UNAVAILABLE: " + e.message + NL); process.exit(3); });' "$(cd "$GATE_DIR/../src/npm-package/lib" 2>/dev/null && pwd -W)/sastd-client.js" "$rules_for_daemon" $daemon_roots 2>"$SEMGREP_STDOUT_FILE.stderr"); then
          printf '%s' "$DAEMON_JSON" > "$SEMGREP_STDOUT_FILE"
          SEMGREP_OUTPUT=$(cat "$SEMGREP_STDOUT_FILE.stderr" 2>/dev/null || true)
          rm -f "$SEMGREP_STDOUT_FILE.stderr"
        else
          SEMGREP_EXIT=$?
          rm -f "$SEMGREP_STDOUT_FILE.stderr"
          : > "$SEMGREP_STDOUT_FILE"
          case "${XP_GATE_SASTD:-direct}" in
            on|1|true)
              # Consumed by the sourcing parent (pre-commit report JSON), not here.
              # shellcheck disable=SC2034
              GATE_10_SASTD_DEGRADED=1
              echo "     ⚠️  sastd requested but unavailable — using direct semgrep (degraded)" >&2
              ;;
            *)
              echo "     ℹ️  sastd unavailable — using direct semgrep" >&2
              ;;
          esac
          GATE_10_SEMGREP_PATH="direct"
        fi
      else
        GATE_10_SEMGREP_PATH="direct"
      fi
    fi

    if [ "$GATE_10_SEMGREP_PATH" = "direct" ] && command -v timeout >/dev/null 2>&1; then
      SEMGREP_OUTPUT=$(timeout -k 10 "$SEMGREP_TIMEOUT_S" \
        "$SEMGREP_CMD" scan "${SEMGREP_RULES[@]}" --json --disable-version-check \
        "${SEMGREP_ARGS[@]}" 2>&1 >"$SEMGREP_STDOUT_FILE")
      SEMGREP_EXIT=$?
      # 124 = timeout's own "I gave up" code. 137 = 128+SIGKILL, which is what
      # `timeout -k` returns when the child ignored SIGTERM and had to be
      # killed -- measured with a semgrep stand-in that traps TERM. Both mean
      # "bounded, no verdict", so both must be reported as a timeout; checking
      # only 124 told the user their semgrep was unparseable when in fact the
      # scan had been cut off.
      case "$SEMGREP_EXIT" in
        124|137) SEMGREP_TIMED_OUT=true ;;
      esac
    elif [ "$GATE_10_SEMGREP_PATH" = "direct" ]; then
      # No `timeout` on this platform (stock macOS). Say so: an unbounded run
      # nobody mentioned is exactly how #559 stayed invisible for a whole
      # release. The scan still runs -- refusing to scan would be a worse
      # trade -- but the unbounded window is now stated.
      echo "     ⚠️  'timeout' command not available — semgrep runs UNBOUNDED (install coreutils or set up gtimeout)"
      SEMGREP_OUTPUT=$("$SEMGREP_CMD" scan "${SEMGREP_RULES[@]}" --json --disable-version-check \
        "${SEMGREP_ARGS[@]}" 2>&1 >"$SEMGREP_STDOUT_FILE")
      SEMGREP_EXIT=$?
    fi

    # One node pass over the JSON: first line = verdict counts, remaining lines =
    # finding details. The severity vocabulary is the UNION of the two scales
    # (#518): semgrep's own ERROR is its most severe tier (it maps to the old
    # CRITICAL/HIGH → BLOCK intent), its WARNING/INFO align with the old
    # MEDIUM/LOW → warnings-only tier. Anything OUTSIDE both lists (missing,
    # empty, or a future/new tier) counts as BLOCKING — a security gate must
    # fail closed on severities it does not recognize (#518 R2). Parsing
    # failure degrades to PARSE=FAIL — a fail-closed SKIP below, never a PASS.
    SEMGREP_VERDICT=$(node -e '
let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{
let data;try{data=JSON.parse(d);}catch(e){console.log("PARSE=FAIL RESULTS=0 ERRORS=0 BLOCKING=0 WARNINGS=0");return;}
const results=data.results||[];const errors=data.errors||[];
const sev=r=>((r.extra&&r.extra.severity)||"").toUpperCase();
const WARNV=["WARNING","INFO","MEDIUM","LOW"];
let b=0,w=0;results.forEach(r=>{if(WARNV.indexOf(sev(r))>=0)w++;else b++;});
console.log("PARSE=OK RESULTS="+results.length+" ERRORS="+errors.length+" BLOCKING="+b+" WARNINGS="+w);
results.slice(0,5).forEach(r=>{const extra=r.extra||{};const s=sev(r)||"UNKNOWN";
console.log("  ["+s+"] "+(r.check_id||"unknown"));
console.log("  "+(r.path||"unknown")+":"+((r.start&&r.start.line)||"?")+" → "+(extra.message||"").slice(0,80));
console.log("");});
});' < "$SEMGREP_STDOUT_FILE") || SEMGREP_VERDICT="PARSE=FAIL RESULTS=0 ERRORS=0 BLOCKING=0 WARNINGS=0"

    PARSE_LINE=$(printf '%s\n' "$SEMGREP_VERDICT" | sed -n '1p')
    FINDING_DETAILS=$(printf '%s\n' "$SEMGREP_VERDICT" | sed -n '2,$p')
    V_PARSE=$(printf '%s\n' "$PARSE_LINE" | sed -n 's/^PARSE=\([A-Z]*\) .*/\1/p')
    V_RESULTS=$(printf '%s\n' "$PARSE_LINE" | sed -n 's/.* RESULTS=\([0-9]*\) .*/\1/p')
    V_ERRORS=$(printf '%s\n' "$PARSE_LINE" | sed -n 's/.* ERRORS=\([0-9]*\) .*/\1/p')
    V_BLOCKING=$(printf '%s\n' "$PARSE_LINE" | sed -n 's/.* BLOCKING=\([0-9]*\) .*/\1/p')
    V_WARNINGS=$(printf '%s\n' "$PARSE_LINE" | sed -n 's/.* WARNINGS=\([0-9]*\)$/\1/p')
    # Keep the raw stdout tail for the unparseable branch's diagnostics BEFORE
    # the temp file goes away (#518 R2: stderr alone often says nothing there).
    SEMGREP_STDOUT_TAIL=$(tail -5 "$SEMGREP_STDOUT_FILE" 2>/dev/null)
    rm -f "$SEMGREP_STDOUT_FILE"

    # Fail closed: an unparseable payload OR an OK parse with any missing count
    # field (verdict-line format drift) must SKIP, never silently degrade to
    # PASS (#518).
    if [ "$V_PARSE" != "OK" ] || [ -z "$V_RESULTS" ] || [ -z "$V_ERRORS" ] || [ -z "$V_BLOCKING" ] || [ -z "$V_WARNINGS" ]; then
      # Unparseable output: nothing the exit code claims can be trusted (#518).
      # Fail closed — SKIP with diagnostics, never a PASS.
      #
      # #559: name a timeout as a timeout. The generic "unparseable" message
      # would be true but useless here -- it points at the JSON parser when the
      # real problem is that the scan was cut off. Same verdict (SKIP), but a
      # diagnosis the reader can act on.
      if [ "$SEMGREP_TIMED_OUT" = true ]; then
        echo "     ⏱️  semgrep exceeded ${SEMGREP_TIMEOUT_S}s and was killed — no verdict is possible"
        echo "     This is NOT a finding and NOT a clean scan. Raise XP_GATE_SEMGREP_TIMEOUT"
        echo "     if the repo legitimately takes longer; investigate if semgrep itself is wedged."
      else
        echo "     ⚠️  semgrep output unparseable or verdict fields missing (exit code ${SEMGREP_EXIT}) — cannot determine verdict"
      fi
      if [ -n "$SEMGREP_OUTPUT" ]; then
        echo "     ── what semgrep reported on stderr ──"
        printf '%s\n' "$SEMGREP_OUTPUT" | tail -10 | sed 's/^/     /'
      fi
      if [ -n "$SEMGREP_STDOUT_TAIL" ]; then
        echo "     ── what semgrep wrote to stdout (tail) ──"
        printf '%s\n' "$SEMGREP_STDOUT_TAIL" | sed 's/^/     /'
      fi
      if [ "$SEMGREP_TIMED_OUT" = true ]; then
        echo "     ⏭️  SKIPPED - SAST (semgrep timed out after ${SEMGREP_TIMEOUT_S}s)"
        GATE_10_STATUS="SKIP"
        # Consumed by the sourcing parent (pre-commit report JSON), not here.
        # shellcheck disable=SC2034
        GATE_10_REASON="semgrep_timeout"
      else
        echo "     ⏭️  SKIPPED - SAST (semgrep output unparseable)"
        GATE_10_STATUS="SKIP"
        # Consumed by the sourcing parent (pre-commit report JSON), not here.
        # shellcheck disable=SC2034
        GATE_10_REASON="output_unparseable"
      fi
    elif [ "${V_RESULTS:-0}" -eq 0 ] && printf '%s\n' "${SEMGREP_OUTPUT:-}" | grep -qi 'No code rules to run'; then
      # A scan that loaded NO RULES reports results:[] and errors:[] -- a legal,
      # successful, empty report, which is exactly what the PASS arm below is
      # meant for. semgrep says so on stderr, and it is the only signal that
      # separates this from a real clean scan:
      #
      #     rules: []         -> "No code rules to run."
      #     p/security-audit  -> "with 225 Code rules:"
      #
      # TWO EARLIER DRAFTS OF THIS CHECK WERE WRONG, and both are recorded
      # because each one looked reasonable:
      #
      #   1. time.rules. That is semgrep's per-rule PROFILING list, empty on every
      #      healthy run -- a 225-rule scan reports time.rules:[]. Guarding on it
      #      would have turned every good scan into a SKIP.
      #   2. paths.scanned == 0. Right for the empty-ruleset case, but it ALSO
      #      fires when the changed files are deliberately suppressed through
      #      .semgrepignore: measured, AC-543-02 went red because a legitimate
      #      "this file is ignored" result was reported as "nothing was examined".
      #      Deliberate suppression is a decision, not a failure.
      #
      # The stderr message has neither problem: it reports the rule count, which
      # is the thing that actually distinguishes "could not load a ruleset" from
      # "loaded a ruleset and it had nothing to say".
      #
      # Findings take precedence (V_RESULTS -eq 0 is required). If semgrep DID
      # report something, it obviously ran, and the blocking arm must see it.
      #
      # #717 already found this shape once, in one language: p/security-audit
      # carries no C# rules, so a .cs file with a textbook SQL injection scored 0.
      # That was fixed by adding a second --config; the SHAPE -- clean because
      # nothing was loaded -- stayed reachable for every other cause (registry
      # unreachable mid-scan, an empty cached ruleset, a bad --config path).
      #
      # A security gate reporting "clean" because it loaded nothing is the
      # failure the fail-closed convention exists to prevent, so this SKIPs with
      # its own reason rather than folding into the clean-scan PASS.
      echo "     ⚠️  semgrep loaded no code rules — nothing was checked, so this is not a clean result"
      echo "        The ruleset was empty or could not be resolved. Try:"
      echo "          semgrep --config=p/security-audit <file>"
      echo "     ⏭️  SKIPPED - SAST (no rules loaded, nothing verified)"
      GATE_10_STATUS="SKIP"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_10_REASON="zero_rules"
    elif [ "$V_RESULTS" -eq 0 ] && { [ "$V_ERRORS" -gt 0 ] || [ "$SEMGREP_EXIT" -ne 0 ]; }; then
      # Nothing was scanned to a verdict: semgrep either failed outright
      # (nonzero exit) or completed but reported scan errors for every input
      # (#518 R2: exit 0 + results:[] + errors:[{...}] used to fall through to
      # PASS). An operational failure must neither block nor claim a pass
      # (#475 kept).
      echo "     ⚠️  semgrep exit=${SEMGREP_EXIT}, scan errors=${V_ERRORS}, findings=${V_RESULTS} — nothing to judge"
      if [ -n "$SEMGREP_OUTPUT" ]; then
        echo "     ── what semgrep reported ──"
        printf '%s\n' "$SEMGREP_OUTPUT" | tail -10 | sed 's/^/     /'
      fi
      echo "     ⏭️  SKIPPED - SAST (semgrep runtime error)"
      GATE_10_STATUS="SKIP"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_10_REASON="semgrep_runtime_error"
    elif [ "$V_BLOCKING" -gt 0 ]; then
      echo ""
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "   GATE 10: Semgrep Security Gate"
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "  CRITICAL/HIGH/ERROR:     ${V_BLOCKING}  ❌ BLOCKED"
      echo "  MEDIUM/LOW/WARNING/INFO: ${V_WARNINGS}  ⚠️  warning"
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "  ❌ BLOCKED — blocking-severity vulnerability found"
      echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      echo "$FINDING_DETAILS"
      # #717: a C# finding comes from p/csharp; naming only security-audit
      # would send the author to a ruleset that reproduces zero hits.
      echo "  Run 'semgrep scan --config=p/security-audit --config=p/csharp' to review all findings."
      GATE_10_STATUS="FAIL"
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_10_SCANNED_FILES=$SEMGREP_FILE_COUNT
      exit 1
    else
      # Consumed by the sourcing parent (pre-commit report JSON), not here.
      # shellcheck disable=SC2034
      GATE_10_SCANNED_FILES=$SEMGREP_FILE_COUNT
      echo ""
      echo "     ✅ PASSED - No blocking vulnerabilities (files scanned: $SEMGREP_FILE_COUNT)"
      if [ "$V_WARNINGS" -gt 0 ]; then
        echo "     ⚠️  ${V_WARNINGS} non-blocking findings (warnings only)"
        echo "$FINDING_DETAILS"
      fi
      GATE_10_STATUS="PASS"
    fi

    fi # node available
  fi
fi
record_gate_audit "gate-10" "sast-security" "$GATE_10_STATUS" "0" "$GATE_10_START" "${GATE_10_REASON:-}"
