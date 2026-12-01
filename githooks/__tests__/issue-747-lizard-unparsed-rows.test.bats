#!/usr/bin/env bash
# @test REQ-747
# @intent lizard does not fail on source it cannot parse -- it reports a function with
#         plausible numbers and exits 0. Measured on this host with lizard 1.25:
#
#           $ printf 'function broken( {\n  if (a) {\n' > bad.ts
#           $ lizard --csv bad.ts
#           2,2,7,1,2,"broken@1-2@bad.ts","bad.ts","broken","broken ( {} if ( a )",1,2
#           $ echo $?
#           0
#
#         A 2-line fragment that is not valid TypeScript is reported as a function with
#         CCN 2 -- indistinguishable, in the columns Gate 3 reads, from a genuine small
#         function. The reporter established three more shapes of the same family
#         (lambda frames not created, callback counts lost, some languages silently
#         skipping the nesting penalty), and their conclusion is the one this test
#         adopts: CogC/CCN cannot be trusted raw on a file lizard could not parse.
#
# @intent WHAT GATE 3 CAN ACT ON. Of the reporter's defects, only one is visible in the
#         CSV Gate 3 already reads: the SIGNATURE column carries the unparsed remnant.
#
#           broken.ts:  "broken ( {} if ( a )"        <- a `{` where a parameter list was
#           good.ts:    "f ( a )"                     <- a normal parameter list
#
#         So the gate marks a file whose signature contains an unclosed `{` or an
#         unbalanced parenthesis as NOT ANALYSED, and reports it, instead of counting
#         its numbers as a verdict. Not counting it is the whole point: a number
#         produced by a failed parse is not a low number, it is no number.
# @covers AC-747-01, AC-747-02

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q .
  git config user.email t@t.t
  git config user.name t
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

command -v lizard >/dev/null 2>&1 || skip_lizard() { skip "lizard not installed"; }

# The predicate Gate 3 needs: a signature carrying `{` or `}` means lizard stopped at a
# brace instead of a parameter list -- it never understood the declaration.
_suspect_rows() {
  awk -F, '{ if ($9 ~ /[{}]/) n++ } END { print n+0 }'
}

@test "AC-747-01: a file lizard cannot parse is detectable in the CSV it emits" {
  command -v lizard >/dev/null 2>&1 || skip "lizard not installed"
  # The exact shape measured on this host: invalid TS, CCN 2, exit 0.
  printf 'function broken( {\n  if (a) {\n' > bad.ts

  local csv count
  csv=$(lizard --csv bad.ts 2>/dev/null)
  [ -n "$csv" ] || skip "lizard produced no CSV for this fixture"

  count=$(printf '%s\n' "$csv" | _suspect_rows)
  [ "$count" -ge 1 ] || {
    echo "an unparsed file produced no suspect row; signature was:"
    printf '%s\n' "$csv" | head -1
    echo "Gate 3 would count CCN 2 from a fragment that is not valid TypeScript."
    return 1
  }
}

@test "AC-747-02 anti-vacuity: a well-formed file is NOT marked suspect" {
  command -v lizard >/dev/null 2>&1 || skip "lizard not installed"
  # A predicate that flags everything would make the case above pass while marking every
  # real finding unanalysed.
  cat > good.ts <<'TS'
function f(a: number) {
  if (a) {
    return 1;
  }
  return 0;
}
TS

  local csv count
  csv=$(lizard --csv good.ts 2>/dev/null)
  [ -n "$csv" ] || skip "lizard produced no CSV for this fixture"

  count=$(printf '%s\n' "$csv" | _suspect_rows)
  [ "$count" -eq 0 ] || {
    echo "a well-formed file was marked suspect; signature was:"
    printf '%s\n' "$csv" | head -1
    return 1
  }
}
