#!/usr/bin/env bats
# @test REQ-A-02
# @intent #532: the #518 SAST fix (v0.21.0) landed on gate-10.sh and the TS entry
#         (src/gates/gate-9.ts), but the legacy gate-10.sh fallback copies
#         still carried both root causes: (1) semgrep exit 0 is treated as "no
#         findings" although semgrep exits 0 even with ERROR-severity findings
#         unless --error is passed; (2) the CRITICAL/HIGH-only vocabulary never
#         intersects semgrep's own ERROR/WARNING/INFO scale. Two copies are
#         reachable: resolveGateScript(9) hits githooks/gate-10.sh in a TS-less
#         repo checkout, and the globally installed
#         ~/.config/xp-gate/adapters/gate-10.sh for npm deployments. (This file
#         used to list a third, githooks/gates/gate-9-sast-security.sh, as
#         "hit FIRST". That was wrong: the npm package ships no gates/
#         directory and `xp-gate init` never installs one, so the candidate
#         could only ever match inside this repo. It was removed -- see
#         AC-A-02-05.) That removed copy additionally carried a copy-paste
#         artifact: it set GATE_10_STATUS, so a caller reading GATE_9_STATUS
#         after sourcing it saw an empty verdict. These tests pin gate-10.sh's
#         verdict semantics (JSON verdict, union vocabulary, fail-closed on
#         unknown/missing severity, stdout/stderr separation, node guard,
#         errors[] accounting, unparseable -> SKIP never PASS) on every
#         reachable copy, plus byte parity of the verdict block across the repo
#         copies and the invariant markers across all five shipped copies
#         (2 repo + 3 npm mirrors).
# @covers AC-A-02-01, AC-A-02-02, AC-A-02-03, AC-A-02-04, AC-A-02-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # The packaged copies live outside githooks/, so their own directory is not a
  # complete gate runtime. Point every copy at the canonical hook library tree.
  GATE_DIR="$REPO_ROOT/githooks"
  export GATE_DIR
  GATE="$REPO_ROOT/githooks/gate-10.sh"
  # The shipped mirrors, NOT the adapters/ paths. Both
  # `githooks/adapters/gate-*.sh` (.gitignore:89) and `src/npm-package/adapters/`
  # (.gitignore:36) are generated install artefacts: present on a developer
  # machine, absent from every CI checkout. Listing either turned "this gate
  # BLOCKs" into "the file was not found, exit 0, PASSED". These are the tracked
  # copies, so they exist wherever the repository does.
  GATE_ADAPTERS="$REPO_ROOT/src/npm-package/gate-10.sh"
  GATE_PKG="$REPO_ROOT/src/npm-package/hooks/gate-10.sh"
  TEST_DIR="$(mktemp -d)"

  mkdir -p "$TEST_DIR/bin"
  cd "$TEST_DIR" || return 1
  git init -q
  git config user.email "test@test.com"
  git config user.name "Test"
  # Without this, the machine-wide core.hooksPath runs the real gate suite on every
  # fixture commit.
  git config core.hooksPath .git/hooks
  echo "seed" > README.md
  git add README.md
  git commit --no-verify -q -m "seed"
  echo "export const value = 1;" > app.ts
  git add app.ts
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# The gate copies this test drives. Each entry must EXIST and be SOURCEABLE.
#
# `githooks/adapters/gate-10.sh` used to be listed here and is GONE from the list
# because it is not part of this repository: `.gitignore` excludes
# `githooks/adapters/gate-*.sh` as an `xp-gate init` install artefact. It existed
# on the author's machine and in no CI checkout, so the case silently became
#     source …/githooks/adapters/gate-10.sh   ->  No such file or directory
#     STATUS unchanged                        ->  exit 0  ->  "PASSED"
# i.e. the assertion "this gate BLOCKs" was satisfied by a file that was not
# there. It reported 34 failures the moment the suite started running on CI
# instead of being suppressed by `continue-on-error`, which is how it was found.
#
# Enumerating a copy that may be absent is not what this AC is about either: the
# point is that every REACHABLE copy fails closed. So the list is the tracked
# sources, and each one is asserted present before it is driven -- a missing file
# must fail the test, never read as a passing gate.
all_gate_copies() {
  printf '%s\n' "$GATE" "$GATE_ADAPTERS" "$GATE_PKG"
}

@test "AC-A-02-00: every gate copy under test is present (anti-vacuity)" {
  # Guard the list itself. Without this, deleting a copy would silently reduce
  # the coverage of the #518 regression test to zero cases.
  while IFS= read -r gate; do
    [ -f "$gate" ] || { echo "$gate: listed as a live copy but does not exist"; return 1; }
    [ -r "$gate" ] || { echo "$gate: listed as a live copy but is unreadable"; return 1; }
  done < <(all_gate_copies)
}

# Sources the given gate copy with the stub semgrep on PATH and reports both
# status variables — GATE_9_STATUS (what a gate-9 caller reads) and
# GATE_10_STATUS (what the gates/ copy wrongly wrote before the #532 fix).
run_gate_with_json_stub() {
  local gate="$1"
  (
    set -u
    cd "$TEST_DIR" || exit 1
    gate_start_ms() { echo 0; }
    record_gate_audit() { :; }
    GATE_9_STATUS=""
    GATE_10_STATUS=""
    HOME="$TEST_DIR/no-home"
    PATH="$TEST_DIR/bin:$PATH"
    # shellcheck disable=SC1091
    source "$gate"
    printf 'STATUS_9=[%s] STATUS_10=[%s]' "$GATE_9_STATUS" "$GATE_10_STATUS"
  )
}

write_json_stub() {
  local json_file="$1" exit_code="$2" stderr_msg="${3:-}"
  {
    printf '#!/bin/sh\n'
    printf 'cat "%s"\n' "$json_file"
    if [ -n "$stderr_msg" ]; then
      printf 'printf "%%s\\n" "%s" >&2\n' "$stderr_msg"
    fi
    printf 'exit %s\n' "$exit_code"
  } > "$TEST_DIR/bin/semgrep"
  chmod +x "$TEST_DIR/bin/semgrep"
}

# One ERROR finding: subprocess with shell=True — the exact repro from #518.
write_error_finding_json() {
  cat > "$TEST_DIR/finding-error.json" << 'JSON'
{"results":[{"check_id":"python.lang.security.audit.subprocess-shell-true","path":"src/vuln.py","start":{"line":5},"extra":{"severity":"ERROR","message":"subprocess call with shell=True identified, security issue."}}],"errors":[]}
JSON
}

@test "AC-A-02-01: an ERROR-severity finding with exit 0 BLOCKs in all three copies (the #518 regression)" {
  write_error_finding_json
  write_json_stub "$TEST_DIR/finding-error.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status — output: $output"; return 1; }
    [[ "$output" == *"BLOCKED"* ]] || { echo "$gate: no BLOCKED banner"; return 1; }
    [[ "$output" == *"subprocess-shell-true"* ]] || { echo "$gate: finding not shown"; return 1; }
    [[ "$output" != *"STATUS_10=[PASS]"* ]] || { echo "$gate: silent PASS on ERROR finding"; return 1; }
  done < <(all_gate_copies)
}

@test "AC-A-02-02a: an unknown severity tier BLOCKs (fail-closed) in all three copies" {
  cat > "$TEST_DIR/finding-unknown.json" << 'JSON'
{"results":[{"check_id":"future.rule","path":"src/z.py","start":{"line":7},"extra":{"severity":"COSMIC","message":"unrecognized severity tier"}}],"errors":[]}
JSON
  write_json_stub "$TEST_DIR/finding-unknown.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status — output: $output"; return 1; }
    [[ "$output" == *"BLOCKED"* ]] || { echo "$gate: unknown severity did not fail closed"; return 1; }
    [[ "$output" == *"future.rule"* ]] || { echo "$gate: finding not shown"; return 1; }
  done < <(all_gate_copies)
}

@test "AC-A-02-02b: a MISSING severity field BLOCKs (fail-closed) in all three copies" {
  cat > "$TEST_DIR/finding-nosev.json" << 'JSON'
{"results":[{"check_id":"no.severity.rule","path":"src/x.py","start":{"line":1},"extra":{"message":"no severity field at all"}}],"errors":[]}
JSON
  write_json_stub "$TEST_DIR/finding-nosev.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status — output: $output"; return 1; }
    [[ "$output" == *"BLOCKED"* ]] || { echo "$gate: missing severity did not fail closed"; return 1; }
    [[ "$output" == *"no.severity.rule"* ]] || { echo "$gate: finding not shown"; return 1; }
  done < <(all_gate_copies)
}

@test "AC-A-02-03a: exit 0 with unparseable stdout SKIPs with diagnostics, never PASSes, in all three copies" {
  printf 'Segmentation fault (core dumped)\n' > "$TEST_DIR/garbage.txt"
  {
    printf '#!/bin/sh\n'
    printf 'cat "%s"\n' "$TEST_DIR/garbage.txt"
    printf 'exit 0\n'
  } > "$TEST_DIR/bin/semgrep"
  chmod +x "$TEST_DIR/bin/semgrep"
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 0 ] || { echo "$gate: expected exit 0 (SKIP), got $status"; return 1; }
    [[ "$output" == *"STATUS_10=[SKIP]"* ]] || { echo "$gate: expected SKIP — output: $output"; return 1; }
    [[ "$output" != *"STATUS_10=[PASS]"* ]] || { echo "$gate: silent PASS on unparseable output"; return 1; }
  done < <(all_gate_copies)
}

@test "AC-A-02-03b: exit 0 + zero results + nonzero scan errors SKIPs, never PASSes, in all three copies" {
  # semgrep can exit 0 with results:[] while every input failed to parse
  # (errors[] populated). Old behavior: PASS on nothing scanned.
  cat > "$TEST_DIR/all-errored.json" << 'JSON'
{"results":[],"errors":[{"message":"could not parse src/vuln.py"}]}
JSON
  write_json_stub "$TEST_DIR/all-errored.json" 0 "some stderr noise"
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 0 ] || { echo "$gate: expected exit 0 (SKIP), got $status"; return 1; }
    [[ "$output" == *"STATUS_10=[SKIP]"* ]] || { echo "$gate: expected SKIP — output: $output"; return 1; }
    [[ "$output" != *"STATUS_10=[PASS]"* ]] || { echo "$gate: silent PASS with only scan errors"; return 1; }
  done < <(all_gate_copies)
}

@test "AC-A-02-03c: node missing from PATH SKIPs up front with an actionable message in all three copies" {
  # Without node the JSON verdict cannot be classified; the old copies invoked
  # node only inside the exit-1 branch, so a node-less machine silently PASSed
  # every scan (or counted 0 blocking findings on exit 1).
  write_json_stub "$TEST_DIR/finding-error.json" 0
  while IFS= read -r gate; do
    run bash -c '
      cd "$1" || exit 1
      gate_start_ms() { echo 0; }
      record_gate_audit() { :; }
      GATE_9_STATUS=""
      GATE_10_STATUS=""
      HOME="$2/no-home"
      # Keep git on PATH (the gate lists staged files) but drop node: git ships
      # from its own directory, node from the managed runtime — dir-split works.
      GIT_DIR="$(dirname "$(command -v git)")"
      # /usr/bin must NOT be on this PATH: on a distribution-packaged runtime node
      # lives at /usr/bin/node, so including it made "node is missing" impossible
      # and the fixture exited 99 ("node still resolvable") before reaching the
      # gate. CI passed only because its node comes from the hosted toolcache,
      # outside /usr/bin -- the test was asserting about the runner, not the gate.
      #
      # The gate also shells out to grep/sed/awk, which live in /usr/bin beside
      # node on a distribution-packaged runtime. So the basic tools are supplied
      # through a shim directory that mirrors them EXCEPT node, rather than by
      # omitting /usr/bin (which made node unremovable) or including it (which made
      # the gate unable to run at all).
      SHIM="$1/shims"
      mkdir -p "$SHIM"
      for tool in bash sh grep sed awk cat tr head tail ls rm mkdir cp mv date wc sort uniq find xargs dirname basename env printf test mktemp; do
        target="$(command -v "$tool" 2>/dev/null)" || continue
        [ -n "$target" ] && ln -sf "$target" "$SHIM/$tool"
      done
      PATH="$SHIM:$1/bin:$GIT_DIR"
      export PATH
      if command -v node >/dev/null 2>&1; then
        echo "fixture broken: node still resolvable" >&2
        exit 99
      fi
      source "$3"
      printf "STATUS_9=[%s] STATUS_10=[%s]" "$GATE_9_STATUS" "$GATE_10_STATUS"
    ' _ "$TEST_DIR" "$TEST_DIR" "$gate"
    [ "$status" -eq 0 ] || { echo "$gate: expected exit 0 (SKIP), got $status — output: $output"; return 1; }
    [[ "$output" == *"STATUS_10=[SKIP]"* ]] || { echo "$gate: expected SKIP without node — output: $output"; return 1; }
    [[ "$output" == *"node is not installed"* ]] || { echo "$gate: no actionable node message"; return 1; }
    [[ "$output" != *"STATUS_10=[PASS]"* ]] || { echo "$gate: silent PASS without node"; return 1; }
  done < <(all_gate_copies)
}

@test "kept contract: exit 0 with no findings still PASSes in all three copies (AC-475-03); the SAST gate writes GATE_10_STATUS, never GATE_9_STATUS" {
  cat > "$TEST_DIR/clean.json" << 'JSON'
{"results":[],"errors":[],"paths":{"scanned":["app.ts"]}}
JSON
  write_json_stub "$TEST_DIR/clean.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 0 ] || { echo "$gate: expected exit 0, got $status"; return 1; }
    [[ "$output" == *"STATUS_10=[PASS]"* ]] || { echo "$gate: expected STATUS_10=[PASS] — output: $output"; return 1; }
    [[ "$output" == *"STATUS_9=[]"* ]] || { echo "$gate: wrote GATE_9_STATUS (copy-paste artifact)"; return 1; }
  done < <(all_gate_copies)
}

@test "kept contract: the legacy CRITICAL vocabulary still blocks with exit 0 in all three copies" {
  cat > "$TEST_DIR/finding-critical.json" << 'JSON'
{"results":[{"check_id":"custom.rule","path":"src/bad.py","start":{"line":2},"extra":{"severity":"CRITICAL","message":"hardcoded credential"}}],"errors":[]}
JSON
  write_json_stub "$TEST_DIR/finding-critical.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status — output: $output"; return 1; }
    [[ "$output" == *"BLOCKED"* ]] || { echo "$gate: CRITICAL finding did not block"; return 1; }
  done < <(all_gate_copies)
}

@test "kept contract: WARNING/MEDIUM findings pass with a visible warning in all three copies" {
  cat > "$TEST_DIR/finding-warning.json" << 'JSON'
{"results":[{"check_id":"rule.a","path":"src/x.py","start":{"line":1},"extra":{"severity":"WARNING","message":"minor"}},{"check_id":"rule.b","path":"src/y.py","start":{"line":2},"extra":{"severity":"MEDIUM","message":"moderate"}}],"errors":[]}
JSON
  write_json_stub "$TEST_DIR/finding-warning.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 0 ] || { echo "$gate: expected exit 0, got $status"; return 1; }
    [[ "$output" == *"STATUS_10=[PASS]"* ]] || { echo "$gate: expected PASS — output: $output"; return 1; }
    [[ "$output" == *"warnings only"* ]] || { echo "$gate: warnings not surfaced"; return 1; }
    [[ "$output" == *"rule.a"* ]] || { echo "$gate: warning finding not shown"; return 1; }
  done < <(all_gate_copies)
}

@test "mixed severities BLOCK with both counts shown in all three copies" {
  cat > "$TEST_DIR/finding-mixed.json" << 'JSON'
{"results":[{"check_id":"rule.err","path":"src/v.py","start":{"line":9},"extra":{"severity":"ERROR","message":"bad"}},{"check_id":"rule.med","path":"src/m.py","start":{"line":3},"extra":{"severity":"MEDIUM","message":"meh"}}],"errors":[]}
JSON
  write_json_stub "$TEST_DIR/finding-mixed.json" 0
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status"; return 1; }
    [[ "$output" == *"CRITICAL/HIGH/ERROR:     1  ❌ BLOCKED"* ]] || { echo "$gate: blocking count line drifted — output: $output"; return 1; }
    [[ "$output" == *"MEDIUM/LOW/WARNING/INFO: 1"* ]] || { echo "$gate: warning count line drifted"; return 1; }
    [[ "$output" == *"rule.err"* ]] || { echo "$gate: finding not shown"; return 1; }
  done < <(all_gate_copies)
}

@test "stderr progress noise does not poison the JSON verdict in all three copies" {
  # The old 2>&1 capture merged semgrep's stderr summary into the JSON the
  # verdict depends on; the ported copies capture the streams separately.
  write_error_finding_json
  write_json_stub "$TEST_DIR/finding-error.json" 0 " • Findings: 1 (1 blocking)"
  while IFS= read -r gate; do
    run run_gate_with_json_stub "$gate"
    [ "$status" -eq 1 ] || { echo "$gate: expected exit 1, got $status — output: $output"; return 1; }
    [[ "$output" == *"BLOCKED"* ]] || { echo "$gate: stderr noise swallowed the verdict"; return 1; }
  done < <(all_gate_copies)
}

# Extract the verdict node script (start marker through the fail-closed
# fallback line) from a gate copy. Returns 1 when a marker is missing.
verdict_block_of() {
  local f="$1" s e
  s=$(grep -nF 'SEMGREP_VERDICT=$(node' "$f" | head -1 | cut -d: -f1)
  e=$(grep -n 'WARNINGS=0"$' "$f" | head -1 | cut -d: -f1)
  if [ -z "$s" ] || [ -z "$e" ] || [ "$s" -gt "$e" ]; then
    return 1
  fi
  sed -n "${s},${e}p" "$f"
}

@test "AC-A-02-04a: the verdict block is byte-identical across the two reachable repo copies" {
  verdict_block_of "$GATE" > "$TEST_DIR/vb-canonical" || {
    echo "githooks/gate-10.sh: verdict block markers missing"
    return 1
  }
  [ -s "$TEST_DIR/vb-canonical" ] || { echo "empty verdict block"; return 1; }
  for f in "$GATE_ADAPTERS"; do
    if ! verdict_block_of "$f" > "$TEST_DIR/vb-other"; then
      echo "$f: verdict block markers missing"
      return 1
    fi
    if ! diff -u "$TEST_DIR/vb-canonical" "$TEST_DIR/vb-other"; then
      echo "$f: verdict block drifted from githooks/gate-10.sh"
      return 1
    fi
  done
}

@test "AC-A-02-04b: every TRACKED copy carries the invariant markers and no --error flag" {
  # The two reachable repo sources plus the npm hooks mirror. All three are in
  # git, so all three exist in every checkout.
  #
  # The two adapters/ paths were in this list and are GONE: both
  # `githooks/adapters/gate-*.sh` and `src/npm-package/adapters/` are gitignored
  # install artefacts (`.gitignore` 89 and 36), generated by `xp-gate init` and
  # the packaging sync. Asserting invariants on files that are absent from CI
  # can only ever be a local-only check that fails the moment anyone else runs
  # it -- and it did: this case plus 33 others reported "missing" on the first
  # honest CI run.
  #
  # Those artefacts are not left unguarded. Whatever the sync writes comes from
  # one of the tracked copies below, and `xp-gate sync-mirrors` plus the mirror
  # parity suites compare the generated trees against these sources.
  #
  # githooks/gates/gate-9-sast-security.sh used to be a sixth entry. It was
  # REMOVED, and the count corrected from six to five, because it was never
  # shipped and never reachable: the npm package's files[] has no gates/
  # entry, `xp-gate init` never installs one, and resolveGateScript()'s first
  # candidate (cwd/githooks/gates/gate-N-*.sh) therefore only ever matches
  # inside this repository. It had also drifted 36 lines from the canonical
  # copy and still carried the GATE_10_STATUS copy-paste artifact this test
  # file documents. See AC-A-02-05 for the guard against its return.
  local copies=(
    "$REPO_ROOT/githooks/gate-10.sh"
    "$REPO_ROOT/src/npm-package/gate-10.sh"
    "$REPO_ROOT/src/npm-package/hooks/gate-10.sh"
  )
  for f in "${copies[@]}"; do
    [ -f "$f" ] || { echo "$f: missing"; return 1; }
    # The warnings-only vocabulary must be present verbatim; anything outside it
    # is counted BLOCKING (fail-closed on unknown severities).
    grep -qF 'WARNV=["WARNING","INFO","MEDIUM","LOW"]' "$f" || {
      echo "$f: missing union warning vocabulary"
      return 1
    }
    # stdout and stderr must be captured separately (the old 2>&1 merge poisoned
    # the JSON the verdict is parsed from).
    grep -qF '2>&1 >"$SEMGREP_STDOUT_FILE"' "$f" || {
      echo "$f: stdout/stderr not captured separately"
      return 1
    }
    # node is a hard dependency of the verdict — checked before spending a scan.
    grep -qF 'command -v node >/dev/null 2>&1' "$f" || {
      echo "$f: missing node hard-dependency guard"
      return 1
    }
    # One entry per staged file in the array — never a quoted newline-joined
    # list. #543 changed the FORM: dir targets + --include basenames (so
    # semgrep honors .semgrepignore, which explicit file targets bypass).
    grep -qF 'SEMGREP_ARGS+=("--include=${_semgrep_file##*/}")' "$f" || {
      echo "$f: missing array-based file passing"
      return 1
    }
    # Parse failure degrades to the fail-closed fallback line.
    grep -qF 'PARSE=FAIL RESULTS=0 ERRORS=0 BLOCKING=0 WARNINGS=0' "$f" || {
      echo "$f: missing fail-closed parse fallback"
      return 1
    }
    # The semgrep invocation must NOT gain --error (exit-code semantics drift
    # across versions/platforms; the JSON verdict needs nothing from it).
    if grep 'scan --config=p/security-audit' "$f" | grep -q -- '--error'; then
      echo "$f: semgrep invocation must not use --error"
      return 1
    fi
  done
}

# @test REQ-A-02
# @intent Guard the removal of this repository's own copies of the gate scripts
#         under githooks/gates/. That directory held five scripts (647 lines) --
#         second copies of the canonical githooks/gate-N.sh -- which had drifted
#         (36 lines apart for gate-9, still carrying the GATE_10_STATUS
#         copy-paste artifact this file documents). They only ever matched inside
#         this checkout, where they SHADOWED the canonical copy.
#
#         What is NOT being deleted is the lookup path itself. resolveGateScript()
#         still probes <cwd>/githooks/gates/gate-<n>-*.sh FIRST, because a
#         consumer project may put its own hyphenated gate variants there and
#         the flat gate-<n>.sh name cannot express that. See REQ-standalone-gates-05
#         and -06 in src/npm-package/lib/__tests__/gate-runner.test.js.
#
#         So the guard is per-NAME, not per-directory: the repository must not
#         re-add a second copy of a canonical gate, but may keep the directory
#         for scripts that are NOT duplicates of githooks/gate-N.sh.
# @covers AC-A-02-05
@test "AC-A-02-05: this repo keeps no duplicate gate copies under githooks/gates/" {
  local dir="$REPO_ROOT/githooks/gates"
  # Absent is the current, expected state.
  [ -d "$dir" ] || return 0

  # If the directory exists, nothing in it may duplicate a canonical gate.
  local offending=""
  local n
  for n in 3 4 7 8 9; do
    if compgen -G "$dir/gate-${n}-*.sh" >/dev/null; then
      offending="$offending gate-${n}-*.sh"
    fi
  done
  if [ -n "$offending" ]; then
    echo "githooks/gates/ again holds a duplicate of a canonical gate:$offending"
    echo "Those copies shadow githooks/gate-N.sh and drift out of sync with it."
    echo "Keep consumer-project gate variants, not second copies of ours."
    return 1
  fi
}
