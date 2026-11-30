#!/usr/bin/env bats
#
# @test REQ-863 Gate 12's no-eof-newline check counts CHARACTERS, not bytes
# @intent The blob scanner decides "the final line had no newline" by byte
#         arithmetic: git cat-file --batch reports the object SIZE in bytes, and
#         the scanner subtracts `length(body) + 1` per line.
#
#         In a UTF-8 locale gawk's length() returns CHARACTERS, not bytes, so a
#         line containing any non-ASCII character makes the subtraction come up
#         short and the file is reported as missing its final newline. The
#         scanner's own comment states the precondition as "no body line
#         contains a NUL and `length($0) + 1` is a faithful byte count" -- true
#         only for single-byte encodings, which is exactly what a Chinese
#         codebase is not.
#
#         Measured 2026-11-29, LANG=C.UTF-8, on a file whose last byte is 0a:
#
#             $ git show :a.md | tail -c 1 | xxd
#             00000000: 0a                                       .
#             $ ... | awk -f gate-12-blob-scan.awk
#             NOEOF: a.md
#
#         And the report is honest about being wrong in a specific way: with
#         LC_ALL=C the same input reports nothing, so the defect is the locale,
#         not the file. This is not Windows-specific.
#
#         Why it matters more than a cosmetic warning: the gate fires on every
#         file that contains non-ASCII text, so the signal "this file really is
#         missing its newline" is destroyed by noise, and the natural response
#         is to ignore the gate.
#
# @covers AC-863-01 a non-ASCII file that ends with a newline is NOT reported
# @covers AC-863-02 a non-ASCII file that really lacks the newline IS reported
# @covers AC-863-03 anti-vacuity: pure-ASCII behaviour is unchanged
# @covers AC-863-04 the scan is locale-independent (same answer under C and C.UTF-8)

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SCANNER="$REPO_ROOT/githooks/lib/gate-12-blob-scan.awk"
  WORK="$(mktemp -d)"
  cd "$WORK" || return 1
  git init -q
  git config user.email "test@example.com"
  git config user.name "Gate 12 Test"
  git config core.hooksPath /dev/null
}

teardown() {
  cd / || return 0
  rm -rf "$WORK"
}

# Run the scanner exactly the way _g12_scan_blobs does: one `git cat-file
# --batch` stream for the whole set, and the awk run under LC_ALL=C because the
# scanner compares against BYTE sizes. $1 overrides the awk locale (used only by
# the guard case, to prove the scanner refuses a character locale).
scan() {
  local staged paths awk_locale
  staged="$(git diff --cached --name-only)"
  paths="$(printf %s "$staged" | tr '\n' '|')"
  awk_locale="${1-C}"
  printf '%s\n' "$staged" | sed 's/^/:/' \
    | git cat-file --batch 2>/dev/null \
    | LC_ALL="$awk_locale" awk -v paths="$paths" -f "$SCANNER" 2>/dev/null
}

@test "AC-863-01: a non-ASCII file ending with a newline is not reported" {
  # Two CJK lines plus a newline. The final byte IS 0a; nothing is missing.
  printf '# \xe4\xb8\xad\xe6\x96\x87\xe6\xa0\x87\xe9\xa2\x98\n\xe7\xac\xac\xe4\xb8\x80\xe8\xa1\x8c\xe5\x86\x85\xe5\xae\xb9\n' > doc.md
  git add doc.md

  # Guard the premise: if the fixture stopped ending in a newline this test
  # would pass for the wrong reason.
  [ "$(git show :doc.md | tail -c 1 | od -An -tx1 | tr -d ' \n')" = "0a" ] || {
    echo "fixture is wrong: it does not end with a newline"
    false
  }

  run scan
  case "$output" in
    *"NOEOF: doc.md"*)
      echo "a file whose last byte is 0x0a was reported as missing its newline."
      echo "The scanner subtracted CHARACTERS from a BYTE size (gawk length()"
      echo "in a UTF-8 locale), so every non-ASCII line shortened the count."
      echo "observed:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-863-02: a non-ASCII file that really lacks the newline IS reported" {
  # Same multibyte content, but the final newline is genuinely absent. The fix
  # must not silence the check for non-ASCII files -- that would trade a false
  # positive for a false negative on the exact population it was firing on.
  printf '# \xe4\xb8\xad\xe6\x96\x87\xe6\xa0\x87\xe9\xa2\x98\n\xe7\xac\xac\xe4\xb8\x80\xe8\xa1\x8c\xe5\x86\x85\xe5\xae\xb9' > truncated.md
  git add truncated.md

  [ "$(git show :truncated.md | tail -c 1 | od -An -tx1 | tr -d ' \n')" != "0a" ] || {
    echo "fixture is wrong: it unexpectedly ends with a newline"
    false
  }

  run scan
  case "$output" in
    *"NOEOF: truncated.md"*) : ;;
    *)
      echo "a file with no final newline was NOT reported; the check went blind:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-863-03 anti-vacuity: pure-ASCII behaviour is unchanged" {
  printf 'first line\nsecond line\n' > fine.txt
  printf 'first line\nsecond line' > bad.txt
  git add fine.txt bad.txt

  run scan
  case "$output" in
    *"NOEOF: fine.txt"*)
      echo "a correct ASCII file is now reported -- the fix broke the base case"
      printf '%s\n' "$output"
      false
      ;;
  esac
  case "$output" in
    *"NOEOF: bad.txt"*) : ;;
    *)
      echo "an ASCII file with no final newline is no longer reported:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-863-04: the scanner REFUSES a character-oriented locale instead of guessing" {
  # The gate invokes the scanner under LC_ALL=C. A future call site that forgets
  # would otherwise get byte-arithmetic done on character counts -- silently
  # wrong for every non-ASCII file. The scanner now detects that and exits 3 with
  # a message, so the defect cannot come back through a new call site.
  #
  # This asserts the REFUSAL rather than "same verdict in both locales": making
  # the numbers agree would require decoding code points in awk, and gawk cannot
  # (sprintf("%d", c) returns 0), so the honest fix is to constrain the locale and
  # fail loudly when it is not constrained.
  printf '# \xe4\xb8\xad\xe6\x96\x87\n' > cjk.md
  git add cjk.md

  run scan "C.UTF-8"
  if [ "$(locale charmap 2>/dev/null)" != "UTF-8" ]; then
    skip "this machine's C.UTF-8 is not a multibyte locale; the guard cannot fire"
  fi
  case "$output" in
    *"counting CHARACTERS"*) : ;;
    *)
      echo "under a UTF-8 locale the scanner produced a verdict instead of refusing:"
      printf '%s\n' "$output"
      false
      ;;
  esac
  # ...and it must NOT have emitted findings from the wrong unit.
  case "$output" in
    *"NOEOF:"*)
      echo "the scanner emitted findings while measuring characters:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-863-06: a scanner that REFUSED does not read as 'no findings'" {
  # Delphi round-1 (feasibility seat): the scanner exits 3 in a character locale,
  # but its caller was `... | awk ... || return 0` -- so the refusal became
  # "nothing found" and the gate continued with empty sets. The guard existed and
  # the caller discarded its verdict, which is the same fail-open the guard was
  # added to prevent, one level up.
  #
  # Asserted on the CALL SITE because driving the whole gate into a UTF-8 locale
  # is not portable; the property is structural -- a non-zero scanner status must
  # not be swallowed.
  local call
  call=$(grep -n 'LC_ALL=C awk -v paths' "$REPO_ROOT/githooks/gate-12-file-hygiene.sh" | head -1)
  [ -n "$call" ] || { echo "scanner invocation not found"; false; }
  case "$call" in
    *"|| return 0"*)
      echo "the scanner's non-zero status is discarded, so a REFUSED run"
      echo "(exit 3) is indistinguishable from a clean scan:"
      printf '%s\n' "$call"
      false
      ;;
  esac
}

@test "AC-863-07: the scanner-failure report precedes every PASS path" {
  # Delphi payload-B round 5 (feasibility seat, HIGH): `_g12_scan_blobs` sets the
  # error and returns 0, so the report only reaches the reader if execution reaches
  # the verdict block. Both PASS branches are guarded by `HYGIENE_ISSUES -eq 0`,
  # and the failure increments it -- but that is an ORDERING property, and ordering
  # is what a future early return breaks silently.
  #
  # Pinned structurally: the line numbers must show the report BEFORE the first
  # PASS branch, so a new `return` inserted above it fails here instead of quietly
  # swallowing the failure.
  local gate report_line pass_line
  gate="$REPO_ROOT/githooks/gate-12-file-hygiene.sh"
  report_line=$(grep -n 'GATE_12_BLOB_SCAN_ERROR:-}' "$gate" | tail -1 | cut -d: -f1)
  pass_line=$(grep -n 'PASSED - No file hygiene issues detected' "$gate" | head -1 | cut -d: -f1)
  [ -n "$report_line" ] || { echo "the scanner-failure report is gone"; false; }
  [ -n "$pass_line" ] || { echo "the PASS branch is gone; this test is stale"; false; }
  [ "$report_line" -lt "$pass_line" ] || {
    echo "the scanner-failure report sits AFTER the PASS branch:"
    echo "  report at line $report_line, PASS at $pass_line"
    false
  }
  # ...and it must actually increment the issue counter, or the PASS guard passes.
  local block
  block=$(sed -n "${report_line},$((report_line + 5))p" "$gate")
  case "$block" in
    *"HYGIENE_ISSUES=\$((HYGIENE_ISSUES + 1))"*) : ;;
    *)
      echo "the scanner-failure report does not count as a hygiene issue, so the"
      echo "gate can still report PASS over a scan that did not run:"
      printf '%s\n' "$block"
      false
      ;;
  esac
}

@test "AC-863-05: the real gate invocation is byte-oriented" {
  # The previous four cases exercise the scanner directly. This one reads the
  # CALL SITE, because the fix is only durable if the gate itself passes LC_ALL=C:
  # a passing scanner with an unconstrained caller is the original defect.
  local gate line
  gate="$REPO_ROOT/githooks/gate-12-file-hygiene.sh"
  # Ignore comment lines: the file explains this rule in prose, and matching the
  # explanation instead of the code would make the assertion pass on text alone.
  # Look for the INVOCATION (`awk ... -f "$GATE_12_SCANNER"`), not a path probe.
  line=$(grep -v '^[[:space:]]*#' "$gate" | grep 'awk.*-f "\$GATE_12_SCANNER"' | head -1)
  [ -n "$line" ] || { echo "no scanner invocation found in the gate"; false; }
  case "$line" in
    *"LC_ALL=C awk"*) : ;;
    *)
      echo "the gate invokes the scanner without LC_ALL=C:"
      printf '%s\n' "$line"
      echo "Under a UTF-8 locale this measures characters against a byte size and"
      echo "reports every non-ASCII file as missing its final newline."
      false
      ;;
  esac
}

