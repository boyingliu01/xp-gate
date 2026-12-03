#!/usr/bin/env bats
#
# @test REQ-838 a YAML check that could not run must not report the file as valid
# @intent Gate 12 validates staged YAML by piping each blob into `python3 -c
#         "import yaml; ..."`. Three separate things then go wrong together:
#
#           1. the interpreter is probed with `command -v python3`, which answers
#              "is there A python3" and not "is there a python3 that can import
#              yaml". A Store-stub interpreter, or one without PyYAML, passes the
#              probe and fails the import.
#           2. when the import fails, the program exits non-zero with NO output.
#              The error branch is `[ rc -ne 0 ] && [ -n "$YAML_ERROR" ]`, so an
#              empty message is read as "no error".
#           3. the counter was incremented BEFORE the validation ran, so the
#              summary line reports every file as checked.
#
#         The three compose into: a repository with broken YAML gets
#
#             ✅ YAML/JSON syntax OK (1 file(s) checked)
#             ✅ PASSED - No file hygiene issues detected.
#
#         Measured 2026-11-29 with a `python3` that exits 1 and prints nothing,
#         over a genuinely malformed YAML file. "Not checked" wore the badge of
#         "checked and clean", which is the failure this gate exists to prevent.
#
# @covers AC-838-01 a validator that cannot run is not a pass
# @covers AC-838-02 the summary does not claim to have checked what it did not
# @covers AC-838-03 anti-vacuity: a working validator still passes clean YAML
# @covers AC-838-04 anti-vacuity: a working validator still blocks broken YAML
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE="$REPO/githooks/gate-12-file-hygiene.sh"
  WORK="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q
  git config user.email t@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
  STUBDIR="$BATS_TEST_TMPDIR/stub"
  mkdir -p "$STUBDIR"
}

teardown() {
  cd / || return 0
  rm -rf "$WORK" "$STUBDIR"
}

# A python3 that stands in for "an interpreter that cannot import yaml": exits
# non-zero and prints nothing, which is what a Store stub / missing-PyYAML
# interpreter does from this program's point of view.
# BOTH interpreters are stubbed. Stubbing only python3 is not enough: the probe
# falls through to `python`, and on this machine that is a real interpreter with
# PyYAML -- so the gate would correctly validate and the test would pass for a
# reason unrelated to the defect. Measured: the first draft of this fixture did
# exactly that.
install_broken_python() {
  local py
  for py in python3 python; do
    cat > "$STUBDIR/$py" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
    chmod +x "$STUBDIR/$py"
  done
}

# Run the gate against the staged change with a given PATH prefix.
run_gate() {
  run env PATH="$1:$PATH" bash "$GATE"
}

@test "AC-838-01: a validator that cannot run does not pass" {
  printf 'a: [1, 2\nb: {x: 1}\n' > broken.yaml
  git add broken.yaml
  install_broken_python

  run_gate "$STUBDIR"

  case "$output" in
    *"PASSED - No file hygiene issues"*|*"PASSED - File Hygiene"*)
      echo "a YAML validator that exited 1 without a message was read as success,"
      echo "so a syntactically broken YAML file passed the gate:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-838-02: the summary does not count files it could not validate" {
  printf 'a: [1, 2\nb: {x: 1}\n' > broken.yaml
  git add broken.yaml
  install_broken_python

  run_gate "$STUBDIR"

  case "$output" in
    *"YAML/JSON syntax OK (1 file"*)
      echo "the gate reported the file as syntax-checked although the checker"
      echo "could not run at all:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-838-05: a validator that SUCCEEDS is not failed for writing to stderr" {
  # Delphi round-1 (feasibility seat): the exit-0 branch treated any captured
  # output as a failure, so a validator emitting a deprecation warning on stderr
  # over VALID yaml was counted as "NOT CHECKED". Measured: "yaml validator
  # reported: DeprecationWarning: ..." plus a misleading "Install PyYAML".
  #
  # The exit status is the verdict. stderr on a successful run is noise, and
  # conflating noise with failure makes the check cry wolf on a healthy machine --
  # which teaches people to ignore it, the same cost as reporting a pass over a
  # real defect.
  cat > "$STUBDIR/python3" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "-c" ]; then echo "DeprecationWarning: x" >&2; exit 0; fi
exec /usr/bin/python3 "$@"
STUB
  chmod +x "$STUBDIR/python3"
  printf 'a: [1, 2]\n' > good.yaml
  git add good.yaml
  run_gate "$STUBDIR"
  case "$output" in
    *"NOT CHECKED"*)
      echo "a successful validator was reported as NOT CHECKED because it wrote"
      echo "to stderr:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-838-03 anti-vacuity: a working validator still passes clean YAML" {
  # If PyYAML is genuinely absent there is nothing to assert here: the whole
  # point of the fix is that this machine then reports "cannot validate", not
  # that it invents a verdict.
  python3 -c 'import yaml' >/dev/null 2>&1 || skip "no PyYAML on this machine"

  printf 'a: [1, 2]\nb: {x: 1}\n' > good.yaml
  git add good.yaml

  run_gate "$PATH"

  case "$output" in
    *"PASSED - No file hygiene issues"*) : ;;
    *)
      echo "clean YAML was not accepted; the fix is over-applied:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}

@test "AC-838-04 anti-vacuity: a working validator still blocks broken YAML" {
  python3 -c 'import yaml' >/dev/null 2>&1 || skip "no PyYAML on this machine"

  printf 'a: [1, 2\nb: {x: 1}\n' > broken.yaml
  git add broken.yaml

  run_gate "$PATH"

  case "$output" in
    *"YAML/JSON syntax errors"*) : ;;
    *)
      echo "broken YAML was not reported; the check went blind:"
      printf '%s\n' "$output"
      false
      ;;
  esac
}
