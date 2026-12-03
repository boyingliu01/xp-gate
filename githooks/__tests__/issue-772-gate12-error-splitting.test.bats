#!/usr/bin/env bats

# @test REQ-F3-004
# @intent A YAML/JSON syntax error must be reported as ONE entry. The gate
#         accumulated errors into a space-separated string and then re-split it
#         with an unquoted `for f in ...`, so a parser message containing spaces
#         became a run of fake "filenames" -- one real problem printed as many
#         (measured in #772).
# @covers AC-772-01
# @covers AC-772-02
#
# Why this matters beyond cosmetics: the line under "YAML/JSON syntax errors:" is
# read as a list of files to go fix. Splitting one message into `mapping`,
# `values`, `are`, `not`, `allowed`, `here` sends the reader looking for files
# that do not exist, while the one file that IS broken is buried at the start.

SOURCE_GITHOOKS="${XP_GATE_GITHOOKS:-$(cd "$BATS_TEST_DIRNAME/.." && pwd)}"

setup() {
  export TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR"
  git init -q -b test-branch
  git config user.email "test@test.com"
  git config user.name "Test"
  mkdir -p "$TEST_DIR/empty-hooks"
  git config core.hooksPath "$TEST_DIR/empty-hooks"

  # The YAML branch only runs when an interpreter exists, and the gate accepts
  # either name. Meet the gate where it looks: if `python` exists but `python3`
  # does not (the CI image ships only `python`), put `python3` on PATH like any
  # user would. On Windows `python3` is the Store alias stub instead -- it exits
  # 0 having done nothing, so `python3 -c "import yaml"` looks healthy while
  # nothing is validated (the #793 family); there `python3` is replaced by the
  # real interpreter.
  local have_cmd
  have_cmd="$(command -v python3 2>/dev/null || true)"
  if [ -n "$have_cmd" ] && ! "$have_cmd" -c "import yaml" >/dev/null 2>&1; then
    have_cmd=""
  fi
  if [ -z "$have_cmd" ]; then
    local real_python
    real_python="$(command -v python 2>/dev/null || true)"
    if [ -n "$real_python" ]; then
      mkdir -p "$TEST_DIR/bin"
      ln -sf "$real_python" "$TEST_DIR/bin/python3"
      PATH="$TEST_DIR/bin:$PATH"
      export PATH
    fi
  fi
  command -v python3 >/dev/null 2>&1 ||
    skip "no python3 with PyYAML: gate-12 skips the YAML branch, so this contract cannot be exercised"
  python3 -c "import yaml" >/dev/null 2>&1 ||
    skip "python3 lacks PyYAML: gate-12 skips the YAML branch, so this contract cannot be exercised"

  echo "init" > README.md
  git add README.md
  git commit -q -m "init"  # core.hooksPath pinned to an empty dir in setup
}

teardown() {
  cd /
  rm -rf "$TEST_DIR"
}

# ── AC-772-01: a multi-word parser message stays one entry ───────────

@test "AC-772-01: a YAML error containing spaces is reported as a single entry" {
  # An unterminated flow sequence: PyYAML's first message line is
  # "while parsing a flow sequence" -- four words, so the old unquoted re-split
  # produced four fake filenames instead of one file entry.
  printf 'a: 1\nb: [1, 2\nc: 3\n' > broken.yaml
  git add broken.yaml

  run bash "$SOURCE_GITHOOKS/gate-12-file-hygiene.sh"
  # The gate is warning-only for this check, so the exit status is not the signal.
  # The signal is how many bullet lines the error section printed.
  local bullet_count
  bullet_count="$(printf '%s\n' "$output" | grep -c '^        - ' || true)"
  [ "$bullet_count" -eq 1 ]
  printf '%s\n' "$output" | grep -q 'broken.yaml'
}

# ── AC-772-02: anti-vacuity — two broken files still give two entries ─

# Without this, a "fix" that printed nothing (or always exactly one line) would
# satisfy AC-772-01. Two files with distinct names must produce two entries.
@test "AC-772-02: two broken files produce two separate entries" {
  printf 'a: 1\nb: [1, 2\nc: 3\n' > broken-one.yaml
  printf '":\n' > broken-two.json
  git add broken-one.yaml broken-two.json

  run bash "$SOURCE_GITHOOKS/gate-12-file-hygiene.sh"
  local bullet_count
  bullet_count="$(printf '%s\n' "$output" | grep -c '^        - ' || true)"
  [ "$bullet_count" -eq 2 ]
  printf '%s\n' "$output" | grep -q 'broken-one.yaml'
  printf '%s\n' "$output" | grep -q 'broken-two.json'
}
