#!/usr/bin/env bats

setup() {
  TEST_DIR=$(mktemp -d)
  # #798: the Stage-2 coverage arms live in gate-entries/gate-5-entry.sh now, so
  # the sed/awk extraction below reads THAT file. Pointing HOOK_PATH at
  # pre-commit extracts nothing (the block is no longer there) and every case
  # then fails against an empty harness rather than a coverage verdict.
  HOOK_PATH="$BATS_TEST_DIRNAME/../gate-entries/gate-5-entry.sh"
  cd "$TEST_DIR" || return 1
  mkdir -p coverage tests
  # The production PowerShell arm intentionally SKIPs projects with no Pester
  # tests. Provide a real test source so every case reaches coverage enforcement.
  cat > tests/Example.Tests.ps1 <<'PS'
Describe 'Example' {
  It 'passes' {
    $true | Should -BeTrue
  }
}
PS
  cat > coverage/coverage-summary.json <<'JSON'
{"total":{"lines":{"pct":1.26}}}
JSON
  # #806 G5a: a repository with NO Pester tests cannot produce coverage.xml, so the
  # gate reports "no Pester tests in this project" and SKIPs before ever reading the
  # report -- measured: every case below then failed on a missing "PowerShell
  # coverage: N%" line, against a gate that had correctly declined to measure.
  #
  # The fixture therefore carries the marker the detection keys on. It is not run
  # (Pester is not invoked here); it exists so the arm under test is reachable.
  printf 'Describe "fixture" { It "is a marker" { 1 | Should -Be 1 } }\n' > tests/Fixture.Tests.ps1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

extract_stage2_harness() {
  local harness="$TEST_DIR/stage2-coverage.sh"

  {
    printf '%s\n' '#!/usr/bin/env bash'
    printf '%s\n' 'set -o pipefail'
    printf '%s\n' 'CURRENT_LANG=powershell'
    printf '%s\n' 'COV_EXIT=0'
    printf '%s\n' 'COVERAGE_ENFORCED=false'
    # #798: the gate bodies return rather than exit, so the extracted arm is
    # wrapped in a function and CALLED. Running it as a bare script makes
    # `return 1` a bash error that exits 0, which would silently turn every
    # BLOCK assertion below into a pass.
    printf '%s
' 'stage2_arm() {'
    # The extracted text is a `case` ARM, not a statement list; it only
    # parses inside a case block.
    printf '%s
' '  case "$CURRENT_LANG" in'
    # Extract the Stage-2 PowerShell arm by its boundary, not by the first
    # `      ;;`: the arm contains a nested case, whose own terminator sits at a
    # deeper indent but a fixed-indent sed still stops early and silently
    # exercises half the arm.
    awk '
      /^    "powershell"\)$/ { capture = 1 }
      capture { print }
      capture && /^    (([a-z]+)|\*)\)$/ && !/"powershell"\)$/ { exit }
      capture { seen = 1 }
      capture && /^      ;;$/ { exit }
    ' "$HOOK_PATH"
    printf '%s
' '  esac'
    printf '%s
' '}'
    printf '%s
' 'stage2_arm'
  } > "$harness"
  chmod +x "$harness"
  printf '%s\n' "$harness"
}

write_pester_report() {
  local missed="$1"
  local covered="$2"

  cat > coverage.xml <<XML
<?xml version="1.0" encoding="UTF-8"?>
<report>
  <package>
    <class><counter type="LINE" missed="99" covered="1" /></class>
  </package>
  <counter type="LINE" missed="$missed" covered="$covered" />
</report>
XML
}

@test "PowerShell Stage 2 uses the final Pester LINE counter instead of stale TypeScript coverage" {
  write_pester_report 6 53
  harness=$(extract_stage2_harness)

  run bash "$harness"

  [ "$status" -eq 0 ]
  [[ "$output" =~ "PowerShell coverage: 90%" ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 blocks when Pester LINE coverage is below 80 percent" {
  write_pester_report 3 7
  harness=$(extract_stage2_harness)

  run bash "$harness"

  [ "$status" -ne 0 ]
  [[ "$output" =~ "BLOCKED - PowerShell coverage 70% below 80% threshold" ]]
}

@test "PowerShell Stage 2 passes exact 80 percent coverage" {
  write_pester_report 1 4
  harness=$(extract_stage2_harness)

  run bash "$harness"

  [ "$status" -eq 0 ]
  [[ "$output" =~ "PowerShell coverage: 80%" ]]
}

@test "PowerShell Stage 2 blocks raw 79.5 percent coverage before display rounding" {
  write_pester_report 41 159
  harness=$(extract_stage2_harness)

  run bash "$harness"

  [ "$status" -ne 0 ]
  [[ "$output" =~ "BLOCKED - PowerShell coverage 80% below 80% threshold" ]]
}

@test "PowerShell Stage 2 BLOCKS on a zero-total LINE counter and never borrows TypeScript coverage" {
  write_pester_report 0 0
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS on a negative missed counter and never borrows TypeScript coverage" {
  write_pester_report -1 5
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "PowerShell coverage: 125%" ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS on a negative covered counter and never borrows TypeScript coverage" {
  write_pester_report 5 -1
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS on a non-finite missed counter and never borrows TypeScript coverage" {
  write_pester_report Infinity 5
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS on a non-finite covered counter and never borrows TypeScript coverage" {
  write_pester_report 5 Infinity
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS on malformed Pester coverage and never borrows TypeScript coverage" {
  printf '%s\n' '<report><counter type="BRANCH" missed="0" covered="10" /></report>' > coverage.xml
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: an unusable report is no evidence, so the gate must not exit 0.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"Could not parse PowerShell coverage from coverage.xml"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "PowerShell Stage 2 BLOCKS when Pester coverage is missing and never borrows TypeScript coverage" {
  # `setup` already creates tests/Example.Tests.ps1, but this case needs the
  # "tests exist, coverage.xml absent" state specifically: with NO Pester tests
  # the arm is an explicit SKIP (#806 G5a), a different verdict than the one
  # this case is named after.
  ls tests/*.Tests.ps1 >/dev/null
  rm -f coverage.xml
  harness=$(extract_stage2_harness)

  run bash "$harness"

  # #570: no coverage.xml means Pester coverage never ran, so the gate has no
  # evidence to answer with. That is a BLOCK, not a note.
  [ "$status" -eq 1 ]
  [[ "$output" == *"BLOCKED"* ]]
  [[ "$output" == *"coverage.xml not found"* ]]
  [[ ! "$output" =~ "1% below 80%" ]]
}

@test "canonical and npm PowerShell coverage enforcement hooks remain byte-identical" {
  # #798: the enforcement arm ships in gate-entries/gate-5-entry.sh, and HOOK_PATH
  # points there. Compare that pair -- comparing it against the npm pre-commit
  # (a different file that legitimately differs) reports drift that does not
  # exist and hides the drift that would.
  run cmp "$HOOK_PATH" "$BATS_TEST_DIRNAME/../../src/npm-package/hooks/gate-entries/gate-5-entry.sh"

  [ "$status" -eq 0 ]
}
