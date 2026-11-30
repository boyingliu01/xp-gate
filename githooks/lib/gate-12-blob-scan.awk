# ============================================================================
# Gate 12 blob scanner -- ONE awk process for the whole change set.
#
# WHY THIS FILE EXISTS
#   The gate asked git once per file per check, and piped through tail/head/grep
#   inside the per-file loop. Measured on this machine (2026-11-19, 300 staged
#   plain-text files):
#
#       original design (4 git spawns + tail/head/grep/od per file)   4m22s
#       batching only the binary classification                       3m14s
#       batching the blob fetch but keeping tail|head in the loop     6m25s
#       this scanner                                                  0.32s
#
#   The third line is the one worth keeping: removing the git calls but leaving
#   a `tail | head | grep` per file made the gate SLOWER. Isolated costs that
#   explain it:
#       300 x `git show ":$f"`            26.2s
#       300 x `git diff --numstat -- $f`  27.0s
#       300 x `tail | head` (only)        21.8s
#   ~53s of the original 262s was git; the rest was the pipe stages, each a
#   process. The rule this encodes: nothing may be spawned inside a per-file
#   loop. One awk over one stream is O(1) processes.
#
# INPUT
#   stdin  stdout of `git cat-file --batch`, requested as `:<path>` per staged
#          file in the SAME order as the path list.
#   -v paths="a|b|c"
#          The staged paths, '|'-separated. Not newline-separated: a staged path
#          may itself contain a newline, and this gate exists to look at exactly
#          that kind of awkward input.
#
# OUTPUT
#   Three lines, `<tag>:<space separated paths>`:
#       WS:        a line ends with a space or a tab
#       NOEOF:     a non-empty blob whose final byte is not \n
#       CONFLICT:  a line is 7 x '<', '=' or '>' followed by a space or EOL
#
# FRAMING
#   git writes "<sha> blob <size>\n" then exactly <size> bytes then "\n", and
#   repeats. Reading by <size> is what makes NOEOF representable at all: the
#   body is consumed by byte count, so a shortfall on the final line IS the
#   missing newline. (The previous implementation captured the blob with $(...),
#   which strips trailing newlines -- so a correctly terminated file reported
#   its last visible character and was flagged every single time.)
#
#   Binary files are filtered out before this runs, so no body line contains a
#   NUL. That is the precondition for the binary filter; do not remove it.
#
#   BYTES, NOT CHARACTERS (#863). The arithmetic subtracts from a size git
#   reports in BYTES, so the per-line count must be bytes too. `length($0)` is
#   bytes only in a single-byte locale: under C.UTF-8 gawk returns the CHARACTER
#   count, so every non-ASCII line came up short and the file was reported as
#   missing a final newline that was demonstrably there. Measured 2026-11-29 on a
#   file whose last byte is 0a:
#
#       LC_ALL=C.UTF-8 ... | awk -f gate-12-blob-scan.awk   -> NOEOF: doc.md
#       LC_ALL=C        ... | awk -f gate-12-blob-scan.awk   -> (nothing)
#
#   Two verdicts for one input, decided by an environment variable.
#
#   The fix lives in the CALLER (gate-12-file-hygiene.sh): the scanner is now
#   always invoked with LC_ALL=C, so `length()` is bytes on every awk. That is
#   the standard's own mitigation and it is portable across gawk / mawk /
#   busybox -- a per-character UTF-8 width table was tried first and does not
#   work: gawk offers no way to read a character's code point (sprintf("%d", c)
#   yields 0), so the fallback path silently measured characters anyway.
#
#   This comment stays because the invariant it states is what the caller must
#   uphold: ANY future call site has to run this program under a byte locale.
# ============================================================================

# Refuse to run in a character-oriented locale rather than produce a wrong
# verdict. Detecting it here means a call site that forgets LC_ALL=C fails
# loudly instead of reporting phantom NOEOF lines on every non-ASCII file.
BEGIN {
  nu = split(paths, U, "|")
  ui = 1
  ws = ""; noeof = ""; conf = ""

  _PROBE = "\344\270\255"
  if (length(_PROBE) != 3) {
    printf "gate-12-blob-scan: awk is counting CHARACTERS, not bytes (locale %s).\n", ENVIRON["LC_ALL"]
    print "  This scanner compares against byte sizes from git; under a UTF-8 locale"
    print "  every non-ASCII file would be reported as missing its final newline."
    print "  Invoke it as: LC_ALL=C awk -f gate-12-blob-scan.awk"
    print ""
    # `exit` still runs the END block, which would print the three empty tags and
    # look like a clean result. Guard the END block instead of relying on exit.
    _REFUSED = 1
    exit 3
  }
}

# A lookup that failed is reported as "<name> missing" -- never a size line.
/ missing\r?$/ { ui++; next }

{
  size = $NF
  sub(/\r$/, "", size)
  if (size !~ /^[0-9]+$/) next        # not a header line; nothing to attribute

  name = (ui <= nu) ? U[ui] : ""
  ui++

  remaining = size + 0
  if (remaining == 0) {               # empty blob: no line to check, no byte
    getline
    next
  }

  bad_ws = 0
  bad_conf = 0
  ends_nl = 1
  while (remaining > 0) {
    if ((getline body) <= 0) { ends_nl = 0; break }
    n = length(body) + 1              # + the newline getline consumed
    if (n > remaining) { n = remaining; ends_nl = 0 }   # final line had no \n
    if (body ~ /[ \t]$/) bad_ws = 1
    if (body ~ /^(<{7}|={7}|>{7})([ \t]|$)/) bad_conf = 1
    remaining -= n
  }
  # git writes one newline AFTER each object. It is only there to be skipped
  # when the body itself was newline-terminated; when it was not, the next
  # getline already points at the following header and consuming a line here
  # would swallow it -- which is exactly how a blob without an EOF newline used
  # to corrupt the attribution of the file after it.
  if (ends_nl) getline

  if (bad_ws)   ws   = ws   " " name
  if (bad_conf) conf = conf " " name
  if (!ends_nl) noeof = noeof " " name
}

END {
  # A refused run prints nothing: emitting "WS:\nNOEOF:\nCONFLICT:" would read
  # as a clean scan, which is the failure shape the refusal exists to prevent.
  if (_REFUSED) exit 3
  printf "WS:%s\nNOEOF:%s\nCONFLICT:%s\n", ws, noeof, conf
}
