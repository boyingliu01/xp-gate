#!/usr/bin/env bats
#
# @test REQ-907 test judgment belongs to the commit stage, coverage to the push stage
# @intent The two questions "did the tests pass" and "is the coverage floor met" have
#         different budgets and different purposes, and they were answered by one
#         run of one gate in one hook. Measured on this repository, one test file:
#
#             vitest run           12.9 s   243 MB RSS
#             vitest run --coverage 26.6 s  474 MB RSS
#
#         -- the coverage INSTRUMENTATION doubles both, and all four vitest call
#         sites in gate-5-entry.sh hard-code `--coverage` with no alternative.
#         Reported against a real consumer project (PHP/PCOV) the split was 150 ms
#         vs 1448 ms for the same test file, i.e. ~1370 ms of report generation for
#         79 ms of actual testing.
#
#         The consequence is not only latency. On an 8 GB WSL box a full suite with
#         coverage exhausted swap and the machine had to be restarted; the issue's
#         appendix records the same shape for `pytest -n auto`.
#
#         THE SPLIT. pre-commit judges the TESTS and records coverage as SKIP
#         (nothing was compared against a floor). pre-push runs the FULL suite with
#         coverage and enforces the floor.
#
#         THE DANGER THIS SUITE GUARDS. Half the change would be worse than none:
#         if commit stops measuring coverage and push never starts, the floor is
#         never verified anywhere and every gate reports success. #903 made SKIP an
#         honest "not judged" -- this reuses that state rather than re-opening it.
#
# @covers AC-907-01 a commit-stage run does not request coverage instrumentation
# @covers AC-907-02 the commit stage records coverage as SKIP, never PASS
# @covers AC-907-03 the skip carries a reason saying WHERE coverage is judged
# @covers AC-907-04 pre-push runs the full suite WITH coverage
# @covers AC-907-05 pre-push blocks when the floor is not met
# @covers AC-907-06 pre-push blocks when coverage cannot be measured at all
# @covers AC-907-07 a docs-only push does not run the suite
# @covers AC-907-08 the push stage reads the machine-readable summary, not the table
# @covers AC-907-10 a non-JS project is served through its adapter, not via node_modules
# @covers AC-907-11 an adapter that cannot run fails CLOSED, never silently passes
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-5-entry.sh"
  PUSH="$REPO/githooks/pre-push"
}

# ---------------------------------------------------------------------------
# AC-907-01: the commit-stage vitest invocations must not pass --coverage.
#
# Read from the real file rather than restating a regex: the point is that THIS
# gate no longer asks for instrumentation, so a future edit that adds it back must
# turn this red.
# ---------------------------------------------------------------------------
@test "AC-907-01: no commit-stage vitest call requests coverage instrumentation" {
  local hits
  # An EXECUTION site, not advice: the remediation lines legitimately tell the
  # user to run vitest with coverage by hand. What must not come back is the gate
  # doing it for every commit.
  hits=$(grep -cE 'run_node_bin vitest vitest/vitest\.mjs run --coverage' "$ENTRY" || true)
  [ "$hits" -eq 0 ] || {
    echo "the commit stage still asks vitest for coverage in $hits place(s):"
    grep -nE 'run_node_bin vitest vitest/vitest\.mjs run --coverage' "$ENTRY"
    false
  }
}

@test "AC-907-02: the commit stage's coverage verdict is SKIP even when tests pass" {
  # The verdict must not be a green PASS just because the SUITE passed: the
  # coverage question was not asked. This is the #554/#800/#830/#903 family.
  bash -c '
    set -u
    . "$1"
    . "$2"
    GATE_5_STATUS=""; GATE_5_DETAIL=""; TESTS_PASSED=true
    xp_gate_stage_mark_commit_coverage_gap GATE_5_STATUS GATE_5_DETAIL
    printf "status=%s\ndetail=%s\n" "$GATE_5_STATUS" "$GATE_5_DETAIL"
  ' _ "$REPO/githooks/lib/gate-status.sh" "$REPO/githooks/lib/stage-split.sh" > "$BATS_TMPDIR/ac907-02.txt" 2>&1
  run cat "$BATS_TMPDIR/ac907-02.txt"
  [ "$status" -eq 0 ] || { echo "helper missing or failed:"; printf '%s\n' "$output"; false; }
  [[ "$output" == *"status=SKIP"* ]] || {
    echo "a commit that passed tests recorded coverage as something other than SKIP:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-907-03: the SKIP reason says where coverage IS judged" {
  # "not checked here" is only honest if it also says where it will be checked.
  bash -c '
    set -u
    . "$1"
    . "$2"
    GATE_5_STATUS=""; GATE_5_DETAIL=""
    xp_gate_stage_mark_commit_coverage_gap GATE_5_STATUS GATE_5_DETAIL
    printf "%s\n" "$GATE_5_DETAIL"
  ' _ "$REPO/githooks/lib/gate-status.sh" "$REPO/githooks/lib/stage-split.sh" > "$BATS_TMPDIR/ac907-03.txt" 2>&1
  run cat "$BATS_TMPDIR/ac907-03.txt"
  [[ "$output" == *"push"* ]] || {
    echo "the reason does not tell the reader that pre-push judges coverage:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-907-04: pre-push runs the full suite WITH coverage" {
  # The other half. Without it, coverage is judged nowhere and this change turns
  # every gate green while measuring nothing.
  # S6: the pre-push inline "full regression + coverage floor" block (G-COVERAGE) was
  # absorbed into the scenario path — the G-COVERAGE check consumes tests/full
  # with options.coverage=true (gate-5 runs the suite with --coverage, the
  # coverage check judges the floor). Assert that manifest contract.
  run node -e '
    const m = require(process.argv[1]);
    const cov = m.checks.coverage;
    const consumes = cov && cov.consumes && cov.consumes.find((c) => c.check === "tests");
    if (!consumes || !consumes.options || consumes.options.coverage !== true) process.exit(1);
  ' "$REPO/src/npm-package/lib/gate-manifest.json"
  [ "$status" -eq 0 ] || {
    echo "the coverage check no longer consumes tests with options.coverage=true:"
    false
  }
  # and the scenario plan puts coverage in pre-push as a full check
  run grep -n '"check": "coverage"' "$REPO/src/npm-package/lib/gate-manifest.json"
  [ "$status" -eq 0 ]
}

@test "AC-907-05: a full run below the floor blocks the push" {
  run bash -c '
    set -u
    . "$1"
    . "$2"
    xp_gate_coverage_gate_verdict GATE_RC GATE_STATUS 50 80
    printf "rc=%s status=%s\n" "$GATE_RC" "$GATE_STATUS"
  ' _ "$REPO/githooks/lib/gate-status.sh" "$REPO/githooks/lib/stage-split.sh"
  [ "$status" -eq 0 ] || { echo "helper failed:"; printf '%s\n' "$output"; false; }
  [[ "$output" == *"rc=1"* ]] || { echo "a sub-floor run was allowed to push:"; printf '%s\n' "$output"; false; }
}

@test "AC-907-06: coverage that could not be measured blocks the push (#570 fail-closed)" {
  # An empty number is not a passing number. This is the fail-open shape the whole
  # family is about, and the new stage must not reintroduce it.
  run bash -c '
    set -u
    . "$1"
    . "$2"
    xp_gate_coverage_gate_verdict GATE_RC GATE_STATUS "" 80
    printf "rc=%s status=%s\n" "$GATE_RC" "$GATE_STATUS"
  ' _ "$REPO/githooks/lib/gate-status.sh" "$REPO/githooks/lib/stage-split.sh"
  # #928 moved this verdict from rc=1 to rc=2 so the caller can tell "never
  # measured" from "measured below the floor" -- both block, but only one of them
  # means "add tests". The requirement here is the BLOCK, so assert that, and
  # assert the two causes stay DISTINGUISHABLE (the reason #928 exists).
  [[ "$output" == *"rc=2"* && "$output" == *"status=BLOCK"* ]] || {
    echo "unmeasurable coverage was allowed to push (want rc=2 status=BLOCK):"
    printf '%s\n' "$output"; false
  }
  run bash -c '
    set -u
    . "$1"
    . "$2"
    xp_gate_coverage_gate_verdict GATE_RC GATE_STATUS "" 80
    printf "rc=%s " "$GATE_RC"
    xp_gate_coverage_gate_verdict GATE_RC2 GATE_STATUS2 "10" 80
    printf "rc2=%s\n" "$GATE_RC2"
  ' _ "$REPO/githooks/lib/gate-status.sh" "$REPO/githooks/lib/stage-split.sh"
  [[ "$output" == *"rc=2"* && "$output" == *"rc2=1"* ]] || {
    echo "unmeasured and below-floor coverage are no longer distinguishable:"
    printf '%s\n' "$output"; false
  }
}

@test "AC-907-07: a docs-only push does not run the suite" {
  # Anti-vacuity for the push half: running a full instrumented suite for a
  # README edit would recreate the cost this issue exists to remove.
  run bash -c '
    set -u
    . "$1"
    xp_gate_push_suite_selection "true" GATE_SKIP GATE_WHY
    printf "skip=%s why=%s\n" "$GATE_SKIP" "$GATE_WHY"
  ' _ "$REPO/githooks/lib/stage-split.sh"
  [[ "$output" == *"skip=true"* ]] || { echo "a docs-only push ran the suite:"; printf '%s\n' "$output"; false; }
}

@test "AC-907-08: the coverage number comes from coverage-summary.json, not from scraping stdout" {
  # The first version scraped the printed table. A runner that wrote the JSON but
  # printed none returned an empty string -- the verdict correctly failed CLOSED,
  # but with "coverage % is below the floor", naming a measurement that never
  # happened. The JSON is the contract; the table is presentation.
  local repo
  repo="$BATS_TMPDIR/ac907-08"
  rm -rf "$repo"; mkdir -p "$repo/coverage" "$repo/node_modules/.bin"
  printf '{"name":"t","version":"1.0.0"}\n' > "$repo/package.json"
  # A runner that prints NOTHING and only writes the summary.
  printf '#!/usr/bin/env bash\nexit 0\n' > "$repo/node_modules/.bin/vitest"
  chmod +x "$repo/node_modules/.bin/vitest"
  printf '{"total":{"lines":{"pct":73.5}}}' > "$repo/coverage/coverage-summary.json"

  run bash -c '. "$1"; xp_gate_run_full_suite_with_coverage "$2"' _ "$REPO/githooks/lib/stage-split.sh" "$repo"

  [ "$status" -eq 0 ] || { echo "helper failed:"; printf '%s\n' "$output"; false; }
  [ "$output" = "73.5" ] || {
    echo "expected 73.5 from the JSON summary, got [$output]:"
    echo "the helper is reading something other than the summary file"
    false
  }
}

@test "AC-907-09: a suite that exits non-zero yields no number, never a stale one" {
  # A leftover summary from an earlier run plus a failing suite must not read as a
  # measurement of THIS run.
  local repo
  repo="$BATS_TMPDIR/ac907-09"
  rm -rf "$repo"; mkdir -p "$repo/coverage" "$repo/node_modules/.bin"
  printf '{"name":"t","version":"1.0.0"}\n' > "$repo/package.json"
  printf '#!/usr/bin/env bash\nexit 1\n' > "$repo/node_modules/.bin/vitest"
  chmod +x "$repo/node_modules/.bin/vitest"
  printf '{"total":{"lines":{"pct":95}}}' > "$repo/coverage/coverage-summary.json"

  run bash -c '. "$1"; xp_gate_run_full_suite_with_coverage "$2"' _ "$REPO/githooks/lib/stage-split.sh" "$repo"

  [ "$output" = "" ] || {
    echo "a failing suite produced a number ($output), so a stale report was reused:"
    false
  }
}

# ---------------------------------------------------------------------------
# The adapter route (AC7, completed).
#
# The first version detected a project by looking for `package.json#test:coverage`
# or `node_modules/.bin/vitest`. That serves JavaScript and nothing else: a PHP or
# Python consumer produced NO number, failed closed, and could not push at all. The
# issue's own repro cases are `limesurvey` (PHPUnit/PCOV) and `fault-review`
# (pytest), so "JS only" is not a partial answer -- it is a blocker for the projects
# that motivated the change.
#
# The adapter contract already exists (0 PASS, 1 FAIL, 2 BLOCK, 3 WARN) and every
# language adapter already implements `run_coverage`, which by definition runs the
# suite. A full run is therefore `run_coverage` for any language that declares it.
# ---------------------------------------------------------------------------
@test "AC-907-10: a project with no JS artefacts is measured through its adapter" {
  local repo
  repo="$BATS_TMPDIR/ac907-10"
  rm -rf "$repo"; mkdir -p "$repo/coverage"
  # A PHP-shaped project: no package.json, no node_modules, just the artefact the
  # adapter's Cobertura run leaves behind.
  printf '<?php\n' > "$repo/index.php"
  printf '<coverage line-rate="0.62"/>\n' > "$repo/coverage/cobertura.xml"

  run bash -c '. "$1"; xp_gate_run_full_suite_with_coverage "$2"' _ "$REPO/githooks/lib/stage-split.sh" "$repo"

  [ "$status" -eq 0 ] || { echo "helper failed on a non-JS project:"; printf '%s\n' "$output"; false; }
  [ -n "$output" ] || {
    echo "a PHP project produced no coverage number, so its push could never pass:"
    echo "(AC7 was originally met only for JavaScript)"
    false
  }
  # 0.62 line-rate -> 62 percent. Compared numerically: the reader emits one
  # decimal, and a string comparison against "62" would fail on "62.0" while
  # telling us nothing about the VALUE -- an exact-string assertion that can only
  # ever produce false readings here.
  awk -v got="$output" 'BEGIN { exit !(got + 0 == 62) }' || {
    echo "expected 62 percent from the Cobertura line-rate, got [$output]"
    false
  }
}

@test "AC-907-11: a project with no measurable coverage yields nothing, never a guess" {
  # Fail-closed. A repo the helper cannot measure must be distinguishable from one
  # that measured 100%.
  local repo
  repo="$BATS_TMPDIR/ac907-11"
  rm -rf "$repo"; mkdir -p "$repo"
  printf '<?php\n' > "$repo/index.php"

  run bash -c '. "$1"; xp_gate_run_full_suite_with_coverage "$2"' _ "$REPO/githooks/lib/stage-split.sh" "$repo"

  [ "$output" = "" ] || {
    echo "a project with no coverage artefact still produced [$output]:"
    false
  }
}
