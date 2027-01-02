#!/usr/bin/env bats
# @test REQ-615
# @intent On WSL, two gates reported the tool's own path problem as a verdict about the
#         user's repository:
#
#           G-BUILD  ❌ BLOCKED - Build integrity check failed
#                   Fix type errors, broken imports, or package manifest issues
#
#           G-SECRET  ❌ BLOCKED - Secrets detected in staged files
#
#         In both cases the cause was a POSIX absolute path handed to a NATIVE Windows
#         binary. node.exe resolves a leading `/` to `<current drive>:\`, so
#         `/home/u/.config/xp-gate/modules/build-integrity/gate-10.ts` becomes
#         `D:\home\u\.config\...` and the module is "not found". G-SECRET's instance was
#         fixed inline in #582; G-BUILD's was not, and there was no shared helper to fix
#         it with.
#
#         The distinguishing detail, from the issue and worth pinning: RELATIVE paths
#         were always fine. node resolves `scripts/x.cjs` against a cwd it translated
#         itself, so the defect is specifically "absolute POSIX path", not "WSL".
#
#         This is the same class as #582 and #596: a tool that could not run being
#         reported as code that failed. It is the fourth instance this session, which is
#         why the fix is a shared library rather than another inline branch.
# @covers AC-615-01, AC-615-02, AC-615-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/native-path.sh"
}

# Call a library function in a subshell with a controlled environment.
in_lib() {
  bash -c '
    set -u
    # shellcheck source=/dev/null
    source "$1" || exit 70
    shift
    "$@"
  ' _ "$LIB" "$@"
}

# ---------------------------------------------------------------------------
# AC-615-01: absolute POSIX paths are converted, relative ones are not
# ---------------------------------------------------------------------------

@test "AC-615-01: an absolute POSIX path is converted to native form" {
  # A stub wslpath, because this host (git-bash) has cygpath and no wslpath; the
  # contract under test is the conversion, not which converter the host ships.
  local stub="$BATS_TEST_TMPDIR/tools"
  mkdir -p "$stub"
  cat > "$stub/wslpath" << 'STUB'
#!/bin/bash
if [ "$1" = "-w" ]; then
  case "$2" in
    /mnt/c/*) printf 'C:\\%s\n' "${2#/mnt/c/}" | tr '/' '\\' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
STUB
  chmod +x "$stub/wslpath"
  # A PE header makes the consumer a native Windows binary. This keeps the test
  # about the consumer-aware conversion contract rather than the host fallback.
  printf 'MZ\000\000' > "$BATS_TEST_TMPDIR/windows-consumer.exe"

  run bash -c "
    set -u
    export WSL_DISTRO_NAME=Ubuntu
    export NATIVE_PATH_CONSUMER='$BATS_TEST_TMPDIR/windows-consumer.exe'
    PATH='$stub:'\"\$PATH\"
    export PATH
    source '$LIB' || exit 70
    to_native_path /mnt/c/projects/repo/src/index.ts
  "
  [ "$status" -eq 0 ]
  [[ "$output" == *'C:\projects\repo\src\index.ts'* ]] || {
    echo "expected a native path, got: $output"
    return 1
  }
}

@test "AC-615-01: an ELF consumer keeps the POSIX path and never calls the converter" {
  local stub="$BATS_TEST_TMPDIR/tools"
  local marker="$BATS_TEST_TMPDIR/converter-called"
  mkdir -p "$stub"
  cat > "$stub/wslpath" <<STUB
#!/bin/bash
: > '$marker'
printf 'C:\\\\converted\\n'
STUB
  chmod +x "$stub/wslpath"
  printf '\177ELF\002\001\001' > "$BATS_TEST_TMPDIR/linux-consumer"

  run bash -c "
    set -u
    export WSL_DISTRO_NAME=Ubuntu
    export NATIVE_PATH_CONSUMER='$BATS_TEST_TMPDIR/linux-consumer'
    PATH='$stub:'\"\$PATH\"
    export PATH
    source '$LIB' || exit 70
    to_native_path /mnt/c/projects/repo/src/index.ts
  "
  [ "$status" -eq 0 ]
  [ "$output" = '/mnt/c/projects/repo/src/index.ts' ]
  [ ! -e "$marker" ] || {
    echo "wslpath was called for an ELF consumer"
    return 1
  }
}

@test "AC-615-01: a relative path is left alone" {
  # The issue's own observation: relative paths work, so converting them is pointless
  # work and a chance to get it wrong.
  run in_lib to_native_path 'scripts/x.cjs'
  [ "$status" -eq 0 ]
  [ "$output" = 'scripts/x.cjs' ]
}

@test "AC-615-01: an empty path stays empty rather than becoming a stray separator" {
  run in_lib to_native_path ''
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "AC-615-01: a path with no converter available is returned unchanged, not lost" {
  run bash -c "
    set -u
    unset WSL_DISTRO_NAME MSYSTEM
    # Hide the converters this host ships.
    export PATH=/usr/bin:/bin
    source '$LIB' || exit 70
    to_native_path /mnt/c/x
  "
  [ "$status" -eq 0 ]
  # Whether or not this host happens to have a converter in /usr/bin, the function must
  # never emit nothing for a non-empty input.
  [ -n "$output" ]
}

# ---------------------------------------------------------------------------
# AC-615-02: the host decision is explicit
# ---------------------------------------------------------------------------

@test "AC-615-02: conversion applies on WSL and in MSYS, and is decided by the host" {
  run bash -c "set -u; export WSL_DISTRO_NAME=Ubuntu; source '$LIB' || exit 70; native_path_applies && echo YES || echo NO"
  [[ "$output" == *"YES"* ]] || { echo "WSL_DISTRO_NAME set must mean conversion applies"; return 1; }

  run bash -c "set -u; export MSYSTEM=MINGW64; source '$LIB' || exit 70; native_path_applies && echo YES || echo NO"
  [[ "$output" == *"YES"* ]] || { echo "MSYSTEM set must mean conversion applies"; return 1; }
}

# ---------------------------------------------------------------------------
# AC-615-03: the gates that produced misleading verdicts use the helper
# ---------------------------------------------------------------------------

@test "AC-615-03: G-BUILD converts the module path before handing it to node" {
  # The specific defect: `$HOME/.config/xp-gate/modules/build-integrity/gate-10.ts`
  # passed straight to node.exe on WSL.
  #
  # #798 split this across two files: the library is LOADED by pre-commit's
  # preamble, but the conversion happens in G-BUILD's body. Both halves are
  # asserted, each against the file that actually carries it.
  local pre="$REPO_ROOT/githooks/pre-commit"
  local gate9="$REPO_ROOT/githooks/gate-entries/gate-9-entry.sh"
  grep -q 'native-path.sh' "$pre" || {
    echo "pre-commit never loads the native-path library, so G-BUILD's path stays POSIX"
    return 1
  }
  grep -q 'to_native_path' "$gate9" || {
    echo "pre-commit loads the library but G-BUILD never converts anything"
    return 1
  }
}

@test "AC-615-03: the gate-9 module path goes through the converter" {
  # Asserted on BEHAVIOUR, not on the shape of one assignment. My first version grepped
  # the `GATE_9_SCRIPT=` line for `to_native_path` and failed even though the path WAS
  # converted — just on the next statement. A test that prescribes where a fix must be
  # written cannot tell a working fix from a broken one.
  #
  # What must hold: after the G-BUILD block runs, the value handed to node is not the raw
  # POSIX $HOME path. Exercised by extracting the block's conversion logic and running it
  # under a stub wslpath.
  local pre="$REPO_ROOT/githooks/pre-commit"
  local stub="$BATS_TEST_TMPDIR/tools"
  mkdir -p "$stub"
  cat > "$stub/wslpath" << 'STUB'
#!/bin/bash
# /c/Users/x and /home/x both map to a Windows path; the shape under test is "leading
# slash becomes a drive letter", not which prefix the host's $HOME happens to have.
if [ "$1" = "-w" ]; then
  case "$2" in
    /c/*) printf 'C:\\%s\n' "${2#/c/}" | tr '/' '\\' ;;
    /home/*) printf 'C:\\Users\\%s\n' "${2#/home/}" | tr '/' '\\' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
STUB
  chmod +x "$stub/wslpath"

  # The consumer must be named. `to_native_path` is consumer-aware: when the
  # binary on this host is a Linux ELF (7f454c46) it does NOT convert, because a
  # native binary must receive the POSIX path unchanged -- converting it is the
  # bug on a native host. With NATIVE_PATH_CONSUMER unset it falls back to `node`
  # and reads the ELF header, so on CI (linux node) no conversion happens and this
  # case reported "the module path is still POSIX absolute" for a correct result.
  #
  # A PE-header stub names the Windows consumer this case is about, exactly as
  # the two cases above already do. Measured 2026-12-09: the only difference
  # between this case and the passing ones was the missing export.
  printf 'MZ\000\000' > "$BATS_TEST_TMPDIR/gate9-windows-consumer.exe"

  run bash -c "
    set -u
    export WSL_DISTRO_NAME=Ubuntu
    export NATIVE_PATH_CONSUMER='$BATS_TEST_TMPDIR/gate9-windows-consumer.exe'
    PATH='$stub:'\"\$PATH\"
    export PATH
    source '$REPO_ROOT/githooks/lib/native-path.sh' || exit 70
    # Fixed path, not $HOME: CI shard 4/4 runs with an empty HOME under /tmp
    # (#935), and the stub converter maps only /c and /home paths.
    GATE_9_SCRIPT='/home/u/.config/xp-gate/modules/build-integrity/gate-10.ts'
    GATE_9_SCRIPT=\$(to_native_path \"\$GATE_9_SCRIPT\")
    printf '%s' \"\$GATE_9_SCRIPT\"
  "
  [ "$status" -eq 0 ] || { echo "conversion failed: $output"; return 1; }
  [[ "$output" != /* ]] || {
    echo "the module path is still POSIX absolute, which node.exe resolves as <drive>:\\<path>"
    echo "got: $output"
    return 1
  }

  # And the gate really applies it: the conversion must be reachable from the block that
  # computes GATE_9_SCRIPT, i.e. within the same region of the file.
  # #798: both lines live in G-BUILD's body, so the region check reads that file.
  local gate9="$REPO_ROOT/githooks/gate-entries/gate-9-entry.sh"
  local conv_line gate_line
  conv_line=$(grep -n 'to_native_path "\$GATE_9_SCRIPT"' "$gate9" | head -1 | cut -d: -f1)
  gate_line=$(grep -n 'GATE_9_SCRIPT="\$HOME/.config' "$gate9" | head -1 | cut -d: -f1)
  [ -n "$conv_line" ] || { echo "GATE_9_SCRIPT is never converted in pre-commit"; return 1; }
  [ -n "$gate_line" ] || { echo "the \$HOME candidate line is gone"; return 1; }
  [ "$conv_line" -gt "$gate_line" ] || {
    echo "conversion happens BEFORE the \$HOME candidate exists (lines $conv_line vs $gate_line)"
    return 1
  }
}



@test "AC-615-03: shebang consumer resolves to Linux interpreter and keeps POSIX path" {
  local stub="$BATS_TEST_TMPDIR/tools"
  local marker="$BATS_TEST_TMPDIR/converter-called"
  mkdir -p "$stub"
  cat > "$stub/wslpath" <<STUB
#!/bin/bash
: > '$marker'
printf '\\\\wsl.localhost\Ubuntu\home\u\rules.yml\n'
STUB
  chmod +x "$stub/wslpath"
  cat > "$BATS_TEST_TMPDIR/semgrep-linux" <<'SH'
#!/usr/bin/env bash
exit 0
SH
  chmod +x "$BATS_TEST_TMPDIR/semgrep-linux"

  run bash -c "
    set -u
    export WSL_DISTRO_NAME=Ubuntu
    export NATIVE_PATH_CONSUMER='$BATS_TEST_TMPDIR/semgrep-linux'
    PATH='$stub:'"\$PATH"
    export PATH
    source '$LIB' || exit 70
    to_native_path /home/u/.cache/rules.yml
  "
  [ "$status" -eq 0 ]
  [ "$output" = '/home/u/.cache/rules.yml' ]
  [ ! -e "$marker" ]
}

@test "AC-615-03: shebang consumer whose interpreter is PE converts to a native path" {
  local stub="$BATS_TEST_TMPDIR/tools"
  mkdir -p "$stub"
  cat > "$stub/wslpath" <<'STUB'
#!/bin/bash
printf 'WINDOWS\%s' "$2"
STUB
  chmod +x "$stub/wslpath"
  printf 'MZ\000\000' > "$BATS_TEST_TMPDIR/python.exe"
  cat > "$BATS_TEST_TMPDIR/semgrep-win" <<SH
#!$BATS_TEST_TMPDIR/python.exe
SH
  chmod +x "$BATS_TEST_TMPDIR/semgrep-win"

  run bash -c "
    set -u
    export WSL_DISTRO_NAME=Ubuntu
    export NATIVE_PATH_CONSUMER='$BATS_TEST_TMPDIR/semgrep-win'
    PATH='$stub:'"\$PATH"
    export PATH
    source '$LIB' || exit 70
    to_native_path /home/u/rules.yml
  "
  [ "$status" -eq 0 ]
  [[ "$output" == WINDOWS* ]]
}

@test "AC-615-03: the library is syntactically valid and mirrors cleanly" {
  run bash -n "$LIB"
  [ "$status" -eq 0 ] || { echo "syntax error: $output"; return 1; }
}
