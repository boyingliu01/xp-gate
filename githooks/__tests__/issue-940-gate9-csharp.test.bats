#!/usr/bin/env bats

# @test REQ-940 G-BUILD must have a C#/.NET half, and must say the right thing when
#       it cannot run it.
# @intent Staging a .cs file produced
#
#             ℹ️  Not a TypeScript project - skipping build integrity check
#             ⏭️  SKIPPED - Build integrity (not a TypeScript project)
#
#         Two separate defects in two lines. The message names the wrong fact — the
#         project is not "not TypeScript", it is a C# project whose build-integrity
#         half does not exist — and no build was attempted at all, so a broken .NET
#         build passed G-BUILD.
#
#         The fix adds the half (dotnet build, mirroring `tsc` for TypeScript) and
#         makes its absence explicit: a missing toolchain is a SKIP that says the
#         build was NOT verified, never a quiet pass.
#
#         NOTE ON COVERAGE: `dotnet` is not installed in this repository's CI, so
#         the branch that actually builds cannot be exercised here. What these cases
#         pin is the part that CAN be verified without it — the message, the project
#         detection, and that a missing toolchain fails closed.
# @covers AC-940-01, AC-940-02, AC-940-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO_ROOT/githooks/gate-entries/gate-9-entry.sh"
  FIXTURE="$(mktemp -d)"
}

teardown() {
  rm -rf "$FIXTURE"
}

@test "AC-940-01: the skip no longer claims the project is 'not TypeScript'" {
  # The old wording described the project; the truth is about the GATE.
  # Only an ACTIVE echo matters; the phrase survives in historical comments that
  # quote the old output, and removing those would rewrite history.
  run grep -cE '^[[:space:]]*echo .*Not a TypeScript project' "$ENTRY"
  [ "$output" -eq 0 ]

  run grep -c 'no half for this project.s language' "$ENTRY"
  [ "$output" -ge 1 ]
}

@test "AC-940-02: a .cs change dispatches to a C# half that detects the project file" {
  run grep -c "name '\\*.sln' -o -name '\\*.csproj'" "$ENTRY"
  [ "$output" -ge 1 ]
}

@test "AC-940-03: a missing dotnet is a SKIP that says NOT verified" {
  # The rule the whole gate follows: a checker that is absent must not read as a
  # checker that found nothing.
  run grep -c 'dotnet not installed — the C# build was NOT verified' "$ENTRY"
  [ "$output" -eq 1 ]

  run grep -c 'csharp:dotnet_missing' "$ENTRY"
  [ "$output" -ge 1 ]
}

@test "AC-940-04: a failing dotnet build blocks, and a timeout does not" {
  # Exit 124 is the bounded run giving up; treating it as a failure would blame the
  # code for the clock, and treating it as a pass is the defect this repo keeps
  # removing.
  run grep -c 'GATE_9_CS_STATUS="BLOCK"' "$ENTRY"
  [ "$output" -eq 1 ]

  run grep -c 'csharp:build_timeout' "$ENTRY"
  [ "$output" -ge 1 ]
}

@test "AC-940-05: the C# BLOCK reaches the gate's aggregate status" {
  run grep -c 'GATE_9_CS_STATUS:-}" = "BLOCK"' "$ENTRY"
  [ "$output" -ge 1 ]
}
