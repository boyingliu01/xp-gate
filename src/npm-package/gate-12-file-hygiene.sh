# ============================================================================
# GATE 12: File Hygiene Check
# Detects common file quality issues in staged files:
# - Trailing whitespace
# - Missing EOF newline
# - Merge conflict markers (<<<<<<< , =======, >>>>>>>)
# - Oversized files (>1MB default, configurable)
# ============================================================================

 2>&1 echo ""
 2>&1 echo "→ G-HYGIENE: File hygiene check..."
GATE_12_START=$(gate_start_ms)

# Configuration (can be overridden via environment)
MAX_FILE_SIZE_BYTES="${XP_GATE_MAX_FILE_SIZE:-1048576}"  # 1MB default

# Get list of staged files (excluding deleted files)
#
# Third-party trees are excluded. In a fresh `git init` fixture the CI's
# "First Commit Gates" job does `git add -A` before committing, so every
# node_modules/ file becomes staged — and third-party packages legitimately
# CONTAIN `<<<<<<<` text as documentation (semver/README.md, various NOTICE.txt).
# G-HYGIENE then reported "merge conflict markers detected" for files no author
# wrote, blocking the fixture commit, on every commit for months. A hygiene check
# that reads vendored documentation as a conflict is not finding anything.
#
# This is the same class as the __pycache__ filter in check-hook-mirror.sh (#587):
# build/dependency artefacts are not project source and must not be judged as it.
STAGED_FILES=$(git diff --cached --name-only --diff-filter=d 2>/dev/null \
  | grep -vE '(^|/)(node_modules|\.stryker-tmp|vendor)/' || true)

if [ -z "$STAGED_FILES" ]; then
  echo "     ℹ️  No staged files — skipping"
  echo "     ✅ PASSED - File Hygiene (no files to check)"
  GATE_12_STATUS="SKIP"
  record_gate_audit "gate-12" "file-hygiene" "$GATE_12_STATUS" "0" "$GATE_12_START" "${GATE_12_DETAIL:-}"
  # shellcheck disable=SC2317  # the gate body is SOURCED, never run to completion here:
  # the driver calls gate_12_run and treats a returned rc as the verdict, so the
  # lines after this return ARE reachable in production (see pre-commit).
  return 0 2>/dev/null || true
fi

# REQ-F2: a docs-only commit cannot introduce code regressions; conflict
# markers and YAML/JSON syntax are still checked (diff-scoped below).
if [ "${DOCS_ONLY_COMMIT:-false}" = true ]; then
  echo "     ⏭️  SKIPPED - File hygiene heavy checks (documentation-only commit; diff-scoped checks still run)."
  GATE_12_STATUS="SKIP"
  GATE_12_DOCS_ONLY=true
fi

HYGIENE_ISSUES=0
HYGIENE_FILES=""

# Is this staged file binary (so line-based checks do not apply)?
#
# This replaces `grep -q $'\x00'`, which was a no-op guard: bash strips NUL from
# `$'\x00'`, so the pattern was the EMPTY string and `grep -q ""` matches any
# non-empty input. Every staged file was therefore judged binary and `continue`d,
# silently disabling Check 1 (trailing whitespace), Check 2 (missing EOF newline)
# and -- worst -- Check 3 (merge conflict markers, a BLOCK-level check). Checks 4
# and 5 lacked the guard, which is why the gate looked half-working.
#
# Ask git instead of guessing: `--numstat` reports a binary entry as `-\t-\t<path>`
# because git already made that determination. A byte-level NUL test cannot be
# written with a shell pattern at all (variables and command substitution both drop
# NUL), and `grep -I` only suppresses output on a binary input -- it does not make
# `grep -q` fail, which is why that shortcut still reported text.
is_binary_staged_file() {
  case " $GATE_12_BINARY_SET " in
    *" $1 "*) return 0 ;;   # binary: git could not count lines
    *) return 1 ;;          # text (or empty -- nothing for the line checks)
  esac
}

# Classify the WHOLE change set in one git call.
#
# This used to be `git diff --cached --numstat -- "$file"` inside
# is_binary_staged_file, i.e. one process per file PER CHECK that asked. Three
# checks ask, so every staged text file cost three git spawns just to learn
# "text", before any check looked at a byte:
#
#     measured 2026-11-19, plain-text fixture, this machine:
#       300 staged files   4m22s    (~0.87 s/file)
#       100 staged files   2m36s
#         0 staged files   0.5s     (the loop never runs)
#
# and the audit journal agrees -- 1208 credible file-hygiene rows, median 4.2s,
# p90 41.7s, 244 over 20s. The cost is process creation, not bytes examined, so
# it scales with the change set; a text check should not be the second most
# expensive gate in the chain.
#
# `--numstat` already reports the whole index in one shot and marks a binary
# entry as `-\t-\t<path>`. Same predicate, computed once. If git fails the set
# stays empty and every file is treated as text -- identical to the old per-file
# fallback (a failed `git diff` produced no finding).
GATE_12_BINARY_SET=" "
while IFS=$'\t' read -r _g12_adds _g12_dels _g12_path; do
  [ -z "$_g12_path" ] && continue
  case "$_g12_adds" in
    -) GATE_12_BINARY_SET="${GATE_12_BINARY_SET}${_g12_path} " ;;
  esac
done <<EOF
$(git diff --cached --numstat --diff-filter=d 2>/dev/null | grep -vE '(^|/)(node_modules|\.stryker-tmp|vendor)/')
EOF

# --- Checks 1 and 2 share ONE process per file, not two --------------------
#
# Both checks read the same blob. They used to read it separately:
#
#     git show ":$file" | grep -qE '[[:space:]]$'   # trailing whitespace
#     git show ":$file" | tail -c 1                 # missing EOF newline
#
# so the content was produced twice per file. `git cat-file --batch` streams both
# answers from a single process for the whole change set.
#
# The two predicates are unchanged, which is the point of the rewrite:
#   trailing whitespace -> a line ending in space/tab exists in the blob
#   missing EOF newline -> the blob is non-empty and its last byte is not \n
#
# The last byte is taken with `od`, not command substitution: `$(...)` strips
# every trailing newline, which is the original defect this check documents --
# a correctly terminated file reported its last visible character and was flagged
# every time.
# The AWK scanner that answers all three content checks in one process. Resolved
# next to this script's own directory chain, like every other shared library, so
# a global install (~/.config/xp-gate/) and the tracked tree both work.
#
# The layouts this must cover, all of which keep the scanner in a `lib/` beside
# the gate script:
#
#     githooks/gate-12-file-hygiene.sh          -> githooks/lib/gate-12-blob-scan.awk
#     githooks/adapters/gate-12-file-hygiene.sh -> githooks/lib/gate-12-blob-scan.awk   (one level up)
#     ~/.config/xp-gate/adapters/gate-12-...sh  -> ~/.config/xp-gate/lib/...           (one level up)
#
# Candidates are normalised with `cd ... && pwd` before the `-f` test: measured
# 2026-11-20 on Git for Windows, `[ -f ".../githooks/../lib/x" ]` answers FALSE --
# the test builtin does not resolve `..`. When the loop finds nothing,
# GATE_12_SCANNER stays empty, `_g12_scan_blobs` bails at its own `-f` guard, and
# all three checks report nothing while the gate prints PASS.
if [ -z "${GATE_12_SCANNER:-}" ]; then
  _g12_here=$(dirname "${BASH_SOURCE[0]}")
  for _g12_dir in "${GATE_DIR:-}" "$_g12_here" "$_g12_here/.." "$_g12_here/../.."; do
    [ -n "$_g12_dir" ] || continue
    # Normalise; a directory that cannot be entered is not a candidate.
    _g12_dir=$(cd "$_g12_dir" 2>/dev/null && pwd) || continue
    if [ -f "$_g12_dir/lib/gate-12-blob-scan.awk" ]; then
      GATE_12_SCANNER="$_g12_dir/lib/gate-12-blob-scan.awk"
      break
    fi
  done
  unset _g12_dir
fi
GATE_12_SCANNER="${GATE_12_SCANNER:-}"

GATE_12_HAS_TRAILING_WS=" "
GATE_12_MISSING_EOF=" "
GATE_12_HAS_CONFLICT=" "
# #863: set when the blob scanner refused (exit 3) or failed. An unset value means
# the scan completed; the verdict block reads it before reporting clean.
GATE_12_BLOB_SCAN_ERROR=""

_g12_scan_blobs() {
  # ONE awk process for the whole change set (see githooks/lib/gate-12-blob-scan.awk
  # for the measurements that made this a rewrite rather than a tidy-up).
  #
  # The path list is |-separated because a staged path may contain a newline.
  local _paths _out
  _paths=$(printf %s "$STAGED_FILES" | tr '\n' '|')
  [ -z "$_paths" ] && return 0
  local _rc
  _out=$(printf '%s\n' "$STAGED_FILES" | sed 's/^/:/' \
    | git cat-file --batch 2>/dev/null \
    | LC_ALL=C awk -v paths="$_paths" -f "$GATE_12_SCANNER" 2>/dev/null)
  _rc=$?
  # #863: a REFUSED scanner is not a clean scan. This used to be `|| return 0`,
  # which turned the scanner's own exit 3 ("I am counting characters, not bytes")
  # into "nothing found" -- the guard stated the rule and the caller discarded it,
  # which is the same fail-open one level up.
  #
  # Exit 3 is the scanner's deliberate refusal; any other non-zero means it did
  # not complete. Both are recorded as UNCHECKED, never as clean.
  if [ "$_rc" -ne 0 ]; then
    GATE_12_BLOB_SCAN_ERROR="blob scanner exited $_rc without scanning"
    return 0
  fi
  [ -z "$_out" ] && return 0
  GATE_12_HAS_TRAILING_WS=$(printf %s "$_out" | sed -n 's/^WS://p')
  GATE_12_MISSING_EOF=$(printf %s "$_out" | sed -n 's/^NOEOF://p')
  GATE_12_HAS_CONFLICT=$(printf %s "$_out" | sed -n 's/^CONFLICT://p')
}

if [ "${GATE_12_DOCS_ONLY:-false}" != true ]; then
  _g12_scan_blobs
fi

_g12_in_set() {
  case " $1 " in
    *" $2 "*) return 0 ;;
    *) return 1 ;;
  esac
}

# --- Check 1: Trailing whitespace ---
TRAILING_WS_FILES=""
for file in $GATE_12_HAS_TRAILING_WS; do
  TRAILING_WS_FILES="$TRAILING_WS_FILES $file"
done

if [ -n "$TRAILING_WS_FILES" ]; then
  echo "     ⚠️  Trailing whitespace detected in:"
  for f in $TRAILING_WS_FILES; do
    echo "        - $f"
  done
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES trailing-whitespace"
fi

# --- Check 2: Missing EOF newline ---
# Reads the LAST BYTE from the raw blob. The previous form captured the content
# with $(...) and then asked for its final character: command substitution
# strips every trailing newline, so a file that ends correctly produced its last
# visible character — never empty — and was reported as missing its newline.
# Every staged text file was a false positive, which is how a check that always
# fires looks exactly like a strict check. `git show | tail -c 1` keeps the byte.
file_missing_eof_newline() {
  # Answered by _g12_scan_blobs, from the same single process that answered
  # Check 1. Kept as a named predicate because that is the question being asked;
  # the implementation is a set lookup now.
  _g12_in_set "$GATE_12_MISSING_EOF" "$1"
}

NO_EOF_NEWLINE_FILES=""
if [ "${GATE_12_DOCS_ONLY:-false}" != true ]; then
for file in $GATE_12_MISSING_EOF; do
  NO_EOF_NEWLINE_FILES="$NO_EOF_NEWLINE_FILES $file"
done
fi

if [ -n "$NO_EOF_NEWLINE_FILES" ]; then
  echo "     ⚠️  Missing EOF newline in:"
  for f in $NO_EOF_NEWLINE_FILES; do
    echo "        - $f"
  done
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES no-eof-newline"
fi

# --- Check 3: Merge conflict markers ---
# Runs in BOTH modes. Docs-only commits read the staged DIFF (hunk cost)
# instead of every full blob — a marker line must be ADDED to matter, so
# '^+' minus '+++' headers is the precise scope.
# Exactly 7 chars + a space/EOL boundary: longer runs (Maven `====` log separators, RST/setext underlines) are not conflicts.
CONFLICT_MARKER_FILES=""
if [ "${GATE_12_DOCS_ONLY:-false}" = true ]; then
  if git diff --cached --no-color --diff-filter=d 2>/dev/null \
      | grep -E '^\+' | grep -v '^+++' | grep -qE '^\+(<{7}|={7}|>{7})([[:space:]]|$)'; then
    CONFLICT_MARKER_FILES="$STAGED_FILES"
  fi
else
for file in $GATE_12_HAS_CONFLICT; do
  CONFLICT_MARKER_FILES="$CONFLICT_MARKER_FILES $file"
done
fi

if [ -n "$CONFLICT_MARKER_FILES" ]; then
  echo "     ❌ Merge conflict markers detected in:"
  for f in $CONFLICT_MARKER_FILES; do
    echo "        - $f"
  done
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES conflict-markers"
fi

# --- Check 4: Oversized files ---
OVERSIZED_FILES=""
if [ "${GATE_12_DOCS_ONLY:-false}" != true ]; then
# ONE git process answers every size. `git cat-file --batch-check` reads the
# STAGED blobs -- the bytes the commit will contain -- so the answer is
# NUL-safe (a binary measures as its whole size, not the prefix before its
# first NUL, which every `read -d ''` form measured: 100 bytes with a NUL at
# offset 2 measured as 2 and escaped any sane threshold, walkthrough AR-01)
# and O(1) in memory (no whole file is slurped into a shell variable to test
# a 1 MiB threshold, AR-02). It also keeps the spawn contract: ONE process
# for the whole change set, not one per file -- the first form forked a
# subshell per staged file (strace 2026-12-17: 50 files = 81 processes,
# 200 = 230), and the form before this one still paid a `read` per file.
#
# `:path` resolves against the index, i.e. what will actually be committed;
# when git cannot resolve a line it answers `<input> missing`, one line per
# input so the pairing below never shifts, and a non-numeric answer is
# skipped -- "could not measure" issues no verdict, exactly as the old
# `[ -r ]` guard did for an unreadable file.
_g12_files=()
while IFS= read -r _g12_f; do
  [ -n "$_g12_f" ] && _g12_files+=("$_g12_f")
done <<EOF
$STAGED_FILES
EOF
_g12_sizes=()
while IFS= read -r _g12_s; do
  _g12_sizes+=("$_g12_s")
done < <(printf '%s\n' "${_g12_files[@]}" | sed 's/^/:/' \
  | git cat-file --batch-check='%(objectsize)' 2>/dev/null)
for _g12_i in "${!_g12_files[@]}"; do
  FILE_SIZE="${_g12_sizes[$_g12_i]:-}"
  case "$FILE_SIZE" in
    ''|*[!0-9]*) continue ;;
  esac
  if [ "$FILE_SIZE" -gt "$MAX_FILE_SIZE_BYTES" ]; then
    file="${_g12_files[$_g12_i]}"
    SIZE_MB=$((FILE_SIZE / 1048576))
    OVERSIZED_FILES="$OVERSIZED_FILES $file(${SIZE_MB}MB)"
  fi
done
fi

if [ -n "$OVERSIZED_FILES" ]; then
  echo "     ⚠️  Oversized files (>${MAX_FILE_SIZE_BYTES} bytes):"
  for f in $OVERSIZED_FILES; do
    echo "        - $f"
  done
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES oversized-files"
fi

# --- Check 5: YAML/JSON syntax validation (Issue #351) ---
# Only check staged YAML/JSON files that have changes
#
# #772: these were accumulated into a space-separated STRING and re-split with an
# unquoted `for f in $YAML_JSON_ERRORS`. Parser messages contain spaces, so one
# broken file printed as a run of fake "filenames" -- PyYAML's
# "while parsing a flow sequence" became five entries. The list under
# "YAML/JSON syntax errors:" reads as the set of files to go fix, so the split
# sent the reader hunting for files that do not exist. Arrays keep each entry
# whole no matter what the message contains.
YAML_JSON_ERRORS=()
YAML_JSON_CHECK_COUNT=0
# #838: files for which the validator COULD NOT RUN. Counted separately from
# errors and from checked, because the three are different facts and merging any
# two of them is how "not checked" becomes "checked and clean".
YAML_JSON_UNCHECKED=0
YAML_JSON_UNCHECKED_WHY=""

# Detect available validators.
#
# #838: CAPABILITY, not presence. `command -v python3` answers "is there a
# python3 binary", which is not the question -- an interpreter without PyYAML (a
# Windows Store stub, a slim container, a pyenv that has not installed it) passes
# the probe and then fails the import. The probe below actually imports yaml, so
# a validator is selected only when it can do the job.
YAML_CMD=""
for _g12_py in python3 python; do
  if command -v "$_g12_py" >/dev/null 2>&1 \
     && "$_g12_py" -c 'import yaml' >/dev/null 2>&1; then
    YAML_CMD="$_g12_py"
    break
  fi
done
unset _g12_py

JSON_CMD=""
if command -v node >/dev/null 2>&1; then
  JSON_CMD="node"
elif command -v jq >/dev/null 2>&1; then
  JSON_CMD="jq"
fi

# Check which staged YAML/JSON files actually changed (REQ-F3: a repo with 40
# YAML configs but one edited file validates ONE blob, not forty).
CHANGED_YAML_JSON=$(git diff --cached --name-only --diff-filter=d -- '*.yml' '*.yaml' '*.json' 2>/dev/null)

while IFS= read -r file; do
  [ -z "$file" ] && continue
  [ ! -f "$file" ] && continue

  case "$file" in
    *.yml|*.yaml)
      if [ -n "$YAML_CMD" ]; then
        # A failure of the VALIDATOR is not a verdict on the FILE, and staying
        # silent about it is what #838 measured. The second except arm prints an
        # STX marker (chr(2)) so this side can tell "the tool is broken" from
        # "the file is broken" by exit code 2 vs 1. The python snippet stays
        # comment-free: it lives inside a double-quoted shell string.
        YAML_ERROR=$(git show ":$file" 2>/dev/null | $YAML_CMD -c "
import sys, yaml
try:
    yaml.safe_load(sys.stdin.read())
except yaml.YAMLError as e:
    print(str(e).split(chr(10))[0])
    sys.exit(1)
except Exception as e:
    print(chr(2) + str(e).split(chr(10))[0])
    sys.exit(2)
" 2>/dev/null)
        _g12_rc=$?
        # #838: the counter moved BACK, out of the pre-check. Counting a file as
        # "checked" before checking it made the summary claim work that never
        # happened.
        #
        # An empty message with a non-zero exit is the tool failing, not the file
        # passing. It is counted and named, because "could not validate" must not
        # become "valid" by default.
        #
        # THE EXIT STATUS IS THE VERDICT. stderr is not captured at all (`2>/dev/null`
        # on the invocation): a deprecation warning from a healthy interpreter is
        # noise, and Delphi round-1 measured that treating it as failure made the
        # check cry wolf over VALID yaml -- with a misleading "Install PyYAML"
        # hint. Conflating noise with failure costs the same as reporting a pass
        # over a real defect: people stop reading the output.
        case "$_g12_rc" in
          0)
            YAML_JSON_CHECK_COUNT=$((YAML_JSON_CHECK_COUNT + 1))
            ;;
          1)
            # The validator ran and rejected the file. The message is the reason.
            YAML_JSON_CHECK_COUNT=$((YAML_JSON_CHECK_COUNT + 1))
            YAML_JSON_ERRORS+=("$file(yaml:${YAML_ERROR#$'\002'})")
            ;;
          *)
            # Anything else is the TOOL failing, with or without a message.
            YAML_JSON_UNCHECKED=$((YAML_JSON_UNCHECKED + 1))
            if [ -n "$YAML_ERROR" ]; then
              YAML_JSON_UNCHECKED_WHY="yaml validator exited $_g12_rc: ${YAML_ERROR#$'\002'}"
            else
              YAML_JSON_UNCHECKED_WHY="yaml validator exited $_g12_rc with no message"
            fi
            ;;
        esac
      else
        YAML_JSON_UNCHECKED=$((YAML_JSON_UNCHECKED + 1))
        YAML_JSON_UNCHECKED_WHY="no python3/python interpreter with PyYAML on PATH"
      fi
      ;;
    *.json)
      YAML_JSON_CHECK_COUNT=$((YAML_JSON_CHECK_COUNT + 1))
      if [ "$JSON_CMD" = "node" ]; then
        JSON_ERROR=$(git show ":$file" 2>/dev/null | node -e "
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{JSON.parse(d)}catch(e){console.log(e.message.split('\\n')[0]);process.exit(1)}})
" 2>&1)
        _g12_rc=$?
        if [ "$_g12_rc" -ne 0 ] && [ -n "$JSON_ERROR" ]; then
          YAML_JSON_ERRORS+=("$file(json:$JSON_ERROR)")
        fi
      elif [ "$JSON_CMD" = "jq" ]; then
        JSON_ERROR=$(git show ":$file" 2>/dev/null | jq empty 2>&1)
        _g12_rc=$?
        if [ "$_g12_rc" -ne 0 ] && [ -n "$JSON_ERROR" ]; then
          YAML_JSON_ERRORS+=("$file(json:$JSON_ERROR)")
        fi
      fi
      ;;
  esac
done <<EOF
$CHANGED_YAML_JSON
EOF

if [ "${#YAML_JSON_ERRORS[@]}" -gt 0 ]; then
  echo "     ❌ YAML/JSON syntax errors:"
  for f in "${YAML_JSON_ERRORS[@]}"; do
    echo "        - $f"
  done
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES yaml-json-syntax"
elif [ "$YAML_JSON_CHECK_COUNT" -gt 0 ]; then
  echo "     ✅ YAML/JSON syntax OK ($YAML_JSON_CHECK_COUNT file(s) checked)"
fi

# #838: a validator that did not run is reported as a HYGIENE ISSUE, not a pass.
# Fail-closed, by the same rule secret scanning follows: a check that cannot run
# must not report success.
if [ "$YAML_JSON_UNCHECKED" -gt 0 ]; then
  echo "     ⚠️  YAML/JSON syntax NOT CHECKED for $YAML_JSON_UNCHECKED file(s): $YAML_JSON_UNCHECKED_WHY"
  echo "        Install PyYAML (pip install pyyaml) so this check can run."
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES yaml-validator-unavailable"
fi

# #863: the blob scanner refused or did not complete. Trailing-whitespace, EOF
# newline and conflict-marker detection all read its output, so an empty result
# set from a failed scan means those three checks DID NOT RUN. Reporting them as
# clean is the defect; this makes it a hygiene issue with the reason attached.
if [ -n "${GATE_12_BLOB_SCAN_ERROR:-}" ]; then
  echo "     ⚠️  Blob scan NOT COMPLETED: $GATE_12_BLOB_SCAN_ERROR"
  echo "        Trailing whitespace, EOF newline and conflict markers were NOT checked."
  HYGIENE_ISSUES=$((HYGIENE_ISSUES + 1))
  HYGIENE_FILES="$HYGIENE_FILES blob-scan-failed"
fi

# --- Result ---
if [ "${GATE_12_DOCS_ONLY:-false}" = true ] && [ "$HYGIENE_ISSUES" -eq 0 ]; then
  echo "     ✅ PASSED - File Hygiene (docs-only commit: diff-scoped conflict-marker + YAML/JSON checks clean)."
  GATE_12_STATUS="PASS"
  record_gate_audit "gate-12" "file-hygiene" "$GATE_12_STATUS" "0" "$GATE_12_START" "" "docs_only_change"
  # shellcheck disable=SC2317  # the gate body is SOURCED, never run to completion here:
  # the driver calls gate_12_run and treats a returned rc as the verdict, so the
  # lines after this return ARE reachable in production (see pre-commit).
  return 0 2>/dev/null || true
fi
if [ "$HYGIENE_ISSUES" -eq 0 ]; then
  echo "     ✅ PASSED - No file hygiene issues detected."
  GATE_12_STATUS="PASS"
else
  # Hard blocks: conflict markers + YAML/JSON syntax errors
  if [ -n "$CONFLICT_MARKER_FILES" ] || [ "${#YAML_JSON_ERRORS[@]}" -gt 0 ]; then
    echo ""
    echo "❌ BLOCKED - File hygiene violations must be fixed before commit."
    GATE_12_STATUS="BLOCK"
    record_gate_audit "gate-12" "file-hygiene" "$GATE_12_STATUS" "$HYGIENE_ISSUES" "$GATE_12_START" "${GATE_12_DETAIL:-}"
    exit 1
  else
    echo ""
    echo "     ⚠️  WARNINGS - $HYGIENE_ISSUES file hygiene issue(s) found."
    echo "     Fix recommended but not blocking (no conflict markers or syntax errors)."
    echo "     Issues:$HYGIENE_FILES"
    GATE_12_STATUS="WARN"
    # The journal carried only a count. Name the checks that fired, so a WARN
    # in the record says WHICH hygiene rule was broken without re-running the
    # gate. Same defect family as gate-4/6/10/13: the console knew, the record
    # did not.
    _g12_kinds=""
    [ -n "${GATE_12_HAS_TRAILING_WS:-}" ] && _g12_kinds="${_g12_kinds}${_g12_kinds:+,}trailing_whitespace"
    [ -n "${GATE_12_MISSING_EOF:-}" ] && _g12_kinds="${_g12_kinds}${_g12_kinds:+,}missing_eof_newline"
    GATE_12_DETAIL="${_g12_kinds:-hygiene_warnings}"
  fi
fi

record_gate_audit "gate-12" "file-hygiene" "$GATE_12_STATUS" "$HYGIENE_ISSUES" "$GATE_12_START" "${GATE_12_DETAIL:-}"
