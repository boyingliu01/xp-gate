#!/usr/bin/env bats
# @test REQ-1092
# @intent G-COMPILER 的 TypeScript compiler_check_command 必须发现子目录 tsconfig.json
#         （monorepo 布局，如 ui/tsconfig.json，仓库根无 tsconfig），与 G-LINT 的
#         maxdepth 2 发现规则对齐，并在该目录执行 tsc，而不是恒 SKIP。
# @covers AC-1092-01, AC-1092-02, AC-1092-03

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO/githooks/adapters/typescript.sh"
}

# Put a fake tsc at <dir>/node_modules/.bin/tsc.
fake_tsc() {
  local dir="$1"
  mkdir -p "$dir/node_modules/.bin"
  printf '#!/bin/sh\nexit 0\n' > "$dir/node_modules/.bin/tsc"
  chmod +x "$dir/node_modules/.bin/tsc"
}

@test "AC-1092-01: subdir tsconfig.json is discovered (root has none)" {
  mkdir -p "$BATS_TEST_TMPDIR/ui"
  printf '{"compilerOptions":{}}\n' > "$BATS_TEST_TMPDIR/ui/tsconfig.json"
  fake_tsc "$BATS_TEST_TMPDIR/ui"
  run bash -c "cd '$BATS_TEST_TMPDIR' && source '$ADAPTER' && compiler_check_command"
  [ "$status" -eq 0 ]
  [[ "$output" == *"ui"* ]]
  [[ "$output" == *"--noEmit --skipLibCheck"* ]]
}

@test "AC-1092-02: root tsconfig.json still works (unchanged)" {
  printf '{"compilerOptions":{}}\n' > "$BATS_TEST_TMPDIR/tsconfig.json"
  fake_tsc "$BATS_TEST_TMPDIR"
  run bash -c "cd '$BATS_TEST_TMPDIR' && source '$ADAPTER' && compiler_check_command"
  [ "$status" -eq 0 ]
  [[ "$output" == *"--noEmit --skipLibCheck"* ]]
  [[ "$output" != *"cd "* ]]
}

@test "AC-1092-03: no tsconfig anywhere -> empty (SKIP, not invented command)" {
  run bash -c "cd '$BATS_TEST_TMPDIR' && source '$ADAPTER' && compiler_check_command"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "AC-1092-01: emitted subdir command actually executes (not just string match)" {
  mkdir -p "$BATS_TEST_TMPDIR/ui/node_modules/.bin"
  printf '{"compilerOptions":{}}\n' > "$BATS_TEST_TMPDIR/ui/tsconfig.json"
  # Fake tsc writes a marker file next to the tsconfig so we can prove it ran.
  cat > "$BATS_TEST_TMPDIR/ui/node_modules/.bin/tsc" <<'TSC'
#!/bin/sh
touch "$(dirname "$0")/../ran.flag"
exit 0
TSC
  chmod +x "$BATS_TEST_TMPDIR/ui/node_modules/.bin/tsc"
  local cmd
  cmd=$(cd "$BATS_TEST_TMPDIR" && source "$ADAPTER" && compiler_check_command)
  # Execute the emitted command from the repo root, exactly as G-COMPILER does.
  (cd "$BATS_TEST_TMPDIR" && eval "$cmd")
  [ -f "$BATS_TEST_TMPDIR/ui/node_modules/ran.flag" ]
}

@test "AC-1092-01: path with spaces executes correctly" {
  mkdir -p "$BATS_TEST_TMPDIR/my ui/node_modules/.bin"
  printf '{"compilerOptions":{}}\n' > "$BATS_TEST_TMPDIR/my ui/tsconfig.json"
  cat > "$BATS_TEST_TMPDIR/my ui/node_modules/.bin/tsc" <<'TSC'
#!/bin/sh
touch "$(dirname "$0")/../ran.flag"
exit 0
TSC
  chmod +x "$BATS_TEST_TMPDIR/my ui/node_modules/.bin/tsc"
  local cmd
  cmd=$(cd "$BATS_TEST_TMPDIR" && source "$ADAPTER" && compiler_check_command)
  (cd "$BATS_TEST_TMPDIR" && eval "$cmd")
  [ -f "$BATS_TEST_TMPDIR/my ui/node_modules/ran.flag" ]
}

@test "AC-1092-01: shell-special chars in path stay literal (no expansion)" {
  local special="$BATS_TEST_TMPDIR/weird'\$dir"
  mkdir -p "$special/node_modules/.bin"
  printf '{"compilerOptions":{}}\n' > "$special/tsconfig.json"
  cat > "$special/node_modules/.bin/tsc" <<'TSC'
#!/bin/sh
touch "$(dirname "$0")/../ran.flag"
exit 0
TSC
  chmod +x "$special/node_modules/.bin/tsc"
  local cmd
  cmd=$(cd "$BATS_TEST_TMPDIR" && source "$ADAPTER" && compiler_check_command)
  (cd "$BATS_TEST_TMPDIR" && eval "$cmd")
  [ -f "$special/node_modules/ran.flag" ]
}
