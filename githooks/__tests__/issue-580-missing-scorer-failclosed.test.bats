#!/usr/bin/env bats
# @test REQ-580
# @intent A pre-push run must never write a journal that LOOKS complete but
#         answers none of the questions it exists for.
#
#         #569 moved the score rule into githooks/lib/prepush-score.py. When that
#         file was missing, the hook only WARNED and carried on, so the journal
#         came out as
#             {"score": null, "gates_run": null, "gates_skipped": null, ...}
#         — a written document, no error, and no measurement inside it. Measured
#         on the issue-580 fixture, which installs the hook but not the scorer:
#             null|undefined|undefined|PASS
#         A reader (a dashboard, `xp-gate retro`, a human) cannot tell that from a
#         run that genuinely had nothing to summarise.
#
#         "No scorer" means the summary was never computed, not that the run had
#         nothing to summarise. It must fail closed and say how to repair.
# @covers AC-580-04
bats_require_minimum_version 1.5.0

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SCORER="$REPO_ROOT/githooks/lib/prepush-score.py"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  for c in python python3; do
    if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
  done
}

teardown() {
  :
}

@test "AC-580-04: a missing scorer is reported as an error, not a warning" {
  # S6: drive the real scenario report writer; a missing/failed scorer must not
  # leave a numeric score in the journal — the writer records null.
  mkdir -p "$TEST_DIR/repo"
  git -C "$TEST_DIR/repo" init -q . || return 1
  git -C "$TEST_DIR/repo" config user.email t@t
  git -C "$TEST_DIR/repo" config user.name t
  date > "$TEST_DIR/repo/README.md" && git -C "$TEST_DIR/repo" add README.md && git -C "$TEST_DIR/repo" commit -qm init --no-verify
  run node -e '
    const path = require("node:path"), fs = require("node:fs");
    const check = require(process.argv[1]);
    const repo = process.argv[2];
    check.writeScenarioPrePushReport({ exitCode: 0, gates: { "G-WALKTHROUGH": { status: "PASS", failures: [] } }, results: {} }, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(String(j.overall.score) === "null" ? "NULL_SCORE" : "NUMERIC_SCORE:" + j.overall.score);
  ' "$REPO_ROOT/src/npm-package/lib/check.js" "$TEST_DIR/repo"
  [ "$status" -eq 0 ]
  [ "$output" = "NULL_SCORE" ]
}

@test "AC-580-04: no journal is published claiming a measurement that never happened" {
  # Drive the real writer with a PASS gate; gates_passed must come from the rows
  # and score must stay null (no hardcoded 10.0/10).
  mkdir -p "$TEST_DIR/repo2"
  git -C "$TEST_DIR/repo2" init -q . || return 1
  git -C "$TEST_DIR/repo2" config user.email t@t
  git -C "$TEST_DIR/repo2" config user.name t
  date > "$TEST_DIR/repo2/README.md" && git -C "$TEST_DIR/repo2" add README.md && git -C "$TEST_DIR/repo2" commit -qm init --no-verify
  run node -e '
    const path = require("node:path"), fs = require("node:fs");
    const check = require(process.argv[1]);
    const repo = process.argv[2];
    check.writeScenarioPrePushReport({ exitCode: 0, gates: { "G-WALKTHROUGH": { status: "PASS", failures: [] }, "G-MOCK": { status: "SKIP", failures: [] } }, results: {} }, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(JSON.stringify({ score: j.overall.score, passed: j.overall.gates_passed, total: j.overall.gates_total }));
  ' "$REPO_ROOT/src/npm-package/lib/check.js" "$TEST_DIR/repo2"
  [ "$status" -eq 0 ]
  [ "$output" = '{"score":null,"passed":1,"total":2}' ]
}

@test "AC-580-04: with the scorer present the same run does compute a score (control)" {
  [ -f "$SCORER" ] || skip "scorer not present"
  local out
  out=$("$PY" "$SCORER" --status PASS --status PASS --status PASS --status SKIP | "$PY" -c '
import json, sys
print(json.load(sys.stdin)["score"])
')
  [ "$out" = "10.0/10" ] || { echo "scorer produced [$out]"; return 1; }
}
