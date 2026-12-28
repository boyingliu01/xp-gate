#!/usr/bin/env bats
# @test REQ-1189 Rust has a Gate 6 architecture arm: run archunit-style
#       tests/architecture.rs (or architecture.yaml rust.checker), and fail
#       closed when cargo is absent after the project opted in.
# @intent Rust projects were reported as NOT CHECKED by Gate 6 because
#         gate-6-entry.sh had no rust arm. Extract the detection/verdict helper
#         and test its PASS/FAIL/SKIP answers with a stub cargo.

REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE6="$REPO/githooks/gate-entries/gate-6-entry.sh"

setup() {
  WORK="$(mktemp -d)"
}

teardown() {
  rm -rf "$WORK"
}

_run_rust_check() {
  run env XP_GATE_CARGO_BIN="${1:-}" bash -c '
    cd "$1" || exit 1
    source "$2" >/dev/null 2>&1
    _gate6_rust_arch_check
    printf "verdict=%s reason=%s\n" "$GATE6_RUST_VERDICT" "$GATE6_RUST_REASON"
  ' _ "$WORK" "$GATE6"
}

_write_cargo_stub() {
  cat > "$WORK/fake-cargo" <<'STUB'
#!/bin/sh
if [ -n "${CARGO_CWD_LOG:-}" ]; then pwd > "$CARGO_CWD_LOG"; fi
exit "${CARGO_EXIT:-0}"
STUB
  chmod +x "$WORK/fake-cargo"
}

@test "#1189: a Rust project without architecture config reports NOT CONFIGURED (SKIP)" {
  cd "$WORK" || return 1
  printf '[package]\nname = "demo"\nversion = "0.1.0"\n' > Cargo.toml
  _run_rust_check ""
  [ "$status" -eq 0 ]
  [[ "$output" == *"NOT CONFIGURED"* ]]
  [[ "$output" == *"verdict=SKIP reason=architecture_not_configured"* ]]
}

@test "#1189: tests/architecture.rs + passing cargo test -> PASS" {
  cd "$WORK" || return 1
  printf '[package]\nname = "demo"\nversion = "0.1.0"\n' > Cargo.toml
  mkdir -p tests
  printf '#[test]\nfn architecture() {}\n' > tests/architecture.rs
  _write_cargo_stub
  _run_rust_check "$WORK/fake-cargo"
  [ "$status" -eq 0 ]
  [[ "$output" == *"verdict=PASS reason="* ]]
  [[ "$output" == *"cargo test --test architecture"* ]]
}

@test "#1189: failing cargo test -> FAIL" {
  cd "$WORK" || return 1
  printf '[package]\nname = "demo"\nversion = "0.1.0"\n' > Cargo.toml
  mkdir -p tests
  printf '#[test]\nfn architecture() {}\n' > tests/architecture.rs
  _write_cargo_stub
  export CARGO_EXIT=1
  _run_rust_check "$WORK/fake-cargo"
  [ "$status" -eq 0 ]
  [[ "$output" == *"verdict=FAIL reason=architecture_tests_failed"* ]]
  [[ "$output" == *"BLOCKED - Rust architecture"* ]]
}

@test "#1189: cargo missing after opt-in is fail-closed (not SKIP)" {
  cd "$WORK" || return 1
  printf '[package]\nname = "demo"\nversion = "0.1.0"\n' > Cargo.toml
  mkdir -p tests
  printf '#[test]\nfn architecture() {}\n' > tests/architecture.rs
  _run_rust_check "/nonexistent/cargo"
  [ "$status" -eq 0 ]
  [[ "$output" == *"verdict=FAIL reason=rust_cargo_missing"* ]]
}

@test "#1189: nested crate (Tauri src-tauri) runs in that package directory" {
  cd "$WORK" || return 1
  mkdir -p src-tauri/tests
  printf '[package]\nname = "tauri-app"\nversion = "0.1.0"\n' > src-tauri/Cargo.toml
  printf '#[test]\nfn architecture() {}\n' > src-tauri/tests/architecture.rs
  _write_cargo_stub
  export CARGO_CWD_LOG="$WORK/cargo-cwd"
  _run_rust_check "$WORK/fake-cargo"
  [ "$status" -eq 0 ]
  [[ "$output" == *"verdict=PASS reason="* ]]
  [ "$(cat "$WORK/cargo-cwd")" = "$WORK/src-tauri" ]
}

@test "#1189: architecture.yaml rust.checker is scoped to rust and its exit status is the verdict" {
  cd "$WORK" || return 1
  printf '[package]\nname = "demo"\nversion = "0.1.0"\n' > Cargo.toml
  mkdir -p tools
  printf '#!/bin/sh\nexit 1\n' > tools/rust-arch.sh
  cat > architecture.yaml <<'YAML'
rust:
  checker: "tools/rust-arch.sh"
YAML
  _run_rust_check ""
  [ "$status" -eq 0 ]
  [[ "$output" == *"verdict=FAIL reason=architecture_tests_failed"* ]]
}

@test "#1189: gate-6-entry has a rust arm and its hook mirror is identical" {
  grep -q '^      "rust")$' "$GATE6"
  cmp -s "$GATE6" "$REPO/src/npm-package/hooks/gate-entries/gate-6-entry.sh"
}
