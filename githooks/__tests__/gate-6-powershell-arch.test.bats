#!/usr/bin/env bats
# @test REQ-1093
# @intent Gate 6 需要 PowerShell 架构臂：发现约定路径的架构检查器（architecture.yaml 的
#         powershell.layers 由项目检查器强制），执行并按退出码判定；无检查器/无 pwsh 时
#         诚实 SKIP 且原因与 no_archlint_detector 区分。
# @covers AC-1093-01, AC-1093-02, AC-1093-03

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE6="$REPO/githooks/gate-entries/gate-6-entry.sh"

setup() {
  WORK="$(mktemp -d)"
  cd "$WORK"
}

teardown() {
  cd /
  rm -rf "$WORK"
}

@test "AC-1093-01: discovers convention-path PowerShell architecture checker" {
  mkdir -p tools
  printf 'exit 0\n' > tools/Test-PowerShellArchitecture.ps1
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_powershell_arch_checker' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Test-PowerShellArchitecture.ps1"* ]]
}

@test "AC-1093-02: no checker -> empty (honest SKIP, not a pass)" {
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_powershell_arch_checker' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "AC-1093-03: config key overrides convention path" {
  mkdir -p custom
  printf 'exit 0\n' > custom/MyArchCheck.ps1
  printf 'powershell:\n  checker: custom/MyArchCheck.ps1\n' > architecture.yaml
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_powershell_arch_checker' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
  [[ "$output" == *"MyArchCheck.ps1"* ]]
}

@test "AC-1093-03: checker in a DIFFERENT section is NOT selected (scoped parser)" {
  mkdir -p custom tools
  printf 'exit 0\n' > custom/TypeScriptChecker.ps1
  printf 'typescript:\n  checker: custom/TypeScriptChecker.ps1\npowershell:\n  enabled: true\n' > architecture.yaml
  # powershell has no checker; convention checker should be used, not the TS one.
  printf 'exit 0\n' > tools/Test-PowerShellArchitecture.ps1
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_powershell_arch_checker' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Test-PowerShellArchitecture.ps1"* ]]
  [[ "$output" != *"TypeScriptChecker"* ]]
}

@test "AC-1093-03: quoted checker value is parsed without quotes" {
  mkdir -p custom
  printf 'exit 0\n' > custom/Quoted.ps1
  printf 'powershell:\n  checker: "custom/Quoted.ps1"\n' > architecture.yaml
  run bash -c 'cd "$1" && source "$2" >/dev/null 2>&1 && _gate6_powershell_arch_checker' _ "$WORK" "$GATE6"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Quoted.ps1"* ]]
  [[ "$output" != *'"'* ]]
}
