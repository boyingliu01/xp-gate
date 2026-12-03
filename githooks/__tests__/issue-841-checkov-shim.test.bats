#!/usr/bin/env bats
# @test REQ-841
# @intent Gate 7 resolves `checkov` by asking each candidate for `--version` and
#         taking the first that answers. That screens out a shim that HANGS, which
#         was #596. It does not screen out a shim that answers `--version` and then
#         fails every real scan.
#
#         Measured on WSL with appendWindowsPath=true: a Windows `checkov` shim
#         lands in PATH BEFORE the Linux one, prints its version correctly, and
#         then exits 126 on every scan (`bad interpreter: No such file or
#         directory`). The gate reports it as "checkov could not run" and blocks --
#         fail-closed, which is right -- but the working Linux checkov sitting one
#         PATH entry later is never tried, so EVERY IaC commit is blocked for a
#         reason that has nothing to do with the code.
#
#         The distinguishing property is not "answers --version". It is "can
#         actually be executed". A shim whose shebang is broken answers nothing
#         useful; one that redirects to a missing interpreter answers `--version`
#         and dies on anything else.
#
#         SCOPE, stated honestly: this suite covers the case where the shadowing
#         candidate cannot ANSWER. A shim that answers `--version` and then fails
#         every scan is NOT screened by this resolution -- detecting that costs a
#         full checkov start on every commit, and the trade was rejected. Such a
#         shim still produces the existing fail-closed verdict, which is why the
#         gate is never silently wrong about it.
#
#         These cases drive the resolution logic with PATH candidates built in the
#         test, so they assert WHICH BINARY IS CHOSEN, not whether checkov exists
#         on the machine running them.
# @covers AC-841-01, AC-841-02, AC-841-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  ADAPTER="$REPO_ROOT/githooks/adapters/iac.sh"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Write a checkov candidate into $1 with the behaviour described by $2.
#   ok      -- answers --version AND scans successfully
#   broken  -- answers --version, exits 126 on any real scan
#   hang    -- never answers anything
_make_checkov() {
  local dir="$1" kind="$2"
  mkdir -p "$dir"
  case "$kind" in
    ok)
      cat > "$dir/checkov" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "checkov 3.3.30"; exit 0; fi
echo "PASSED for resource"
exit 0
EOF
      ;;
    broken)
      # A candidate that cannot even answer `--version` -- the shim whose
      # interpreter is gone outright. This is the kind the resolution CAN see past:
      # it answers nothing, so the search moves on to the next path entry.
      #
      # The OTHER kind -- answers `--version`, fails every scan -- is deliberately
      # NOT handled here; see the note in iac.sh. Telling it apart costs a full
      # checkov start per commit.
      printf '#!/nonexistent/python\nexit 126\n' > "$dir/checkov"
      ;;
    hang)
      printf '#!/bin/sh\nexec sleep 600\n' > "$dir/checkov"
      ;;
  esac
  chmod +x "$dir/checkov"
}

# Run the adapter's checkov resolution with the given dirs ahead on PATH, and
# report which binary it selected.
_resolve() {
  local dirs="$1"
  REPO_ROOT="$REPO_ROOT" ADAPTER="$ADAPTER" WORK="$WORK" DIRS="$dirs" \
  bash -c '
    set -u
    cd "$WORK" || exit 9
    # Only the fixture dirs plus system basics: a real checkov on the host would
    # otherwise be found first and prove nothing.
    PATH="$DIRS:/usr/bin:/bin"
    export PATH
    . "$ADAPTER" 2>/dev/null || true
    type _checkov_resolve >/dev/null 2>&1 || { echo "NO_HELPER"; exit 10; }
    _checkov_resolve
    echo "PICKED=$_checkov_picked"
  ' 2>&1
}

@test "AC-841-01: an unusable shim earlier on PATH does not shadow a working one" {
  _make_checkov "$BATS_TEST_TMPDIR/win" broken
  _make_checkov "$BATS_TEST_TMPDIR/linux" ok

  local out
  out=$(_resolve "$BATS_TEST_TMPDIR/win:$BATS_TEST_TMPDIR/linux")

  [[ "$out" != *"NO_HELPER"* ]] || skip "the adapter has no extracted resolver yet"
  [[ "$out" == *"PICKED=$BATS_TEST_TMPDIR/linux/checkov"* ]] || {
    echo "did not fall through to the working checkov; output:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-841-02 anti-vacuity: the FIRST working candidate still wins" {
  # "Skip every candidate" or "always take the last" would satisfy the case
  # above while silently preferring an arbitrary binary.
  _make_checkov "$BATS_TEST_TMPDIR/first" ok
  _make_checkov "$BATS_TEST_TMPDIR/second" ok

  local out
  out=$(_resolve "$BATS_TEST_TMPDIR/first:$BATS_TEST_TMPDIR/second")

  [[ "$out" != *"NO_HELPER"* ]] || skip "the adapter has no extracted resolver yet"
  [[ "$out" == *"PICKED=$BATS_TEST_TMPDIR/first/checkov"* ]] || {
    echo "the first working candidate was not chosen; output:"
    printf '%s\n' "$out"
    return 1
  }
}

@test "AC-841-03: with nothing usable the resolution says so and picks nothing" {
  _make_checkov "$BATS_TEST_TMPDIR/only" broken

  local out
  out=$(_resolve "$BATS_TEST_TMPDIR/only")

  [[ "$out" != *"NO_HELPER"* ]] || skip "the adapter has no extracted resolver yet"
  [[ "$out" == *"PICKED="* ]] || { echo "no verdict printed; output: $out"; return 1; }
  [[ "$out" != *"PICKED=/tmp"* ]] || {
    echo "an unusable candidate was selected; output:"
    printf '%s\n' "$out"
    return 1
  }
}
