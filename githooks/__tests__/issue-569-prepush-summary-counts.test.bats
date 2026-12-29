#!/usr/bin/env bats
# @test REQ-599
# @intent The pre-push report carried three summary numbers that were not
#         measurements (#569):
#
#             gates_total:  8      <- a literal, while the list carried 12 gates
#             gates_passed: 0 or 1 <- the verdict squashed to an integer
#             score:        10.0 or 0.0
#
#         A reader asking "how many of the gates passed?" could not answer from
#         the report, and the total disagreed with the number of gate entries in
#         the same document. These cases pin that both counts are derived from the
#         gate list itself, so they cannot drift from it again, and that the
#         report can distinguish passed / failed / warned / skipped.
# @covers AC-599-11
bats_require_minimum_version 1.5.0

setup() {
  SCORE="$BATS_TEST_DIRNAME/../lib/prepush-score.py"
  PRE_PUSH="$BATS_TEST_DIRNAME/../pre-push"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
  cd "$TEST_DIR" || return 1
  for c in python python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'pass' >/dev/null 2>&1; then
      PY="$c"
      break
    fi
  done
  [ -n "${PY:-}" ] || skip "no working python interpreter"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# Write a report whose gate list is the twelve pre-push gates, with the given
# statuses applied positionally. Missing entries default to SKIP.
make_report() {
  local statuses="$1" rest="$1" i=1 st
  local ids="MP 10 M M-Python M-Go M-Java M-Kotlin M2 ML UI MW S"
  {
    printf '{\n  "overall": {},\n  "gates": [\n'
    for id in $ids; do
      st="SKIP"
      if [ -n "$rest" ]; then
        st="${rest%%|*}"
        if [ "$rest" = "$st" ]; then rest=""; else rest="${rest#*|}"; fi
      fi
      printf '    {"id": "%s", "status": "%s"}%s\n' "$id" "$st" \
        "$([ "$i" -lt 12 ] && echo , || echo )"
      i=$((i + 1))
    done
    printf '  ]\n}\n'
  } > "$TEST_DIR/report.json"
}

field_of() {
  "$PY" -c "
import json, sys
d = json.load(open(sys.argv[1], encoding='utf-8'))['overall']
print(json.dumps(d[sys.argv[2]]))
" "$TEST_DIR/report.json" "$1"
}

@test "AC-599-11: the scorer fills gates_total and gates_passed (anti-vacuity)" {
  [ -f "$SCORE" ]
  make_report "PASS|PASS|PASS|PASS|PASS|PASS|PASS|PASS|PASS|PASS|PASS|PASS"
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of gates_total)" = "12" ] || { echo "got: $(field_of gates_total)"; return 1; }
  [ "$(field_of gates_passed)" = "12" ] || { echo "got: $(field_of gates_passed)"; return 1; }
}

@test "AC-599-11: gates_total equals the number of gates the report lists" {
  # The literal said 8 while the document listed 12. They must agree by
  # construction, so count the list rather than trusting either number.
  make_report "PASS|PASS|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|PASS"
  local listed
  listed=$("$PY" -c "
import json, sys
print(len(json.load(open(sys.argv[1], encoding='utf-8'))['gates']))
" "$TEST_DIR/report.json")
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of gates_total)" = "$listed" ] || {
    echo "report lists $listed gates but claims $(field_of gates_total)"
    return 1
  }
}

@test "AC-599-11: gates_passed counts passing gates, not the verdict" {
  # The old field was 1 if the verdict was PASS else 0. Four passing gates among
  # a majority must report 4.
  make_report "PASS|PASS|PASS|PASS|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP"
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of gates_passed)" = "4" ] || {
    echo "expected 4 passing gates, got $(field_of gates_passed)"
    return 1
  }
}

@test "AC-599-11: a run with no passing gate reports zero, not one-for-PASS" {
  make_report "FAIL|FAIL|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP"
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of gates_passed)" = "0" ] || { echo "got: $(field_of gates_passed)"; return 1; }
}

@test "AC-599-11: passed, failed, warned and skipped are each reported separately" {
  # A reader must be able to tell "2 warnings" from "2 skips" from the data.
  make_report "PASS|PASS|FAIL|WARN|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP"
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of gates_passed)" = "2" ] || { echo "got: $(field_of gates_passed)"; return 1; }
  [ "$(field_of gates_failed)" = "1" ] || { echo "got: $(field_of gates_failed)"; return 1; }
  [ "$(field_of gates_warned)" = "1" ] || { echo "got: $(field_of gates_warned)"; return 1; }
  [ "$(field_of gates_skipped)" = "8" ] || { echo "got: $(field_of gates_skipped)"; return 1; }
}

@test "AC-599-11: the failed gate ids are named, not just counted" {
  make_report "PASS|PASS|FAIL|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP|SKIP"
  "$PY" "$SCORE" --report "$TEST_DIR/report.json"

  [ "$(field_of failed_gates)" = '["M"]' ] || {
    echo "expected the failing gate id, got $(field_of failed_gates)"
    return 1
  }
}

@test "AC-599-11: the scenario pre-push report computes gates_passed from the rows" {
  # S6: the legacy write_pre_push_report/scorer path is gone. Drive the REAL
  # scenario report writer (writeScenarioPrePushReport) against a temporary
  # repository and read the journal it writes; gates_passed must count PASS
  # rows and gates_total must equal the row count (never the literal 8, never
  # the squashed verdict).
  mkdir -p "$TEST_DIR/repo"
  git -C "$TEST_DIR/repo" init -q . || return 1
  git -C "$TEST_DIR/repo" config user.email t@t
  git -C "$TEST_DIR/repo" config user.name t
  date > "$TEST_DIR/repo/README.md" && git -C "$TEST_DIR/repo" add README.md && git -C "$TEST_DIR/repo" commit -qm init --no-verify
  run node -e '
    const path = require("node:path"), fs = require("node:fs");
    const check = require(process.argv[1]);
    const repo = process.argv[2];
    const result = {
      exitCode: 1,
      gates: {
        "G-WALKTHROUGH": { status: "FAIL", failures: [{ detail: "stale" }] },
        "G-MOCK": { status: "PASS" },
        "G-UI": { status: "PASS" },
        "G-PREPUSH-SPRINT": { status: "SKIP" },
        "G-MIRROR-HOOK": { status: "PASS" },
      },
      results: {},
    };
    check.writeScenarioPrePushReport(result, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(JSON.stringify({
      passed: j.overall.gates_passed,
      total: j.overall.gates_total,
      verdict: j.overall.verdict,
      rows: j.gates.length,
    }));
  ' "$BATS_TEST_DIRNAME/../../src/npm-package/lib/check.js" "$TEST_DIR/repo"
  [ "$status" -eq 0 ]
  [ "$output" = '{"passed":3,"total":5,"verdict":"BLOCKED","rows":5}' ]
}

@test "AC-599-11: the scenario report's gates_total equals the listed gates and gates_passed counts PASS rows" {
  # Behavioural: a second status mix, through the same real writer. gates_total
  # must equal the listed rows, gates_passed must count PASS rows only.
  mkdir -p "$TEST_DIR/repo2"
  git -C "$TEST_DIR/repo2" init -q . || return 1
  git -C "$TEST_DIR/repo2" config user.email t@t
  git -C "$TEST_DIR/repo2" config user.name t
  date > "$TEST_DIR/repo2/README.md" && git -C "$TEST_DIR/repo2" add README.md && git -C "$TEST_DIR/repo2" commit -qm init --no-verify
  run node -e '
    const path = require("node:path"), fs = require("node:fs");
    const check = require(process.argv[1]);
    const repo = process.argv[2];
    const result = {
      exitCode: 0,
      gates: {
        "G-WALKTHROUGH": { status: "PASS" },
        "G-MOCK": { status: "PASS" },
        "G-UI": { status: "SKIP", failures: [] },
        "G-PREPUSH-SPRINT": { status: "WARN" },
        "G-MIRROR-HOOK": { status: "PASS" },
        "G-OUTPUT": { status: "PASS" },
      },
      results: {},
    };
    check.writeScenarioPrePushReport(result, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(JSON.stringify({
      passed: j.overall.gates_passed,
      total: j.overall.gates_total,
      verdict: j.overall.verdict,
    }));
  ' "$BATS_TEST_DIRNAME/../../src/npm-package/lib/check.js" "$TEST_DIR/repo2"
  [ "$status" -eq 0 ]
  [ "$output" = '{"passed":4,"total":6,"verdict":"PASS"}' ]
}
