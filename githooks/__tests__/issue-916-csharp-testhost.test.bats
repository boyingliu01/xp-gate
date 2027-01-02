#!/usr/bin/env bats

# #916: a testhost that never STARTED must not be reported as "tests failed".
#
# The adapter already distinguishes the two (see its header: "a gate that reads
# the former as the latter would block every commit in a working repo"). The
# distinction was carried by a regex listing error MESSAGES, and it missed the
# real one:
#
#   pattern: 'test host 进程已退出'   (a space, lower-case 'host')
#   actual : 'Testhost 进程已退出'    (no space, capital 'T')
#
# `grep -i` handles the case; nothing handles the spacing. So a machine that
# lacks the target runtime -- very common: .NET 10 installed, project targets
# net8.0 -- had `dotnet test` exit 1 with that message, the regex missed, and
# run_tests returned 1. G-TEST/G-COVERAGE read it as failing tests and blocked the commit
# for a repository whose tests are fine.
#
# The fix is in two halves, and the ACs below pin both:
#   AC-916-01/02  the message shapes are recognised (the narrow fix)
#   AC-916-03     a missing runtime is detected BEFORE the run, from the project's
#                 target framework -- message matching cannot converge, because
#                 the wording changes with the SDK and its language

setup() {
  REPO_ROOT="$BATS_TEST_DIRNAME/../.."
  ADAPTER="$REPO_ROOT/githooks/adapters/csharp.sh"
  FIXTURE=$(mktemp -d)
}

teardown() {
  rm -rf "$FIXTURE"
}

# A dotnet shim whose `test` prints $1 to stdout and exits $2, and whose
# `--list-runtimes` prints $3. Written as a script rather than a function so the
# adapter's own `"$dotnet" test` invocation resolves it like the real binary.
_make_dotnet() {
  local test_output="$1" test_rc="$2" runtimes="$3"
  mkdir -p "$FIXTURE/bin"
  cat > "$FIXTURE/bin/dotnet" <<SHIM
#!/usr/bin/env bash
case "\$1" in
  --list-runtimes) printf '%s\n' "$runtimes"; exit 0 ;;
  test) printf '%s\n' "$test_output"; exit $test_rc ;;
  *) exit 0 ;;
esac
SHIM
  chmod +x "$FIXTURE/bin/dotnet"
}

_make_test_project() {
  mkdir -p "$FIXTURE/tests"
  # The Test.Sdk reference is what makes _has_test_project() recognise this as a
  # test project at all; without it the adapter stops earlier with a different
  # reason code and these ACs would pass for the wrong cause.
  cat > "$FIXTURE/tests/App.Tests.csproj" <<'CSPROJ'
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0-windows</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
  </ItemGroup>
</Project>
CSPROJ
}

_run_tests() {
  bash -c "
    cd '$FIXTURE'
    PATH='$FIXTURE/bin':\$PATH; export PATH
    source '$ADAPTER'
    run_tests
  "
}

# ---------------------------------------------------------------------------
# AC-916-01: the message the reporter actually saw.
# ---------------------------------------------------------------------------

@test "#916 AC-916-01: 'Testhost 进程已退出' (no space) is an environment fault, not a test failure" {
  _make_dotnet "源\"...\\App.Tests.dll\"的 Testhost 进程已退出，但出现错误: You must install or update .NET to run this application." 1 \
    "Microsoft.NETCore.App 10.0.15 [/usr/share/dotnet/shared/Microsoft.NETCore.App]"
  _make_test_project

  run _run_tests

  # Either environment-fault reason is a correct answer, and both are the same
  # statement: nothing was verified, so this is not a test verdict. Which one
  # fires depends on which detection runs first -- the project-based runtime
  # probe, or the message backstop behind it. Pinning one would make the test
  # depend on the ORDER of two correct detections.
  [ "$status" -eq 2 ]
  [[ "$output" == *"XP_G1_REASON: dotnet_test_host_fault"* || "$output" == *"XP_G1_REASON: dotnet_runtime_missing"* ]]
}

# ---------------------------------------------------------------------------
# AC-916-02: the English spelling of the same fault.
# ---------------------------------------------------------------------------

@test "#916 AC-916-02: 'The test host exited' is an environment fault" {
  _make_dotnet "Test host process exited with error: You must install or update .NET to run this application." 1 \
    "Microsoft.NETCore.App 10.0.15 [/usr/share/dotnet/shared/Microsoft.NETCore.App]"
  _make_test_project

  run _run_tests

  [ "$status" -eq 2 ]
  [[ "$output" == *"XP_G1_REASON: dotnet_test_host_fault"* || "$output" == *"XP_G1_REASON: dotnet_runtime_missing"* ]]
}

# ---------------------------------------------------------------------------
# AC-916-03: a missing target runtime is detected before running anything.
# ---------------------------------------------------------------------------

@test "#916 AC-916-03: a project whose target runtime is not installed is a SKIP, not a run" {
  # net8.0-windows needs Microsoft.WindowsDesktop.App 8; only 10 is installed.
  # This must be decided WITHOUT parsing dotnet's message: the shim prints a
  # perfectly ordinary test failure, and the adapter must never reach it.
  _make_dotnet "Failed!  - Failed: 3, Passed: 0" 1 \
    "Microsoft.NETCore.App 10.0.15 [/usr/share/dotnet/shared/Microsoft.NETCore.App]
Microsoft.WindowsDesktop.App 10.0.15 [/usr/share/dotnet/shared/Microsoft.WindowsDesktop.App]"
  _make_test_project

  run _run_tests

  [ "$status" -eq 2 ]
  [[ "$output" == *"XP_G1_REASON: dotnet_runtime_missing"* ]]
  # The run must not have produced a test verdict at all.
  [[ "$output" != *"Failed: 3"* ]]
}

# ---------------------------------------------------------------------------
# AC-916-04: reverse judgement -- a genuine test failure still reports 1.
# ---------------------------------------------------------------------------

@test "#916 AC-916-04: real failing tests are still a test failure, with the runtime present" {
  _make_dotnet "Failed!  - Failed: 2, Passed: 7" 1 \
    "Microsoft.NETCore.App 8.0.11 [/usr/share/dotnet/shared/Microsoft.NETCore.App]
Microsoft.WindowsDesktop.App 8.0.11 [/usr/share/dotnet/shared/Microsoft.WindowsDesktop.App]"
  _make_test_project

  run _run_tests

  [ "$status" -eq 1 ]
}

@test "#916 AC-916-04b: passing tests still report 0" {
  # A net8.0-windows project needs Microsoft.WindowsDesktop.App, not NetCore:
  # the first draft of this fixture listed NetCore and the adapter correctly
  # refused to run -- which is the probe working, not a defect.
  #
  # The `NetCore` spelling is also kept from dotnet's own output, to prove the
  # match is case-insensitive rather than tuned to one spelling.
  _make_dotnet "Passed!  - Failed: 0, Passed: 9" 0 \
    "Microsoft.NetCore.App 8.0.11 [/usr/share/dotnet/shared/Microsoft.NetCore.App]
Microsoft.WindowsDesktop.App 8.0.11 [/usr/share/dotnet/shared/Microsoft.WindowsDesktop.App]"
  _make_test_project

  run _run_tests

  [ "$status" -eq 0 ]
}
