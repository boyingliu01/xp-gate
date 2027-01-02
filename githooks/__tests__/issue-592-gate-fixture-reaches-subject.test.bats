#!/usr/bin/env bats
# @test REQ-592
# @intent `gate9-architecture.bats` reported 18 failures in CI and was almost
#         entirely red locally too. None of it was about G-BUILD — the fixture could
#         not reach the code under test. Four independent stale assumptions, each
#         enough on its own to make every assertion vacuous:
#
#         1. `export PATH="$TEST_DIR/bin:/usr/bin:/bin"` REPLACED PATH with a fixed
#            three-entry list. Neither tool the hook needs lives there:
#              Linux CI runner     -> node is /usr/local/bin
#              Windows Git Bash    -> git is "/c/Program Files/Git/..."
#            so setup() died at `git init --quiet` with status 127:
#                line 29: git: command not found
#
#         2. `pre-commit` sources ten helpers from `lib/`; the fixture copied
#            `now-ms.sh` only, so the hook stopped with
#                FATAL: cannot load .../lib/audit-sanitize.sh (missing)
#            before any gate printed anything.
#
#         3. `git init` leaves the repo on master/main, which G-VERSION treats as
#            PROTECTED:
#                ERROR: Committing to a protected branch without VERSION/CHANGELOG update.
#            and exits before G-LINT.
#
#         4. The Go case built its fixture with `touch domain/entity.go` — an empty
#            file, which golangci-lint rejects with "expected 'package', found 'EOF'",
#            so G-LINT BLOCKed before G-BUILD.
#
#         A fixture whose setup fails guards nothing, while still appearing in the
#         suite as a "test". Measured: measured 2/20 -> 20/20 after these fixes.
#
#         Pin: a gate fixture must not pin PATH to a fixed list, must copy the whole
#         lib/ directory, and must commit from a non-protected branch.
# @covers AC-592-01, AC-592-02, AC-592-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  F="$REPO_ROOT/githooks/__tests__/gate9-architecture.bats"
  PRE_COMMIT="$REPO_ROOT/githooks/pre-commit"
  # #798: the protected-branch declaration lives in G-VERSION's body.
  GATE_0="$REPO_ROOT/githooks/gate-entries/gate-0-entry.sh"
}

@test "AC-592-01: the fixture prepends to PATH instead of replacing it" {
  [ -f "$F" ] || {
    echo "$F is gone -- this test's subject no longer exists"
    return 1
  }
  # Comments stripped: the file documents the old fixed list in prose.
  run bash -c "sed 's/#.*//' '$F' | grep -nE 'export PATH=\"[^\"\\$]*/usr/bin'"
  [ "$status" -ne 0 ] || {
    echo "the fixture replaces PATH with a fixed /usr/bin list:"
    echo "$output"
    echo "git and node do not live there on CI (node: /usr/local/bin) or on"
    echo "Windows Git Bash (git: /c/Program Files/Git/...), so setup() dies at git init."
    return 1
  }
  bash -c "sed 's/#.*//' '$F' | grep -qE 'export PATH=\"[^\"]*\\\$PATH\"'" || {
    echo "the fixture does not prepend a stub dir to \$PATH"
    return 1
  }
}

@test "AC-592-02: the fixture installs the whole hook set, lib/ included" {
  # The hook's dependency set grows. Listing files by name is what let this
  # fixture drift nine helpers behind.
  #
  # #798: the fixture no longer hand-copies lib/. It delegates to
  # helpers/install-hook-set.bash, which installs the COMPLETE set (pre-commit,
  # gate-driver.sh, gate-registry.sh, gate-entries/, adapter-common.sh,
  # hook-module-resolution.sh, lib/) from one list. That is strictly what this
  # AC asks for -- a hand-listed subset can still go stale, whereas one shared
  # list cannot drift from the installation it describes. Accept either form:
  # the explicit `cp -R .../lib/` this AC was written against, or the helper
  # that now supersedes it.
  recovers_lib() {
    bash -c "sed 's/#.*//' '$F' | grep -qE 'cp -R? .*/lib/\\.?'" && return 0
    bash -c "sed 's/#.*//' '$F' | grep -q 'install-hook-set.bash'" && return 0
    return 1
  }
  recovers_lib || {
    echo "the fixture neither copies githooks/lib as a directory nor installs"
    echo "the shared hook set; pre-commit sources ten helpers from it."
    return 1
  }
  # Anti-vacuity for the check above: the helper really does install lib/, so a
  # fixture delegating to it is not passing this AC by naming a script that does
  # not carry the directory.
  if bash -c "sed 's/#.*//' '$F' | grep -q 'install-hook-set.bash'"; then
    grep -qE 'lib' "$REPO_ROOT/githooks/__tests__/helpers/install-hook-set.bash" || {
      echo "install-hook-set.bash no longer installs lib/; re-read this test"
      return 1
    }
  fi
  # And the hook really does pull from lib/.
  grep -qE 'source .*lib/' "$PRE_COMMIT" || grep -qE 'lib/[a-z-]+\.sh' "$PRE_COMMIT" || {
    echo "pre-commit no longer sources anything from lib/; re-read this test"
    return 1
  }
}

@test "AC-592-03: the fixture commits from a non-protected branch" {
  bash -c "sed 's/#.*//' '$F' | grep -qE 'git (checkout|switch)[^|]*-[bBcC] '" || {
    echo "the fixture does not create/switch to a feature branch."
    echo "git init leaves it on master/main, which G-VERSION treats as protected and"
    echo "exits on: 'ERROR: Committing to a protected branch without VERSION/CHANGELOG update.'"
    return 1
  }
  # And that premise is real: the hook must still be protecting those branches.
  grep -q 'PROTECTED_BRANCHES=' "$GATE_0" || {
    echo "pre-commit no longer declares PROTECTED_BRANCHES; re-read this test"
    return 1
  }
}
