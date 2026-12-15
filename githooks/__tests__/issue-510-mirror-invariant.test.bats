#!/usr/bin/env bats
# @test REQ-510
# @intent 钉住 #509 引入的安全不变量：pre-commit 的早退判定必须基于
#         RAW_CHANGED_FILES（未过滤暂存清单），而镜像前缀 ^src/npm-package/
#         只允许有一处定义。若未来重构把早退改成使用过滤后的 CHANGED_FILES，
#         纯镜像提交将命中 "No files changed. Skipping gates." 直接 exit 0，
#         Gate 8（fail-closed 密钥扫描）被整体跳过——安全旁路静默回归。
# @covers AC-510-01 AC-510-02 AC-510-03 AC-510-04

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # #798: MIRROR_PATH_FILTER is still defined and consumed in Gate 0's body,
  # while the MIRROR_EXCLUDE consumer lives in Gate 6's. Both moved out of
  # pre-commit, so each assertion reads the entry that holds its subject.
  # #970 S2: the list CONSTRUCTION moved into lib/gate-context.sh while the early
  # exit that keys on it stayed in Gate 0. The block under test is therefore the
  # concatenation of two files, and each assertion reads whichever one holds its
  # subject instead of assuming a single host.
  GATE_CONTEXT_LIB="$REPO_ROOT/githooks/lib/gate-context.sh"
  PRE_COMMIT_COPY="$REPO_ROOT/githooks/gate-entries/gate-0-entry.sh"
  GATE_6_ENTRY="$REPO_ROOT/githooks/gate-entries/gate-6-entry.sh"
  # /tmp (POSIX-style): a Windows drive-letter mktemp path trips the sandboxed
  # rm shim in teardown (same workaround as gate-8.test.bats).
  export TMPDIR=/tmp
  FIXTURE_REPO="$(mktemp -d)"
  (
    cd "$FIXTURE_REPO" || exit 1
    git init -q
    git config user.email test@test.com
    git config user.name Test
    git config core.hooksPath .git/hooks
    echo seed > README.md
    git add README.md
    git commit --no-verify -q -m seed
    # The ONLY staged change is under the mirror prefix.
    mkdir -p src/npm-package/lib
    echo "export const mirror = 1;" > src/npm-package/lib/mirror.js
    git add src/npm-package/lib/mirror.js
  )
}

teardown() {
  # `|| true`: sandboxed environments shim rm into rejecting drive-letter
  # paths; a failed cleanup must not fail an otherwise-passing test.
  rm -rf "$FIXTURE_REPO" 2>/dev/null || true
}

# The real list-computation block, taken out of the live hook at run time.
# A restructure that moves or renames it makes the extraction empty, which
# fails here rather than quietly testing nothing.
#
# The range END must be the early-exit guard's own `fi`, not just any `fi`:
# `awk '/START/,/^fi$/'` stops at the FIRST `fi` in the file, and the
# DOCS_ONLY_COMMIT block (#REQ-F2) introduced one that comes earlier. The old
# form silently truncated the block before the early exit, so AC-510-02/03 were
# asserting against a fragment that could not contain what they test.
changed_lists_block() {
  # Construction: from the filter's definition through the docs-only verdict.
  awk '
    /^MIRROR_PATH_FILTER=/ { capturing = 1 }
    capturing && /^}$/ { exit }
    capturing { print }
  ' "$GATE_CONTEXT_LIB"
  # Early exit: it stayed in Gate 0 because it returns from the gate.
  awk '
    /if \[ -z "\$RAW_CHANGED_FILES" \]/ { capturing = 1 }
    capturing { print }
    capturing && /^fi$/ { exit }
  ' "$PRE_COMMIT_COPY"
}

#   $1 = optional sed transform to simulate a bad refactor
run_changed_lists() {
  (
    set -u
    cd "$FIXTURE_REPO" || exit 90
    # #825: the list block reads `${XP_STAGED_ACM:-<git diff>}`, and Gate 0
    # EXPORTS that variable for the commit being made. When this suite runs from
    # inside the hook (Gate 5 runs the full bats set), the child inherits the
    # OUTER commit's staged list, the `:-` default never fires, and the assertion
    # below reads the real commit instead of this fixture -- red on a machine that
    # installs its own hooks, green in CI and outside the hook.
    #
    # Clearing it makes the fixture evaluate the block in the state it claims to
    # test. The variable is scratch for one gate, not an input to the repository.
    unset XP_STAGED_ACM
    block=$(changed_lists_block)
    [ -n "$block" ] || { echo "EXTRACTION-EMPTY"; exit 91; }
    eval "$(printf '%s\n' "$block" | sed "$1")"
    echo "EARLY-EXIT-DID-NOT-FIRE raw=[$RAW_CHANGED_FILES] changed=[$CHANGED_FILES]"
  )
}

@test "AC-510-01: the mirror prefix is defined exactly once in pre-commit" {
  count=$(grep -c '^MIRROR_PATH_FILTER=' "$GATE_CONTEXT_LIB")
  [ "$count" -eq 1 ]
}

@test "AC-510-01: no consumer keeps its own inline mirror-prefix literal" {
  # The old duplicated definition sites: a grep -v with the literal regex.
  if grep -n "grep -v '\^src/npm-package/'" "$PRE_COMMIT_COPY"; then
    echo "inline mirror-prefix literal still present (must use \$MIRROR_PATH_FILTER)" >&2
    return 1
  fi
  # ...and both consumers must reference the hoisted variable.
  grep -q 'grep -v "$MIRROR_PATH_FILTER"' "$GATE_CONTEXT_LIB"
  grep -q 'MIRROR_EXCLUDE="$MIRROR_PATH_FILTER"' "$GATE_6_ENTRY"
}

@test "AC-510-02: mirror-only commit keeps RAW list non-empty (gates still run)" {
  run run_changed_lists ""
  [ "$status" -eq 0 ]
  [[ "$output" == *"EARLY-EXIT-DID-NOT-FIRE"* ]]
  [[ "$output" == *"raw=[src/npm-package/lib/mirror.js]"* ]]
  [[ "$output" == *"changed=[]"* ]]
}

@test "AC-510-03: the early exit keys on RAW, not the filtered list (mutation check)" {
  # Simulate exactly the regression #510 warns about: re-keying the early
  # exit on the filtered corpus. With a mirror-only index this MUST hit
  # "No files changed. Skipping gates." -- proving the fixture is genuinely
  # mirror-only and that our passing test above would flip red on the bug.
  #
  # The extraction stops at the first `fi`, so the early-exit guard is the only
  # one in the block. The substitution below targets the GUARD EXPRESSION, not a
  # whole line: the line was previously matched as
  #     s/if \[ -z "$RAW_CHANGED_FILES" \]/...
  # which broke as soon as anything else on that line changed.
  run run_changed_lists 's/\[ -z "\$RAW_CHANGED_FILES" \]/[ -z "$CHANGED_FILES" ]/'
  echo "$output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"No files changed. Skipping gates."* ]] || {
    echo "re-keying the early exit on CHANGED_FILES did NOT fire the skip."
    echo "Either the substitution missed (the guard was renamed/reshaped) or the"
    echo "fixture is not mirror-only. Either way this mutation check is vacuous."
    return 1
  }
  [[ "$output" != *"EARLY-EXIT-DID-NOT-FIRE"* ]]
}

@test "AC-510-03 anti-vacuity: the extraction is the real list block" {
  block=$(changed_lists_block)
  [ "$(printf '%s\n' "$block" | wc -l)" -ge 8 ]
  printf '%s\n' "$block" | grep -q '^MIRROR_PATH_FILTER='
  printf '%s\n' "$block" | grep -q '^RAW_CHANGED_FILES='
  printf '%s\n' "$block" | grep -q '^CHANGED_FILES='
  # #798: a gate body RETURNS its verdict and the driver maps a non-zero return
  # to the hook's exit status, so the early exit is `return 0` here. Accept
  # either keyword -- what this guard asserts is that the block still CONTAINS
  # the early exit, not which spelling it uses.
  printf '%s\n' "$block" | grep -qE '^[[:space:]]*(exit|return) 0'
}

@test "AC-510-04: gate-8 scans unconditionally -- no gate-8 copy reads the filtered list" {
  cd "$REPO_ROOT" || return 1
  for f in $(git ls-files 'gate-8*.sh' '*/gate-8*.sh'); do
    if grep -q 'CHANGED_FILES' "$f"; then
      echo "gate-8 copy references CHANGED_FILES (path-gated secret scan): $f" >&2
      return 1
    fi
  done
}

# ============================================================================
# #825 -- the fixture must not inherit the OUTER commit's state
# ============================================================================

@test "AC-825-01: a polluted XP_STAGED_ACM does not change what the fixture measures" {
  # Gate 0 exports XP_STAGED_ACM for the commit being made, and Gate 5 runs this
  # whole suite as a child of that commit. Without isolation the list block's
  # `${XP_STAGED_ACM:-...}` default never fires and the assertions read the REAL
  # staged list -- red on any machine that installs its own hooks, green in CI.
  #
  # Set the variable to a value the fixture can never produce. If the isolation
  # is removed, `raw=` below becomes that value and this case fails.
  XP_STAGED_ACM=$'githooks/pre-commit\nsrc/npm-package/gate-6-layers.sh' run run_changed_lists ""
  [ "$status" -eq 0 ]
  [[ "$output" == *"raw=[src/npm-package/lib/mirror.js]"* ]] || {
    echo "the fixture read the inherited staged list instead of its own index:"
    echo "$output"
    false
  }
  [[ "$output" != *"githooks/pre-commit"* ]] || {
    echo "the inherited value leaked into the fixture:"
    echo "$output"
    false
  }
}
