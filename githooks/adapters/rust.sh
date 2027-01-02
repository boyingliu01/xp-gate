#!/usr/bin/env bash

# Rust adapter for quality gates (#829)
# Tools: cargo clippy, cargo fmt, cargo test, cargo llvm-cov
#
# WHY THIS FILE EXISTS
#   Before it, a Cargo.toml + src/*.rs repository was classified as "no language",
#   so Gates 1/3/5/9/10 all skipped and the report still said PASS -- the defect
#   family #717/#763/#788 name: "not checked" wearing the badge of "checked and
#   clean". The extension was known only to docs-only.sh, which decided a file
#   was NOT documentation; nothing consumed that knowledge.
#
# RESOLUTION ORDER (#829)
#   XP_GATE_CARGO_BIN -> PATH -> ~/.cargo/bin/cargo
#   The last step matters because rustup appends ~/.cargo/bin to the LOGIN
#   shell's PATH; the hook runs in a non-login shell, which never reads it, so a
#   correctly installed toolchain looked absent. lib/toolchain-path.sh now
#   bootstraps that directory; this adapter keeps its own fallback so it stays
#   usable when sourced on its own.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# #597: the library can be beside the adapters or one level up, depending on how
# the package was installed:
#   global install   ~/.config/xp-gate/adapters/adapter-common.sh   (inside)
#   npm package      src/npm-package/adapters/../adapter-common.sh  (above)
for _ac_candidate in \
  "$SCRIPT_DIR/adapter-common.sh" \
  "$SCRIPT_DIR/../adapter-common.sh"; do
  if [ -f "$_ac_candidate" ]; then
    # shellcheck source=/dev/null
    source "$_ac_candidate"
    break
  fi
done
unset _ac_candidate

# The cargo binary, resolved in the documented order.
#
# Prints the command to use, or nothing when cargo cannot be found at all. An
# override that does not exist is NOT silently replaced by a PATH lookup: an
# explicit pin that resolves to something else would measure a different toolchain
# than the one asked for.
rust_cargo_bin() {
  if [ -n "${XP_GATE_CARGO_BIN:-}" ]; then
    [ -n "${XP_GATE_CARGO_BIN}" ] && printf '%s' "$XP_GATE_CARGO_BIN"
    return 0
  fi
  if command -v cargo >/dev/null 2>&1; then
    printf '%s' "cargo"
    return 0
  fi
  local candidate
  for candidate in "${HOME:-/nonexistent}/.cargo/bin/cargo" "${HOME:-/nonexistent}/.cargo/bin/cargo.exe"; do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 0
}

# Are we in a Rust workspace? A Cargo.toml is the marker, matching how the other
# adapters key on their ecosystem's manifest rather than on file extensions.
rust_is_project() {
  [ -f "Cargo.toml" ]
}

# cargo must exist before anything else can be measured.
#
# Returns 2 -- BLOCK, not "no tests" -- when it is absent (#829 acceptance 2). A
# missing toolchain is a reason the gate could not evaluate, and this repository's
# rule for a language tool is BLOCK rather than a quiet pass; only secret
# scanning has a stronger rule than this.
_rust_require_cargo() {
  local cargo_bin
  cargo_bin="$(rust_cargo_bin)"
  # An override that names a path that does not exist is NOT a usable cargo. The
  # first version only tested for an empty string, so a pinned-but-missing binary
  # sailed through this check and failed later at a different message -- measured
  # while writing AC-829-04, where that made the test pass for the wrong reason.
  if [ -z "$cargo_bin" ] || { [ "$cargo_bin" != "cargo" ] && [ ! -x "$cargo_bin" ]; }; then
    echo "❌ cargo not found (looked at XP_GATE_CARGO_BIN, PATH and ~/.cargo/bin)"
    echo "   Install the Rust toolchain (https://rustup.rs) so this gate can judge."
    # A refusal must name itself (#774 contract, asserted by
    # adapter-reason-contract.test.bats). Without this line the gate BLOCKs and the
    # journal records an empty reason, which is indistinguishable from a crash.
    echo "XP_G1_REASON: rust_cargo_missing"
    return 2
  fi
  RUST_CARGO="$cargo_bin"
  return 0
}

run_static_analysis() {
  rust_is_project || return 0
  _rust_require_cargo || return $?

  echo "Running Rust static analysis (cargo clippy)..."
  # Two channels, deliberately:
  #
  #  1. Exit status with `-D warnings`. Only the lints compiled by rustc are
  #     promoted by this flag.
  #  2. `^warning: ` in the output. cargo's MANIFEST lints (unused_dependencies,
  #     unexpected_cfgs declared in [lints]) are emitted during resolution and are
  #     NOT rustc lints, so `-D warnings` never reaches them. Without this second
  #     channel they are printed and the gate reports clean -- the same "printed a
  #     finding, scored it a pass" shape this repository keeps closing.
  local output rc
  output=$("$RUST_CARGO" clippy --workspace --all-targets -- -D warnings 2>&1)
  rc=$?
  printf '%s\n' "$output"
  if [ $rc -ne 0 ]; then
    return 1
  fi
  if printf '%s\n' "$output" | grep -qE '^warning: '; then
    echo "❌ clippy reported warnings that -D warnings does not promote (cargo manifest lints)."
    return 1
  fi
  return 0
}

run_lint() {
  rust_is_project || return 0
  _rust_require_cargo || return $?

  echo "Running Rust formatting check (cargo fmt --check)..."
  "$RUST_CARGO" fmt --all -- --check
  return $?
}

run_tests() {
  rust_is_project || return 0
  _rust_require_cargo || return $?

  echo "Running Rust tests (cargo test)..."
  "$RUST_CARGO" test --workspace
  return $?
}

# `cargo llvm-cov` runs the test suite itself, so a separate run_tests() pass adds
# no verdict -- only time. Same declaration the Go adapter makes (#798 / #794).
coverage_runs_tests() { return 0; }

run_coverage() {
  rust_is_project || return 0
  _rust_require_cargo || return $?

  # cargo-llvm-cov is a separate install. Missing is BLOCK (2), never "no tests":
  # the coverage question was not answered, and answering it with a pass is the
  # defect class this adapter was built to remove.
  if ! "$RUST_CARGO" llvm-cov --version >/dev/null 2>&1; then
    echo "❌ cargo-llvm-cov not installed (cargo install cargo-llvm-cov)"
    echo "XP_G1_REASON: rust_llvm_cov_missing"
    return 2
  fi

  echo "Running Rust coverage (cargo llvm-cov)..."
  mkdir -p coverage
  rm -f coverage/lcov.info
  # lcov is the format G-TEST/G-COVERAGE already parses for every other language, so Rust
  # reuses that path instead of introducing a second coverage reader.
  #
  # THE ARTIFACT IS THE VERDICT, not the exit status. A cargo that returns 0 and
  # writes no lcov (a wrapper script, a workspace with no tests to instrument, a
  # pinned binary that is not really cargo-llvm-cov) must not be scored as
  # "coverage measured". Removing the stale file first means a missing report
  # cannot be mistaken for the previous run's.
  "$RUST_CARGO" llvm-cov --workspace --lcov --output-path coverage/lcov.info
  local rc=$?
  if [ $rc -ne 0 ]; then
    return $rc
  fi
  if [ ! -s coverage/lcov.info ]; then
    echo "❌ cargo llvm-cov exited 0 but wrote no coverage/lcov.info — coverage was NOT measured"
    echo "XP_G1_REASON: rust_coverage_artifact_missing"
    return 2
  fi
  return 0
}

# G-COMPILER capability: `cargo check` is the compiler verdict -- it type-checks the
# workspace without producing a binary. Declared as a command so the gate runs the
# tool's own check rather than re-deriving what "compiled" means.
compiler_check_command() {
  rust_is_project || return 0
  local cargo_bin
  cargo_bin="$(rust_cargo_bin)"
  [ -n "$cargo_bin" ] || return 0
  printf '%s check --workspace --all-targets' "$cargo_bin"
}
