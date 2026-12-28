#!/usr/bin/env bash
# ============================================================================
# GATE 6 (layers): Layer Boundary Enforcement
#
# ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
# `architecture.yaml` has declared layer boundaries since 2026-04, and Gate 6
# has never enforced them. #16 found the config schema didn't match archlint;
# the fix at the time was to stop passing `--config`, which made `layers:` dead
# config forever. #686 documented the resulting false green, and #728 measured
# that archlint 0.16.0's own `layer_violation` detector returns zero findings
# under every configuration (-A, -d, enabled: true, globs, exact paths).
#
# So the config was never wrong in the way the issue titles suggest. Nothing
# ever read it. This script reads it.
#
# Design: docs/plans/2026-11-07-gate-6-layer-enforcement-design.md
# Issues: #686 (dead config exposed), #691 (ARCH-04 layer direction rules),
#         #728 (archlint detector is a no-op)
#
# ── WHY NOT ARCHLINT ────────────────────────────────────────────────────────
# #728 is not a configuration bug we can wait out: the detector is listed,
# enable-able, and produces no output. Depending on it means the gate's verdict
# is a statement about archlint, not about the code.
#
# A second reason is scope. The iteration-speed design (O4) shrinks archlint to
# a per-directory scope, but a layer violation is *by definition* an edge
# between two directories. An incremental scan structurally cannot see it. This
# checker always builds the whole-repo graph, and is cheap enough to afford it.
#
# ── VERDICT CONTRACT (inherited from pre-commit's java.sh / powershell.sh) ──
#   0 = PASS      no layer violations
#   1 = FAIL      new violations on this change (commit blocked)
#   2 = BLOCK     config present but unusable (fail-closed)
#   3 = WARN      no layer config declared, or violations only in baseline
#
# ── PERFORMANCE ─────────────────────────────────────────────────────────────
# One awk pass over the tree. No subprocess per file, no network, no cache to
# invalidate.
# ============================================================================

set -uo pipefail

LAYER_CONFIG="${XP_GATE_LAYER_CONFIG:-architecture.yaml}"
LAYER_BASELINE="${XP_GATE_LAYER_BASELINE:-.layer-baseline.json}"
LAYER_SCAN_ROOT="${XP_GATE_LAYER_SCAN_ROOT:-.}"
# stderr goes to a FILE, not to /dev/null: an awk syntax or runtime error yields
# "no findings", and in this script no findings means "everything is compliant".
# Swallowing it turned a broken scanner into a clean run.
LAYER_SCAN_ERR="${TMPDIR:-/tmp}/xp-layer-scan-err.$$"
trap 'rm -f "$LAYER_SCAN_ERR"' EXIT

# ─── Output helpers ─────────────────────────────────────────────────────────
_layers_say() { echo "     $*"; }

function _layers_verdict() {
  local code="$1" text="$2" reason="${3:-}"
  # An empty text is deliberate on the blocking path: the violation lines were
  # already printed, and this call exists only to attach the reason and the exit
  # code. Printing the empty string would emit a blank indented line.
  [ -n "$text" ] && _layers_say "$text"
  # The reason reaches the gate entry through the printed line, not through a
  # variable: this script runs as a child process, so nothing it assigns can be
  # read by the caller. Storing it in LAYER_REASON as well made it a write-only
  # global -- shellcheck SC2034, which this repository treats as a real defect
  # rather than noise (the same signal that exposed GATE_6_LAYER_STATUS being
  # assigned six times and read zero).
  if [ -n "$reason" ]; then
    _layers_say "       reason: $reason"
  fi
  exit "$code"
}

# ─── 1. No config → WARN, never a silent pass ───────────────────────────────
# The whole defect class here began with "no config means nothing to check, and
# nothing to check means success".
if [ ! -f "$LAYER_CONFIG" ]; then
  _layers_verdict 3 \
    "⚠️  No layer config ($LAYER_CONFIG) — layer boundaries NOT checked." \
    "no_layer_config"
fi

# ─── 2. Parse layers into a TSV: name, pattern, allowed, forbidden ──────────
LAYER_TSV=$(awk '
  function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
  function unq(s)  { s = trim(s); gsub(/^["\047]|["\047]$/, "", s); return s }
  # #785: a YAML list has TWO spellings and this parser only understood one.
  #     allowedImports: [shared]        # flow  -- on the same line as the key
  #     allowedImports:                 # block -- items on the FOLLOWING lines
  #       - shared
  # The block form parsed to an EMPTY string, i.e. an allow-list that permits
  # nothing, so a repository using the standard spelling had every legal import
  # reported as a violation. That direction is the expensive one: a gate that
  # accuses compliant code gets baselined, and a baselined gate stops being read.
  #
  # `listkey` records which list a bare `- item` sequence belongs to. It is reset
  # by any other key, so an item can never attach to the wrong list.
  #
  # list_value() takes the inline part (flow, or a one-line scalar) and records
  # the key so that a following block sequence can be appended. It returns the
  # same comma-joined form clean() produces, so downstream code is unchanged.
  function list_value(which, rest,   v) {
    v = clean(rest)
    listkey = (v == "" ? which : "")
    return v
  }
  # Append one `- item` line to the list named by listkey.
  function append_item(which, line,   item, cur) {
    item = unq(trim(substr(trim(line), 2)))
    if (item == "") return
    cur = (which == "pattern") ? pattern : (which == "allowed") ? allowed : forbidden
    cur = (cur == "" ? item : cur "," item)
    if (which == "pattern") pattern = cur
    else if (which == "allowed") allowed = cur
    else forbidden = cur
  }
  # Split a YAML flow list into a comma-joined string of unquoted items.
  function clean(v,   k,i,p,out) {
    v = trim(v); sub(/#.*$/, "", v); v = trim(v)
    sub(/^\[/, "", v); sub(/\]$/, "", v)
    k = split(v, p, ","); out = ""
    for (i = 1; i <= k; i++) {
      p[i] = unq(p[i])
      if (p[i] != "") out = (out == "" ? p[i] : out "," p[i])
    }
    return out
  }
  # awk initialises every variable to "" rather than 0. `layerindent < 0` on an
  # unset variable compares a string to a number and never fires, so the layer
  # indent was never recorded and every layer was silently skipped — the same
  # class of defect this gate exists to catch. Initialise explicitly.
  # Emit one row per pattern so a layer can own several directories. Patterns
  # are matched independently and longest-pattern-wins still resolves nesting.
  # A layer with no pattern is emitted with an empty column: it can never match
  # a file, and the scanner zero-classified guard reports that instead of
  # treating it as clean.
  function flush(   k, i, p) {
    if (name == "") return
    k = split(pattern, p, ",")
    if (k == 0) { print name "\t\t" allowed "\t" forbidden; name = ""; return }
    for (i = 1; i <= k; i++) {
      if (p[i] == "") continue
      print name "\t" p[i] "\t" allowed "\t" forbidden
    }
    name = ""
  }
  BEGIN {
    inlayers = 0; layerindent = -1
    name = ""; pattern = ""; allowed = ""; forbidden = ""
    listkey = ""
  }
  /^[ \t]*#/ { next }
  /^[ \t]*$/ { next }
  {
    line = $0
    match(line, /^[ \t]*/); indent = RLENGTH
    body = trim(line)
    if (!inlayers) { if (body == "layers:") inlayers = 1; next }
    # A key at indent 0 ends the layers block.
    if (indent == 0) exit
    if (layerindent < 0) layerindent = indent
    # A \"<name>:\" line at the layer indent starts a new layer record.
    # Supports both the map form (domain:) and an explicit name: field.
    if (indent == layerindent && body ~ /^[A-Za-z0-9_-]+:[ \t]*$/) {
      flush()
      name = substr(body, 1, index(body, ":") - 1)
      listkey = ""
      next
    }
    # #811: a `- name: X` line at the layer indent STARTS a layer in the sequence form
    # (`layers:` followed by `- name:` items) and must not be skipped. The previous
    # `{ next }` dropped every such line, so the standard spelling parsed to zero layers
    # and the gate reported `layer_config_unparsable` on a config that was perfectly
    # valid -- the verdict depended on how the file was written, not on the code.
    #
    # Both destructuring shapes are accepted: `- name: X` (the name rides on the dash)
    # and `-` alone followed by an indented `name:` line.
    if (indent == layerindent && body ~ /^- /) {
      if (body ~ /^-[ \t]*name:[ \t]*/) {
        flush()
        # A trailing comment must be stripped too: layer names here often carry
        # `# explanation`, and keeping it makes the name match no path at all.
        name = unq(substr(body, index(body, ":") + 1)); sub(/[ 	]+#.*$/, "", name)
        listkey = ""
      }
      # A bare `-` opens a record whose `name:` comes on the next, deeper line; the
      # existing `^name:` branch below picks it up once `layerindent` advances.
      next
    }
    if (name == "") next
    if (body ~ /^name:/)            { name      = unq(substr(body, 6)) }
    # `pattern:` and `patterns:` are both accepted. The singular form is the one
    # the first tests happened to write; a layer that owns a directory plus a
    # shared root needs more than one pattern, which is why `patterns:` occurs
    # naturally. Accepting only one of the two made a correct config parse to an
    # empty pattern list, which then matched no file and reported "0 violations"
    # — the silent-pass shape this gate exists to remove.
    # Both spellings: `patterns:` is what this repository writes, `paths:` is the
    # synonym some projects use. Accepting only one silently classifies every file
    # as "matches no layer", which reads as "nothing to check".
    else if (body ~ /^(patterns?|paths?):/)  { pattern = list_value("pattern", substr(body, index(body, ":") + 1)) }
    else if (body ~ /^allowedImports:/   || body ~ /^allowed_imports:/)   { allowed   = list_value("allowed", substr(body, index(body, ":") + 1)) }
    else if (body ~ /^forbiddenImports:/ || body ~ /^forbidden_imports:/) { forbidden = list_value("forbidden", substr(body, index(body, ":") + 1)) }
    else if (listkey != "" && body ~ /^- /) { append_item(listkey, body) }
    # #785 follow-up (Delphi round 1, two experts independently): ANY other line
    # ends the block sequence. Without this, an unrecognised key -- `notes:`,
    # `description:`, a field added later -- left `listkey` pointing at the list
    # above, and the items under that key were appended to it.
    #
    # Measured 2026-08-30 before the fix: `allowedImports:` block list followed by
    # `notes:` + `- shared` silently added `shared` to the allow-list. Silent in
    # that direction, and a DENIAL in the other, which is the worse half: a
    # comment holding in a block list could deny an import that nobody forbade.
    #
    # Reset rather than "only when the line is not an item": an item belongs to
    # the key that IMMEDIATELY precedes it, and a blank line or a comment between
    # them ends the sequence in YAML too. (Blank and comment lines are skipped
    # before this block, so they do not reset -- matching YAML, where they are
    # not significant.)
    else if (body ~ /^[A-Za-z0-9_-]+:/) { listkey = "" }
  }
  END { flush() }
' "$LAYER_CONFIG" 2>/dev/null)

# ─── 3. Config present but unparseable → BLOCK (fail-closed) ───────────────
if [ -z "$LAYER_TSV" ]; then
  _layers_verdict 2 \
    "❌ BLOCKED - $LAYER_CONFIG exists but declares no usable layers." \
    "layer_config_unparsable"
fi

LAYER_COUNT=$(printf '%s\n' "$LAYER_TSV" | grep -c . || true)

# ─── 4. Collect source files ────────────────────────────────────────────────
# Via git rather than find: `git ls-files` honours .gitignore by construction
# (no node_modules/dist/coverage exclusions to keep in sync with the ignore
# rules) and is faster on Windows — 0.5s vs 6.5s on this repo.
#
# Both tracked AND untracked-but-not-ignored files are included. A staged-only
# view would be wrong twice over: untracked files are exactly what an agent has
# just authored (the moment the check matters most), and `--cached` also misses
# a violation introduced in a file the commit does not touch. Layer membership
# is a property of the tree, not of the diff.
#
# Fallback to find for non-git fixtures (the BATS suite uses bare temp dirs).
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  # #972: the list must name every language the scanner can read. A language whose
  # files are absent here is not "skipped" -- it is indistinguishable from a language
  # with nothing to check, and the verdict says `layers_checked`. Measured on a pure
  # Python repository: 1 of 28 files classified, reported as "verified".
  FILE_LIST=$(git ls-files --cached --others --exclude-standard -- \
      '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' '*.java' \
      '*.py' '*.go' '*.cs' '*.kt' '*.kts' '*.rb' '*.php' '*.scala' '*.rs' 2>/dev/null \
    | grep -v '^\.layer-fixture' || true)
else
  FILE_LIST=$(find "$LAYER_SCAN_ROOT" -type f \
    \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' \
       -o -name '*.mjs' -o -name '*.cjs' -o -name '*.java' \
       -o -name '*.py' -o -name '*.go' -o -name '*.cs' -o -name '*.kt' \
       -o -name '*.kts' -o -name '*.rb' -o -name '*.php' -o -name '*.scala' -o -name '*.rs' \) \
    -not -path '*/node_modules/*' -not -path '*/.git/*' \
    -not -path '*/dist/*' -not -path '*/coverage/*' \
    -not -path '*/.stryker-tmp/*' -not -path '*/.layer-fixture*' 2>/dev/null | sed 's|^\./||')
fi

if [ -z "$FILE_LIST" ]; then
  _layers_verdict 3 \
    "⚠️  No source files under $LAYER_SCAN_ROOT — layer boundaries NOT checked." \
    "no_source_files"
fi

# ─── 5. Scan imports and classify violations ────────────────────────────────
LAYER_TSV_FILE="${TMPDIR:-/tmp}/xp-layer-tsv.$$"
printf '%s\n' "$LAYER_TSV" > "$LAYER_TSV_FILE"

# Side channel for the scan's own bookkeeping (files seen / files classified).
# Defaults to 0/0 so a scan that dies before writing it reads as "classified
# nothing", which lands on the WARN path rather than a silent pass.
# #943: Java `import a.b.C;` names a PACKAGE, not a path. The scanner's resolver
# only handles relative specifiers, so every Java import fell through and the gate
# reported "0 violations" over a tree whose config forbids the edge -- measured in
# the issue on a real cross-layer import that the hook also missed.
#
# The package->file map is built from the same file list the scan already walks, so
# it cannot disagree with what is being scanned.
LAYER_JAVA_INDEX="${TMPDIR:-/tmp}/xp-layer-java.$$"
: > "$LAYER_JAVA_INDEX"

LAYER_STATS_FILE="${TMPDIR:-/tmp}/xp-layer-stats.$$"
: > "$LAYER_STATS_FILE"
LAYER_CLASSIFIED_FILES=0
LAYER_CLASSIFIED=0

# The file list goes in as ARGV, not on stdin: awk builds FILENAME from ARGV,
# and a stdin-driven loop leaves FILENAME empty — every file would be assigned
# layer 0 and the scan would report a clean tree. That is exactly the failure
# mode this gate exists to prevent, so the plumbing has to be right first.
# shellcheck disable=SC2086  # $FILE_LIST MUST be word-split: awk builds FILENAME
# from ARGV, and one quoted argument would be treated as a single filename, which
# leaves every file unclassified (see the comment on FILENAME above).
# Path -> dotted package name for every .java file in the scan set.
#
# `com/acme/x/A.java` becomes `com.acme.x.A`, which is exactly what an import
# statement names. Built with a shell loop rather than in awk so it is available
# in BEGIN, before the scan has seen any file.
for _jf in $FILE_LIST; do
  case "$_jf" in
    *.java)
      _jd="${_jf%.java}"
      # Two keys per file, because an import statement names the package and the
      # package starts at the SOURCE ROOT, not at the repository root:
      #
      #   src/main/java/com/acme/rules/WhaleRules.java
      #     -> com.acme.rules.WhaleRules    (after the `java` segment -- what an
      #                                      import actually says)
      #     -> src.main.java.com.acme...    (the whole path, kept as a fallback
      #                                      for layouts with no `java` segment)
      #
      # Keying on the full path alone matched nothing: measured, every import in
      # the fixture missed because the key carried `src.main.java.` in front.
      _jrel=""
      case "$_jf" in
        */java/*) _jrel="${_jf#*/java/}" ;;
        java/*)   _jrel="${_jf#java/}" ;;
      esac
      if [ -n "$_jrel" ]; then
        printf '%s\t%s\n' "$(printf '%s' "${_jrel%.java}" | tr '/' '.')" "$_jf" >> "$LAYER_JAVA_INDEX"
      fi
      printf '%s\t%s\n' "$(printf '%s' "$_jd" | tr '/' '.' | sed 's/^\.//')" "$_jf" >> "$LAYER_JAVA_INDEX"
      ;;
  esac
done
unset _jf _jd _jrel

# #972: Python imports name a MODULE, not a path, and both spellings exist:
#     import application.app
#     from application.app import thing
# Dotted module -> repo-relative .py path, with the two shapes a project can take:
#   - package-rooted:  application/app.py        (module "application.app")
#   - src-layout:      src/application/app.py    (module "application.app")
# Both keys are recorded and either may win, because the config names a LAYER by
# path pattern and cannot say which layout the project uses.
LAYER_PY_INDEX="${TMPDIR:-/tmp}/xp-layer-py.$$"
: > "$LAYER_PY_INDEX"
while IFS= read -r _pf; do
  [ -n "$_pf" ] || continue
  case "$_pf" in
    *.py)
      _prel="${_pf%.py}"
      # __init__.py describes the package DIRECTORY, not a module of its own.
      key=$(printf '%s' "$_prel" | sed -E 's#/__init__$##' | tr '/' '.')
      printf '%s\t%s\n' "$key" "$_pf" >> "$LAYER_PY_INDEX"
      printf '%s\t%s\n' "$_prel" "$_pf" >> "$LAYER_PY_INDEX"
      case "$_prel" in
        src/*) printf '%s\t%s\n' "${_prel#src/}" "$_pf" >> "$LAYER_PY_INDEX" ;;
      esac
      ;;
  esac
done <<PYLIST
$FILE_LIST
PYLIST

# #1189: Rust `use crate::module::item` names a module, not a path. Build a
# module -> file index from the same file list (relative to the crate's src/).
LAYER_RS_INDEX="${TMPDIR:-/tmp}/xp-layer-rs.$$"
: > "$LAYER_RS_INDEX"
while IFS= read -r _rf; do
  [ -n "$_rf" ] || continue
  case "$_rf" in
    *.rs)
      _rmod="${_rf%.rs}"
      _rmod="${_rmod%/mod}"
      case "$_rmod" in
        */src/*) _rmod="${_rmod#*/src/}" ;;
        src/*) _rmod="${_rmod#src/}" ;;
      esac
      case "$_rmod" in
        main|lib|"") continue ;;
      esac
      _rkey=$(printf '%s' "$_rmod" | tr '/' '.')
      printf '%s\t%s\n' "$_rkey" "$_rf" >> "$LAYER_RS_INDEX"
      ;;
  esac
done <<RSLIST
$FILE_LIST
RSLIST
unset _rf _rmod _rkey

FINDINGS=$(XP_LAYER_TSV="$LAYER_TSV_FILE" XP_LAYER_STATS="$LAYER_STATS_FILE" XP_LAYER_JAVA="$LAYER_JAVA_INDEX" XP_LAYER_PY="$LAYER_PY_INDEX" XP_LAYER_RS="$LAYER_RS_INDEX" awk '
  BEGIN {
    # #943: dotted package name -> repo-relative .java path, built by the caller.
    while ((getline jrow < ENVIRON["XP_LAYER_JAVA"]) > 0) {
      if (jrow == "") continue
      split(jrow, jf, "\t")
      if (jf[1] != "" && jf[2] != "") javamap[jf[1]] = jf[2]
    }
    close(ENVIRON["XP_LAYER_JAVA"])
    # #972: dotted PYTHON module -> repo-relative .py path. Same idea as the Java
    # map, different vocabulary: a Python `import a.b` names a module, and the
    # caller recorded both the package-rooted and src-layout spellings.
    while ((getline prow < ENVIRON["XP_LAYER_PY"]) > 0) {
      if (prow == "") continue
      split(prow, pf, "\t")
      if (pf[1] != "" && pf[2] != "") pymap[pf[1]] = pf[2]
    }
    close(ENVIRON["XP_LAYER_PY"])
    while ((getline rrow < ENVIRON["XP_LAYER_RS"]) > 0) {
      if (rrow == "") continue
      split(rrow, rf, "\t")
      if (rf[1] != "" && rf[2] != "") rsmap[rf[1]] = rf[2]
    }
    close(ENVIRON["XP_LAYER_RS"])
    n = 0
    while ((getline row < ENVIRON["XP_LAYER_TSV"]) > 0) {
      if (row == "") continue
      split(row, f, "\t")
      if (f[1] == "") continue
      n++
      # f[4] is `forbiddenImports`. It was parsed but never loaded, so the
      # field was dead config while reading as enforcement -- the #686 defect
      # shape, inside the fix for #686. A declared-forbidden edge always loses,
      # even when `allowedImports` also names it: an explicit denial must not be
      # silently cancelled by a broader grant.
      lname[n] = f[1]; lpat[n] = f[2]; lallow[n] = f[3]; lforb[n] = f[4]
      # Patterns are compiled once here. layer_of() runs twice per source file
      # (once for the importer, once per resolved target); recompiling there
      # meant ~5800 regex builds for this repo and dominated the 2s scan.
      lre[n] = pat2re(f[2])
      llen[n] = length(f[2])
    }
    close(ENVIRON["XP_LAYER_TSV"])
    if (n == 0) { print "LAYER_TABLE_EMPTY" > "/dev/stderr"; exit 3 }
  }
  function pat2re(p,   s) {
    s = p
    gsub(/[.]/, "\\.", s)
    gsub(/[*][*]/, "\001", s)
    gsub(/[*]/, "[^/]*", s)
    gsub(/\001/, ".*", s)
    return "^" s "$"
  }
  # Membership is decided by the LONGEST matching pattern, so a nested layer
  # beats its parent regardless of declaration order. First-match-wins would
  # make the verdict depend on YAML ordering.
  function layer_of(path,   best, blen, i) {
    best = 0; blen = -1
    for (i = 1; i <= n; i++) {
      if (llen[i] > blen && path ~ lre[i]) { blen = llen[i]; best = i }
    }
    return best
  }
  # #862: the same lookup for a RESOLVED IMPORT TARGET.
  #
  # resolve() strips the extension from a specifier, so `./router` arrives as
  # `src/router` while a pattern that names a FILE keeps it (`src/router.js`).
  # Matching only the literal form left every file-level boundary unenforced --
  # and an unclassified target is not a violation, so the verdict was "0
  # violations" over a real forbidden edge.
  #
  # A compiled pattern regex is therefore tried in both directions: as written,
  # and against the extension-stripped target. Directory patterns
  # (`src/lib/**`) end in a slash or a wildcard and match the first way, so they
  # are unaffected.
  function layer_of_target(tgt,   best, k, j, cand, exts, stem) {
    best = layer_of(tgt)
    if (best != 0) return best
    # #1189: Rust targets keep their `.rs` (the module index carries full paths),
    # so a file pattern written without the extension still has to match.
    stem = tgt
    if (sub(/[.]rs$/, "", stem) && stem != tgt) {
      best = layer_of(stem)
      if (best != 0) return best
    }
    # The target has NO extension (resolve() stripped it) while a FILE pattern
    # keeps one -- so the candidate is the target WITH each possible extension,
    # not the other way round. Getting this backwards looks equivalent and is
    # not: there is nothing to strip from `src/router`.
    if (tgt ~ /[.](ts|tsx|js|jsx|mjs|cjs)$/) return 0
    exts = "ts tsx js jsx mjs cjs"
    k = split(exts, E)
    for (j = 1; j <= k; j++) {
      cand = tgt "." E[j]
      best = layer_of(cand)
      if (best != 0) return best
    }
    return 0
  }
  function in_csv(list, val,   k, j, p) {
    k = split(list, p, ",")
    for (j = 1; j <= k; j++) if (p[j] == val) return 1
    return 0
  }
  # Does one list ENTRY describe this import? Two accepted forms, one answer.
  #
  #   * a bare layer name  -- matches the destination layer ("shared")
  #   * a path glob        -- matched against the resolved target path
  #
  # #862: the resolved target has its EXTENSION STRIPPED (resolve() maps
  # `./router` onto `src/router`), while a pattern naming a FILE keeps it
  # (`src/router.js`). The two never compared equal, so a file-level boundary was
  # never enforced -- and an unclassified target is not a violation, so the gate
  # reported "0 violations" over a real forbidden edge. Directory patterns end in
  # `/` or `/**` and were unaffected, which is why this survived: every example in
  # the docs used a directory.
  #
  # Both spellings of the tail are tried, so a file pattern works whether the
  # author wrote it with or without the extension.
  function entry_matches(entry, tgt, dstname,   stem) {
    if (entry == dstname) return 1
    if (entry ~ /[*]/) {
      if (tgt ~ pat2re(entry)) return 1
      stem = entry
      if (sub(/[.](ts|tsx|js|jsx|mjs|cjs)$/, "", stem) && stem != entry) {
        if (tgt ~ pat2re(stem)) return 1
      }
      return 0
    }
    if (tgt == entry || tgt ~ ("^" entry "/")) return 1
    # A file pattern without a trailing slash: compare the extension-stripped
    # target against the extension-stripped entry, and the target against the
    # entry as written.
    stem = entry
    if (stem ~ /[.](ts|tsx|js|jsx|mjs|cjs)$/) {
      sub(/[.](ts|tsx|js|jsx|mjs|cjs)$/, "", stem)
      if (tgt == stem) return 1
    }
    return 0
  }
  # `allowedImports` is written as path globs in this config ("src/shared/**")
  # but reads naturally as layer names ("domain"). Accept both: a path glob is
  # matched against the resolved target path, a bare identifier against the
  # destination layer name. Supporting only one form silently misreports every
  # edge that used the other, which is how an allow-list turns into a false
  # accusation.
  function allowed_ok(idx, tgt, dstname,   k, j, p) {
    k = split(lallow[idx], p, ",")
    for (j = 1; j <= k; j++) {
      if (p[j] == "") continue
      if (entry_matches(p[j], tgt, dstname)) return 1
    }
    return 0
  }
  # `forbiddenImports` is the inverse of `allowedImports`, evaluated with the
  # SAME two accepted forms (bare layer name or path glob) so a project cannot
  # get enforcement by accident of spelling. It is checked BEFORE the allow
  # list: an explicit denial wins over a broad grant. The alternative -- letting
  # allowedImports cancel a forbiddenImports entry -- would make the stricter
  # declaration the weaker one, which is the opposite of what a denial means.
  function forbidden_hit(idx, tgt, dstname,   k, j, p) {
    k = split(lforb[idx], p, ",")
    for (j = 1; j <= k; j++) {
      if (p[j] == "") continue
      if (entry_matches(p[j], tgt, dstname)) return 1
    }
    return 0
  }
  # Resolve a relative specifier against the importing file.
  function resolve(from, spec,   np, i, dir, res, k, pp, trail, sx) {
    sub(/[.](ts|tsx|js|jsx|mjs|cjs)$/, "", spec)
    if (spec !~ /^[.][.]?\//) return ""
    np = split(from, sx, "/")
    dir = ""
    for (i = 1; i < np; i++) dir = (dir == "" ? sx[i] : dir "/" sx[i])
    res = dir
    trail = spec
    while (trail ~ /^[.][.]?\//) {
      if (trail ~ /^[.]\//) { trail = substr(trail, 3); continue }
      trail = substr(trail, 4)
      if (res == "") return ""
      k = split(res, pp, "/"); res = ""
      for (i = 1; i < k; i++) res = (res == "" ? pp[i] : res "/" pp[i])
    }
    return (res == "" ? trail : res "/" trail)
  }
  FNR == 1 {
    file = FILENAME
    sub(/^[.][/]/, "", file)
    src = layer_of(file)
    # Classified-file accounting (#REVIEW-R5): a run where the config declares
    # layers but no file matches any of them is indistinguishable from a clean
    # tree, and reporting that as PASS is how "declared but unenforced" survives
    # one level deeper. Count both sides so the verdict can tell them apart.
    seen++
    if (src != 0) classified++
  }
  {
    line = $0
    # Skip whole-line comments only. A trailing-comment strip would eat the
    # // in http:// inside string literals.
    if (line ~ /^[ \t]*(\/\/|[#]|[*]|\/\*)/) next
    rest = line
    if (file ~ /[.]rs$/) {
      # #1189: Rust `use crate::...` imports resolve through the module index.
      while (match(rest, /(pub[ \t]+)?use[ \t]+crate::[A-Za-z0-9_:{},* \t]+;?/)) {
        spec = substr(rest, RSTART, RLENGTH)
        rest = substr(rest, RSTART + RLENGTH)
        sub(/^.*use[ \t]+/, "", spec)
        sub(/[ \t]*;$/, "", spec)
        sub(/::\{.*$/, "", spec)
        sub(/::\*$/, "", spec)
        sub(/^crate::/, "", spec)
        gsub(/::/, ".", spec)
        _rm = spec
        while (_rm != "" && !(_rm in rsmap) && index(_rm, ".") > 0) sub(/[.][A-Za-z0-9_]+$/, "", _rm)
        if (_rm == "" || !(_rm in rsmap)) continue
        tgt = rsmap[_rm]
        dst = layer_of_target(tgt)
        if (dst == 0 || dst == src) continue
        if (forbidden_hit(src, tgt, lname[dst])) {
          printf "%s\t%s\t%s\t%s\tforbidden\n", file, lname[src], lname[dst], tgt
          continue
        }
        if (allowed_ok(src, tgt, lname[dst])) continue
        printf "%s\t%s\t%s\t%s\n", file, lname[src], lname[dst], tgt
      }
      next
    }
    # Two specifier forms are scanned, alternating so both are found in one pass:
    #   ES/TS   import ... from "x"
    #   CJS     require("x")   (single-quoted form is scanned too)
    # The `require(` form was missing entirely, which left every .cjs file and its
    # dependencies unscanned. This repo holds 28 of them, several importing from
    # the generated mirror -- so the checker reported a clean tree while the very
    # edge its own config forbids existed on disk. A scanner that reads one of the
    # two import syntaxes is a scanner that can pass without looking.
    # Three specifier forms now. `import a.b.C;` (and `import static a.b.C.x;`)
    # was the missing one: the gate listed .java files but could not read a Java
    # import, so a forbidden cross-layer edge was reported as "0 violations" by a
    # gate that had classified 128 files (#943).
    # #972: Python adds two more spellings, and neither ends with a semicolon:
    #     import a.b            from a.b import c
    # The Java branch below requires `;`, so a Python line matched the generic
    # `import` arm and then failed to resolve -- which is why a Python tree could
    # be enumerated and still classify nothing.
    while (match(rest, /import[ \t]+(static[ \t]+)?[A-Za-z_][A-Za-z0-9_.]*[ \t]*;|import[ \t]+[A-Za-z_][A-Za-z0-9_.]*(,?[ \t]+[A-Za-z_][A-Za-z0-9_.]*)*[ \t]*$|from[ \t]+[A-Za-z_][A-Za-z0-9_.]*[ \t]+import|from[ \t]+"[^"]+"|from[ \t]+\047[^\047]+\047|require\([ \t]*"[^"]+"[ \t]*\)|require\([ \t]*\047[^\047]+\047[ \t]*\)/)) {
      spec = substr(rest, RSTART, RLENGTH)
      rest = substr(rest, RSTART + RLENGTH)
      # Python: `from a.b import c` -- keep the module, drop the imported names.
      if (spec ~ /^from[ \t]+[A-Za-z_][A-Za-z0-9_.]*[ \t]+import/) {
        _pm = spec
        sub(/^from[ \t]+/, "", _pm)
        sub(/[ \t]+import.*$/, "", _pm)
        if (src == 0 || _pm == "") continue
        _pt = (_pm in pymap) ? pymap[_pm] : ""
        if (_pt == "") continue
        _pd = layer_of_target(_pt)
        if (_pd == 0 || _pd == src) continue
        if (forbidden_hit(src, _pt, lname[_pd])) {
          printf "%s\t%s\t%s\t%s\tforbidden\n", file, lname[src], lname[_pd], _pt
          continue
        }
        if (allowed_ok(src, _pt, lname[_pd])) continue
        printf "%s\t%s\t%s\t%s\tnot-allowed\n", file, lname[src], lname[_pd], _pt
        continue
      }
      # Python: `import a.b` (optionally several, comma separated).
      if (spec ~ /^import[ \t]/ && spec !~ /;[ \t]*$/) {
        _ps = spec
        sub(/^import[ \t]+/, "", _ps)
        _pn = split(_ps, _pp, /,[ \t]*/)
        for (_pi = 1; _pi <= _pn; _pi++) {
          _pm = _pp[_pi]
          gsub(/[ \t]+$/, "", _pm)
          if (src == 0 || _pm == "") continue
          _pt = (_pm in pymap) ? pymap[_pm] : ""
          if (_pt == "") continue
          _pd = layer_of_target(_pt)
          if (_pd == 0 || _pd == src) continue
          if (forbidden_hit(src, _pt, lname[_pd])) {
            printf "%s\t%s\t%s\t%s\tforbidden\n", file, lname[src], lname[_pd], _pt
          } else if (!allowed_ok(src, _pt, lname[_pd])) {
            printf "%s\t%s\t%s\t%s\tnot-allowed\n", file, lname[src], lname[_pd], _pt
          }
        }
        continue
      }
      if (spec ~ /^import[ \t]/) {
        sub(/^import[ \t]+(static[ \t]+)?/, "", spec)
        sub(/[ \t]*;$/, "", spec)
        # A package name, not a path: resolve through the index built from the
        # scan set. A name that is not in the index is an external library, which
        # this gate cannot judge -- skip it rather than inventing a path.
        #
        # `import static a.b.C.member;` names a MEMBER, not a class, so the last
        # segment has to be dropped until a class is found. Bounded by the segment
        # count so a malformed name cannot loop.
        _probe = spec
        while (!(_probe in javamap) && index(_probe, ".") > 0) {
          sub(/[.][A-Za-z0-9_$]+$/, "", _probe)
        }
        if (!(_probe in javamap)) continue
        tgt = javamap[_probe]
        # fall through to the shared verdict below
        dst = layer_of_target(tgt)
        if (dst == 0 || dst == src) continue
        if (forbidden_hit(src, tgt, lname[dst])) {
          printf "%s\t%s\t%s\t%s\tforbidden\n", file, lname[src], lname[dst], tgt
          continue
        }
        if (allowed_ok(src, tgt, lname[dst])) continue
        printf "%s\t%s\t%s\t%s\tnot-allowed\n", file, lname[src], lname[dst], tgt
        continue
      }
      if (spec ~ /^from/) {
        sub(/^from[ \t]+["\047]/, "", spec)
        sub(/["\047]$/, "", spec)
      } else {
        sub(/^require\([ \t]*["\047]/, "", spec)
        sub(/["\047][ \t]*\)$/, "", spec)
      }
      if (src == 0 || spec == "") continue
      tgt = resolve(file, spec)
      if (tgt == "") continue
      # #862: a FILE-level layer pattern keeps its extension while the resolved
      # target does not, so membership is looked up through layer_of_target().
      # An unclassified target is silently not a violation, which is how a real
      # forbidden edge became "0 violations".
      dst = layer_of_target(tgt)
      if (dst == 0 || dst == src) continue
      # Denial before grant: an explicit forbiddenImports entry is never
      # cancelled by a broader allowedImports entry.
      if (forbidden_hit(src, tgt, lname[dst])) {
        printf "%s\t%s\t%s\t%s\tforbidden\n", file, lname[src], lname[dst], tgt
        continue
      }
      if (allowed_ok(src, tgt, lname[dst])) continue
      printf "%s\t%s\t%s\t%s\n", file, lname[src], lname[dst], tgt
    }
  }
  END {
    # Classified-file counts go to a side file, not stdout: stdout is the
    # findings stream the verdict reads, and mixing a summary line into it would
    # be parsed as a violation.
    if (ENVIRON["XP_LAYER_STATS"]) {
      printf "%d %d\n", seen, classified > ENVIRON["XP_LAYER_STATS"]
      close(ENVIRON["XP_LAYER_STATS"])
    }
  }
' $FILE_LIST 2>"$LAYER_SCAN_ERR")
rm -f "$LAYER_TSV_FILE"
# A scanner that wrote to stderr may have produced partial findings, and partial
# findings here read as "compliant". Say so rather than letting the silence stand.
if [ -s "$LAYER_SCAN_ERR" ]; then
  _layers_say "   ⚠️  the scanner wrote to stderr — findings may be incomplete:"
  sed 's/^/      /' "$LAYER_SCAN_ERR" | head -3

$FILE_LIST
PYLIST

fi

if [ -s "$LAYER_STATS_FILE" ]; then
  read -r LAYER_CLASSIFIED_FILES LAYER_CLASSIFIED < "$LAYER_STATS_FILE" || true
fi
rm -f "$LAYER_STATS_FILE"
case "$LAYER_CLASSIFIED_FILES" in ''|*[!0-9]*) LAYER_CLASSIFIED_FILES=0 ;; esac
case "$LAYER_CLASSIFIED" in ''|*[!0-9]*) LAYER_CLASSIFIED=0 ;; esac

# ─── 6. Verdict ─────────────────────────────────────────────────────────────
if [ -z "$FINDINGS" ]; then
  # Zero findings means one of two very different things: every classified file
  # obeyed the rules, or NO FILE was classified at all because the config and the
  # tree disagree. The first is a pass; the second is a config/reality drift and
  # calling it a pass is the "declared but unenforced" defect Gate 6 exists to
  # catch. Tell them apart before saying anything good.
  if [ "$LAYER_CLASSIFIED" -eq 0 ]; then
    _layers_verdict 3 \
      "⚠️  0 of $LAYER_CLASSIFIED_FILES scanned file(s) match any of the $LAYER_COUNT declared layer(s) — nothing was actually checked." \
      "layer_config_matches_no_files" \
      "   Declared patterns are checked against repo-relative paths." \
      "   A config for a different layout than this tree will never enforce anything."
  fi
  _layers_verdict 0 \
    "✅ Layer boundaries verified ($LAYER_COUNT layers, $LAYER_CLASSIFIED file(s) classified, 0 violations)." \
    "layers_checked"
fi
TOTAL=$(printf '%s\n' "$FINDINGS" | grep -c . || true)

# Ratchet: a recorded baseline is a debt ledger, not an amnesty.
# The comparison lives in its own file rather than inline: three levels of
# quoting (bash single quotes -> node source -> JSON) is where the tab-in-JSON
# bug hid, and a baseline that fails to parse must not be read as "no
# baseline" — that would make a broken ledger look like a fresh start.
if [ -f "$LAYER_BASELINE" ] && command -v node >/dev/null 2>&1; then
  NEW_FINDINGS=$(printf '%s\n' "$FINDINGS" | node "$(dirname "$0")/lib/layer-baseline.cjs" "$LAYER_BASELINE" 2>/dev/null)
  if [ $? -eq 4 ]; then
    _layers_verdict 2 \
      "❌ BLOCKED - $LAYER_BASELINE exists but cannot be parsed (fail-closed)." \
      "layer_baseline_unreadable"
  fi
else
  NEW_FINDINGS="$FINDINGS"
fi

NEW_COUNT=$(printf '%s\n' "$NEW_FINDINGS" | grep -c . || true)

if [ "$NEW_COUNT" -eq 0 ]; then
  _layers_verdict 3 \
    "⚠️  $TOTAL layer violation(s), all in baseline — no new violations." \
    "layers_checked_baselined"
fi

_layers_say "❌ BLOCKED - $NEW_COUNT new layer violation(s) (of $TOTAL total):"
# A forbidden edge and an unlisted edge are different diagnoses -- one says the
# import is explicitly denied, the other says nobody declared it -- and the fix
# differs (remove the import vs declare it). Name which one fired.
FORBIDDEN_SEEN=$(printf '%s\n' "$NEW_FINDINGS" | awk -F'\t' '$5=="forbidden"' | grep -c . || true)
printf '%s\n' "$NEW_FINDINGS" | head -10 | while IFS="$(printf '\t')" read -r f s d t why; do
  if [ "$why" = "forbidden" ]; then
    _layers_say "   - $f  [$s -> $d]  imports $t  (forbiddenImports)"
  else
    _layers_say "   - $f  [$s -> $d]  imports $t"
  fi
done
if [ "$NEW_COUNT" -gt 10 ]; then
  _layers_say "   ... and $((NEW_COUNT - 10)) more"
fi
if [ "${FORBIDDEN_SEEN:-0}" -gt 0 ]; then
  _layers_say "   Some edges are listed in a layer's forbiddenImports, an explicit denial."
fi
_layers_say "   A layer may import only what its allowedImports lists."
_layers_say "   To accept an existing violation, record it in $LAYER_BASELINE."
# #852: this block used a bare `exit 1`, so the exit-1 path was the ONE verdict
# that carried no `reason:` line. The gate entry recovers the reason by parsing
# `reason:` out of this output, so a real, measured layer BLOCK arrived at the
# report with an empty reason -- which then fell through to the
# "layers_config_not_enforced" placeholder and described the opposite situation
# (nothing measured, rather than a violation found).
#
# Going through _layers_verdict makes the reason structural: every exit code
# this script can produce now says why. A verdict without a reason is treated as
# a defect in this repository, and this was the last path that produced one.
#
# The edge kind is part of the reason because the two diagnoses differ: a
# forbidden edge must be removed, an unlisted one must be declared.
if [ "${FORBIDDEN_SEEN:-0}" -gt 0 ]; then
  _layers_reason="layer_violation_forbidden_import"
else
  _layers_reason="layer_violation_unlisted_import"
fi
_layers_verdict 1 "" "$_layers_reason"
