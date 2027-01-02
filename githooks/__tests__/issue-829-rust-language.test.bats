#!/usr/bin/env bats
#
# @test REQ-829 Rust is a first-class language, not an extension someone half-wired
# @intent #829: a Cargo.toml + src/*.rs project was classified as "no language", so
#         Gates 1/3/5/9/10 all skipped and the report still said PASS. Same defect
#         family as #717/#763/#788: "not checked" wearing the badge of "checked and
#         clean". The extension was known to docs-only.sh and to nothing else.
#
#         These cases pin the WIRING, one acceptance criterion each, because every
#         one of them was independently missing and any one alone leaves the
#         project green-but-unchecked:
#
#           - detection: a Cargo project must report Rust
#           - G-TEST/G-COVERAGE:    a .rs change must count as CODE, or the test stage exits
#                        early with "no code files changed"
#           - G-CCN:    .rs must be in the CCN population or complexity is never
#                        graded
#           - adapter:   missing cargo is BLOCK (2), never "no tests"
#
#         None of these needs a Rust toolchain: they assert the classification and
#         the verdict protocol, which is where the defects were.
#
# @covers AC-829-01 a Cargo.toml project is detected as Rust
# @covers AC-829-02 G-TEST/G-COVERAGE's CODE_EXTENSIONS includes rs
# @covers AC-829-03 the CCN and principles populations include rs
# @covers AC-829-04 the adapter declares a fail-closed verdict when cargo is absent
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  TMP="$(mktemp -d)"
}

teardown() {
  [ -n "$TMP" ] && rm -rf "$TMP"
}

@test "AC-829-01: a Cargo.toml project is detected as Rust" {
  mkdir -p "$TMP/src"
  printf '[package]\nname = "probe"\nversion = "0.1.0"\n' > "$TMP/Cargo.toml"
  printf 'fn main() {}\n' > "$TMP/src/main.rs"

  run node -e "
    const { detectProjectLanguages } = require('$REPO/src/npm-package/lib/language-tools.js');
    process.stdout.write(JSON.stringify(detectProjectLanguages('$TMP').detected));
  "
  [ "$status" -eq 0 ] || { echo "detection threw:"; printf '%s\n' "$output"; false; }
  case "$output" in
    *'"rust"'*) : ;;
    *) echo "a Cargo project was not detected as Rust (got: $output)"; false ;;
  esac
}

@test "AC-829-02: G-TEST/G-COVERAGE counts a .rs file as CODE" {
  # The literal lives in the gate entry. Reading it from the file rather than
  # restating it here means this case fails when the gate changes, not when this
  # copy drifts.
  local pat
  pat="$(grep -oE 'CODE_EXTENSIONS="[^"]*"' "$REPO/githooks/gate-entries/gate-5-entry.sh" | head -1)"
  [ -n "$pat" ] || { echo "CODE_EXTENSIONS not found in gate-5-entry.sh"; false; }
  case "$pat" in
    *'rs'*) : ;;
    *) echo "rs is missing from G-TEST/G-COVERAGE's CODE_EXTENSIONS: $pat"; false ;;
  esac
  # And it must actually match a path, not merely appear in the string.
  echo "$pat" | sed 's/^CODE_EXTENSIONS="//; s/"$//' > "$TMP/pat"
  printf 'src/lib.rs\n' | grep -E -f "$TMP/pat" >/dev/null || {
    echo "the CODE_EXTENSIONS regex does not match src/lib.rs"; false
  }
}

@test "AC-829-03: the CCN and principles populations include rs" {
  # A language missing from the CCN set is invisible to G-CCN's ratchet, and one
  # missing from the principles set is invisible to G-PRINCIPLES -- silently, because
  # both gates report "no matching files changed" rather than an error.
  local set
  for set in XP_GATE_CCN_EXTS XP_GATE_PRINCIPLES_EXTS; do
    run bash -c ". '$REPO/githooks/lib/file-classifier.sh'; printf '%s' \"\$$set\""
    [ "$status" -eq 0 ] || { echo "could not read $set"; false; }
    case "$output" in
      *'rs'*) : ;;
      *) echo "$set does not include rs: $output"; false ;;
    esac
  done
}

@test "AC-829-04: coverage that produced no artifact is BLOCK, not PASS" {
  # Acceptance 2 of #829: a missing toolchain must not be scored as "there was
  # nothing to test". Exit 2 is the fail-closed verdict in this project's adapter
  # protocol; 0 would mean PASS and 1 would mean "found problems".
  local adapter="$REPO/githooks/adapters/rust.sh"
  [ -f "$adapter" ] || { echo "githooks/adapters/rust.sh is missing"; false; }

  mkdir -p "$TMP/proj/src"
  printf '[package]\nname = "p"\nversion = "0.1.0"\n' > "$TMP/proj/Cargo.toml"
  cd "$TMP/proj" || { echo "cannot enter fixture"; false; }

  # Isolation matters here and the first version of this case did not have it:
  # the machine running the suite HAS cargo, so an override pointing at nothing
  # fell through to the real toolchain, the adapter took the "llvm-cov missing"
  # arm, and the case passed for the wrong reason -- it was not exercising the
  # arm it claimed to. HOME is redirected as well, because the adapter's last
  # fallback is ~/.cargo/bin/cargo, which exists on a Rust machine.
  # The override names an EXECUTABLE that answers `--version` and then writes no
  # lcov. Two things have to be true for this case to prove anything, and the
  # first two attempts at it proved neither:
  #
  #   * a merely ABSENT cargo makes even the naive check block, so the case
  #     passed without exercising the arm;
  #   * a NON-EXECUTABLE file is rejected before the arm is reached.
  #
  # A stub that succeeds without producing the artifact is the shape that
  # actually failed open: exit 0 was taken as "coverage measured" and G-TEST/G-COVERAGE then
  # read an empty report.
  printf '#!/bin/sh\nexit 0\n' > "$TMP/fake-cargo"
  chmod +x "$TMP/fake-cargo"
  run bash -c "HOME='$TMP/nohome' XP_GATE_CARGO_BIN='$TMP/fake-cargo' PATH=/usr/bin:/bin bash -c '
    . \"$adapter\"
    cd \"$TMP/proj\"
    run_coverage
    exit \$?
  '"
  # The override is honoured as given (an explicit pin is not replaced by a PATH
  # lookup), so this exercises the "tool absent" arm.
  [ "$status" -eq 2 ] || {
    echo "run_coverage returned $status, expected 2 (BLOCK: tool missing):"
    printf '%s\n' "$output"
    false
  }
}
