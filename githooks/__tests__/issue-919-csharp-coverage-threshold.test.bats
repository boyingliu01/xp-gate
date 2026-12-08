#!/usr/bin/env bats

# #919: a project's declared coverage floor must be the floor that is enforced.
#
# `_resolve_coverage_threshold()` (pre-commit) resolves the number from the
# repo's own declaration, in the order the tools themselves use:
#
#     pyproject.toml [tool.coverage.report] fail_under
#     .coveragerc                          fail_under
#     vitest.config.*                      coverage.thresholds.lines
#
# and falls back to 80 otherwise. Measured on 2026-12-08: there is no C#/Go/Rust/
# Java branch at all, so a .NET project is judged against 80 no matter what it
# declares, and `threshold_source` records "default (no coverage threshold
# declared)" for a project that declared one.
#
# The consequence is not a missed finding -- it is a MANUFACTURED one. The issue
# reports a .NET repo measured at 52% and blocked against a floor nobody set:
#
#     ❌ BLOCKED - csharp coverage 52% below 80% threshold
#
# and the only ways out are "reach an arbitrary 80%" or `--no-verify`. A gate
# that cannot be satisfied by declaring the truth is failing open in reverse.
#
# WHAT IS CHECKED HERE
# --------------------
# The resolver is extracted from pre-commit by sourcing the hook text up to the
# call, so these cases exercise the REAL function rather than a copy of it. A
# test that re-implemented the order would pass while the hook did something
# else -- the shape #561/#605 were both about.
#
# `COVERAGE_THRESHOLD_SOURCE` is asserted as well as the number: the audit record
# has to answer "what coverage does this repo require, and who said so", and a
# bare number cannot.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  HOOK="$REPO_ROOT/githooks/pre-commit"
  WORK=$(mktemp -d)
}

teardown() {
  rm -rf "$WORK"
}

# Source only the resolver out of pre-commit and run it in $WORK.
#
# The function is self-contained (it reads files relative to the cwd and touches
# nothing else), so extracting it keeps the test honest without starting the
# hook. Extraction is by line range so that a change to its dependencies breaks
# this loudly instead of silently testing a stale copy.
_run_resolver() {
  bash -c "
    cd '$WORK'
    $(sed -n '/^_resolve_coverage_threshold() {/,/^}/p' "$HOOK")
    _resolve_coverage_threshold >/dev/null
    printf '%s|%s' \"\$_rct_value\" \"\$COVERAGE_THRESHOLD_SOURCE\"
  "
}

# ---------------------------------------------------------------------------
# AC-919-01: a project that declares nothing keeps the historical 80.
# ---------------------------------------------------------------------------

@test "#919 AC-919-01: no declaration keeps the historical default of 80" {
  run _run_resolver
  [ "$status" -eq 0 ]
  [[ "$output" == "80|default"* ]]
}

# ---------------------------------------------------------------------------
# AC-919-02: the .NET declarations are read.
# ---------------------------------------------------------------------------

@test "#919 AC-919-02: coverlet's <Threshold> in a test csproj is honoured" {
  mkdir -p "$WORK/tests"
  cat > "$WORK/tests/App.Tests.csproj" <<'CSPROJ'
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="coverlet.msbuild" Version="6.0.2">
      <PrivateAssets>all</PrivateAssets>
    </PackageReference>
  </ItemGroup>
</Project>
CSPROJ
  cat > "$WORK/tests/coverlet.runsettings" <<'XML'
<RunSettings>
  <DataCollectionRunSettings>
    <DataCollectors>
      <DataCollector friendlyName="XPlat code coverage">
        <Configuration>
          <Format>cobertura</Format>
        </Configuration>
      </DataCollector>
    </DataCollectors>
  </DataCollectionRunSettings>
</RunSettings>
XML
  # The threshold this project declares, in the file coverlet reads.
  cat > "$WORK/tests/coverlet.msbuild.props" <<'PROPS'
<Project>
  <PropertyGroup>
    <Threshold>65</Threshold>
  </PropertyGroup>
</Project>
PROPS

  run _run_resolver
  [[ "$output" == "65|"* ]]
}

@test "#919 AC-919-02b: Directory.Build.props <CoverageThreshold> is honoured" {
  cat > "$WORK/Directory.Build.props" <<'PROPS'
<Project>
  <PropertyGroup>
    <CoverageThreshold>72</CoverageThreshold>
  </PropertyGroup>
</Project>
PROPS

  run _run_resolver
  [[ "$output" == "72|"* ]]
}

# ---------------------------------------------------------------------------
# AC-919-03: the declared order still wins for the languages that had it.
# ---------------------------------------------------------------------------

@test "#919 AC-919-03: pyproject.toml still outranks a .NET declaration" {
  # Reverse judgement: adding C# must not change who wins for a polyglot repo.
  cat > "$WORK/pyproject.toml" <<'TOML'
[tool.coverage.report]
fail_under = 85
TOML
  cat > "$WORK/Directory.Build.props" <<'PROPS'
<Project>
  <PropertyGroup>
    <CoverageThreshold>72</CoverageThreshold>
  </PropertyGroup>
</Project>
PROPS

  run _run_resolver
  [[ "$output" == "85|"*"pyproject"* ]]
}

@test "#919 AC-919-03b: a non-numeric declaration falls back to 80, never to 0" {
  # A malformed value must not widen the gate: 0 would pass every project.
  cat > "$WORK/Directory.Build.props" <<'PROPS'
<Project>
  <PropertyGroup>
    <CoverageThreshold>abc</CoverageThreshold>
  </PropertyGroup>
</Project>
PROPS

  run _run_resolver
  [[ "$output" == "80|"* ]]
}

# ---------------------------------------------------------------------------
# AC-919-04: the source is recorded, so the audit can say who decided.
# ---------------------------------------------------------------------------

@test "#919 AC-919-04: the resolved value names where it came from" {
  cat > "$WORK/Directory.Build.props" <<'PROPS'
<Project>
  <PropertyGroup>
    <CoverageThreshold>72</CoverageThreshold>
  </PropertyGroup>
</Project>
PROPS

  run _run_resolver
  # "default" would mean the declaration was not seen; the field must name the file.
  [[ "$output" == *"|Directory.Build.props"* ]]
}
