#!/usr/bin/env bats

# @test REQ-932 coverlet's output location must be readable by the coverage probe.
# @intent Measured in the issue: a .NET project running
#
#             dotnet test --collect:"XPlat Code Coverage"
#
#         writes `tests/<Project>.Tests/TestResults/<guid>/coverage.cobertura.xml`
#         -- a GUID-named directory under the TEST project, never at the repo root.
#         `xp_gate_read_coverage_artefact` scanned four fixed root paths, so it
#         printed nothing, and G-COVERAGE blocked with
#
#             ❌ G-COVERAGE: coverage % is below the 80% floor
#
#         while the report sitting in the tree said 90.1%. Copying the file to
#         `coverage/cobertura.xml` by hand made the same push pass -- the probe
#         could not see where the toolchain actually writes.
# @covers AC-932-01, AC-932-02, AC-932-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  STAGE_LIB="$REPO_ROOT/githooks/lib/stage-split.sh"
  STATUS_LIB="$REPO_ROOT/githooks/lib/gate-status.sh"
  FIXTURE="$(mktemp -d)"
}

teardown() {
  rm -rf "$FIXTURE"
}

# A Cobertura report with the given line rate, as coverlet writes it.
write_coverlet() {
  local dir="$1" rate="$2"
  mkdir -p "$dir"
  cat > "$dir/coverage.cobertura.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<coverage line-rate="$rate" branch-rate="0.5" version="1.9">
  <packages />
</coverage>
XML
}

@test "AC-932-01: a coverlet report under TestResults is found" {
  write_coverlet "$FIXTURE/tests/VoiceBridge.Tests/TestResults/406544c6-1111-2222-3333-444455556666" "0.901"

  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; xp_gate_read_coverage_artefact '$FIXTURE'"
  [ "$status" -eq 0 ]
  [ "$output" = "90.1" ]
}

@test "AC-932-02: a repo-root report still wins, so the old layouts are unchanged" {
  # Reverse judgement: adding a probe must not disturb the paths that worked.
  write_coverlet "$FIXTURE/tests/App.Tests/TestResults/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" "0.50"
  mkdir -p "$FIXTURE/coverage"
  cat > "$FIXTURE/coverage/cobertura.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<coverage line-rate="0.97" version="1.9"><packages /></coverage>
XML

  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; xp_gate_read_coverage_artefact '$FIXTURE'"
  [ "$output" = "97.0" ]
}

@test "AC-932-03: a tree with no coverage artefact still reports nothing" {
  # The probe must stay able to say "unmeasured"; that is what rc 2 in #928 keys on.
  mkdir -p "$FIXTURE/src"
  echo 'console.log(1)' > "$FIXTURE/src/a.js"

  run bash -c "source '$STATUS_LIB'; source '$STAGE_LIB'; xp_gate_read_coverage_artefact '$FIXTURE'"
  [ "$output" = "" ]
}
