#!/usr/bin/env bats
# @test REQ-957 A push to a non-JavaScript project must run its suite, not just look for
#       a coverage file.
# @intent `xp_gate_run_full_suite_with_coverage` recognised two runners: a
#         `test:coverage` npm script, and a local vitest. Every other language fell to
#
#             _out=''
#             _rc=0
#
#         -- which records a SUCCESS without running anything -- and the helper then went
#         straight to reading a coverage artefact. Measured on a .NET 8 project with 251
#         xunit tests: pushing with no coverage file was blocked with "coverage could not
#         be measured", and pushing after running `dotnet test` by hand passed. The two
#         pushes differed only in whether an artefact existed; whether the suite had
#         passed was never asked.
#
#         The adapters have owned `run_coverage` for 17 languages all along. These cases
#         assert the helper CALLS it -- by observing the call, not by looking for the
#         function's definition, which a caller could stop using while it stayed defined.
#
#         The artefact half must survive: #907's AC-907-10 requires a PHP repository
#         that only writes cobertura.xml to still be measurable. Both hold at once --
#         run the adapter when there is one, read the artefact either way.
# @covers AC-957-01, AC-957-02, AC-957-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/stage-split.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK/adapters"
  cd "$WORK" || return 1
  git init -q -b feat/x .
  git config user.email test@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# A PHP-shaped repository: no package.json, no node_modules.
php_repo() {
  mkdir -p "$1"
  printf '<?php\n' > "$1/index.php"
  printf '<?php\n' > "$1/.sentinel.php"
  ( cd "$1" && git init -q -b feat/x . && git add -A \
      && git -c user.email=t@t.t -c user.name=T commit -q --no-verify -m init )
}

@test "AC-957-01: the suite runner CALLS the adapter (observed, not merely defined)" {
  local repo="$WORK/php1"
  php_repo "$repo"
  # The adapter writes a marker when its run_coverage is invoked. An implementation
  # that defines the helper but never calls it leaves the marker absent -- which is
  # exactly the defect, so the marker is the assertion.
  cat > "$WORK/adapters/php.sh" <<STUB
run_coverage() {
  echo "was-called" >> "$repo/.adapter-ran"
  return 0
}
STUB
  run bash -c '
    source "'"$LIB"'"
    xp_gate_detect_adapter_lang() { printf "%s" php; }
    xp_gate_run_adapter_suite() {
      bash -c "source \"'"$WORK"'/adapters/php.sh\"; run_coverage"
    }
    xp_gate_run_full_suite_with_coverage "'"$repo"'" >/dev/null 2>&1
  '
  [ -f "$repo/.adapter-ran" ] || {
    echo "the adapter's run_coverage was never called, so no suite ran"
    echo "yet the helper proceeded to read an artefact -- that is #957"
    false
  }
}

@test "AC-957-02: a failing suite is not pushed through (reverse judgement)" {
  local repo="$WORK/php2"
  php_repo "$repo"
  run bash -c '
    source "'"$LIB"'"
    xp_gate_detect_adapter_lang() { printf "%s" php; }
    xp_gate_run_adapter_suite() { return 7; }
    xp_gate_run_full_suite_with_coverage "'"$repo"'"
    echo "rc=$?"
  '
  [[ "$output" != *"rc=0"* ]] || {
    echo "a failing adapter suite was reported as measured"
    false
  }
}

@test "AC-957-03: a language with no adapter still falls back to the artefact (#907)" {
  # The other half. #907's AC-907-10 requires a PHP repo with only cobertura.xml to be
  # measurable; making "no adapter" a hard failure broke that. Both must hold.
  local repo="$WORK/php3"
  php_repo "$repo"
  mkdir -p "$repo/coverage"
  printf '<coverage line-rate="0.62"/>\n' > "$repo/coverage/cobertura.xml"
  run bash -c '
    source "'"$LIB"'"
    xp_gate_detect_adapter_lang() { return 1; }
    xp_gate_run_full_suite_with_coverage "'"$repo"'"
  '
  [ "$status" -eq 0 ]
  awk -v got="$output" 'BEGIN { exit !(got + 0 == 62) }' || {
    echo "a project whose toolkit writes an artefact must stay readable, got [$output]"
    false
  }
}
