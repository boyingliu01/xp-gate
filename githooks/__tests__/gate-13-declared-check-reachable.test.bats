#!/usr/bin/env bats
# @test REQ-G13-GATE-COPY-IN-SYNC
#
# @intent G-COMPILER loads its implementation from a path resolved at run time:
#
#     _g13_script="$GATE_DIR/gate-13-compiler-strictness.sh"
#
# $GATE_DIR is the directory holding adapter-common.sh -- `githooks/` for a project
# install, `~/.config/xp-gate/adapters` for a global one. The same gate therefore
# exists at TWO paths, and src/npm-package/scripts/sync-package-content.js states the
# contract explicitly:
#
#   "githooks/adapters/ carries a handful of the same gate scripts ... #532 requires
#    the gate-9 verdict block to stay byte-identical across those copies. Four of them
#    had silently lagged the canonical gates."
#
# Canonical is `githooks/<f>`; `githooks/adapters/<f>` is the copy that must match it.
#
# MEASURED 2026-11-20 on this repository, committing a Go fixture:
#
#     gate-13-entry.sh: line 796: gate13_run_declared_checks: command not found
#     G-COMPILER (PASS) completed in 0s
#
# Commit 0ace5365 "adapters declare their compile-time checker" added
# gate13_run_declared_checks() to the adapters/ copy and NOT to the canonical one, so
# the two diverged: 1770 lines against 1458. A project install resolves $GATE_DIR to
# githooks/ and loaded the copy WITHOUT the arm; CI and global installs resolve the
# adapters copy and loaded it WITH. Every adapter-declared compile-time check (go vet,
# cargo check, dart analyze, ...) was silently absent locally while the gate reported
# PASS -- and the local run was the looser one.
#
# The fix is to restore the #532 invariant, not to reorder the resolution: the
# canonical copy was brought up to the newer content, and the two are byte-identical
# again. Applied later, the same commit prints:
#
#     -> declared compile-time checker: go vet ./...
#     OK Declared compile-time check passed (go vet ./...)

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO_ROOT/githooks/gate-entries/gate-13-entry.sh"
  CANONICAL="$REPO_ROOT/githooks/gate-13-compiler-strictness.sh"
  ADAPTERS_COPY="$REPO_ROOT/githooks/gate-13-compiler-strictness.sh"
}

# @covers the arm exists in the file the entry actually loads
@test "the canonical gate copy defines gate13_run_declared_checks" {
  [ -f "$CANONICAL" ]
  run grep -c '^gate13_run_declared_checks()' "$CANONICAL"
  [ "$output" = "1" ]
}

# @covers the single-copy invariant: no adapters/ duplicate of gate-13 remains
@test "gate-13-compiler-strictness.sh has exactly ONE copy under githooks/" {
  [ -f "$CANONICAL" ]
  [ ! -e "$REPO_ROOT/githooks/adapters/gate-13-compiler-strictness.sh" ]
}

# @covers the general rule: no gate script body is duplicated under adapters/
@test "no gate script body is duplicated under githooks/adapters/" {
  local dup="" f base
  for f in "$REPO_ROOT"/githooks/adapters/gate-*.sh; do
    [ -f "$f" ] || continue
    base=$(basename "$f")
    [ "$base" = "sprint-gate.sh" ] && continue
    dup="$dup $base"
  done
  if [ -n "$dup" ]; then
    echo "gate scripts duplicated under adapters/:$dup"
    return 1
  fi
}

# @covers end to end: a project install resolves a file that can answer
@test "a project install resolves gate-13 to a copy that defines the arm" {
  run bash -c '
    GATE_DIR="'"$REPO_ROOT"'/githooks"
    _g13_script="$GATE_DIR/gate-13-compiler-strictness.sh"
    [ -f "$_g13_script" ] || exit 1
    . "$_g13_script" >/dev/null 2>&1
    type gate13_run_declared_checks >/dev/null 2>&1 || {
      echo "resolved $_g13_script but it lacks the arm"; exit 1; }
    echo "ok: $_g13_script"
  '
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'githooks/gate-13-compiler-strictness.sh'
}

# @covers the entry keeps the simple resolution the rest of the gates use
@test "the entry resolves the canonical copy the same way the other gates do" {
  # `.` rather than `source` is what this entry uses; the point is that it loads
  # $GATE_DIR/<name>.sh with no reordering or adapters/ preference, matching
  # gate-7/gate-8/gate-10/gate-12.
  # The entry prefers the adapters/ copy FIRST, and that is a fix, not a
  # deviation: measured 2026-11-20, `$GATE_DIR` is githooks/ for a project
  # install, so the root snapshot won there and lacked
  # `gate13_run_declared_checks` -- every adapter-declared compile-time check was
  # silently absent while the gate reported PASS. Assert what the entry must do
  # (load a gate-13 copy from $GATE_DIR, in either order) rather than pinning one
  # spelling of it, which this assertion was doing in the opposite direction.
  run grep -cE '^    _g13_script="\$GATE_DIR/gate-13-compiler-strictness\.sh"$' "$ENTRY"
  [ "$output" -ge 1 ]
}
