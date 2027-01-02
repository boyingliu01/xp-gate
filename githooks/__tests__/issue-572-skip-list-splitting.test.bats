#!/usr/bin/env bats
# @test REQ-599
# @intent The closing banner exists to tell a reviewer which gates did NOT run
#         (#557). It built its list by replacing the real separator `|` with
#         " , " and then splitting on `,` — but `,` is ordinary prose. A skip
#         reason containing a comma was therefore torn into two lines, and the
#         second half was printed as if it were its own gate:
#
#             G-MIRROR-HOOK: script not found, parity NOT verified|...
#               - G-MIRROR-HOOK: script not found
#               - parity NOT verified        <-- a gate that does not exist
#
#         An invented gate sends a reader hunting for a check that was never
#         written, while the real entry loses the half of its meaning that said
#         what was verified. These cases pin that the banner splits on the
#         SEPARATOR and only the separator, so the number of printed entries
#         always equals the number of recorded skips (#572).
# @covers AC-599-06
bats_require_minimum_version 1.5.0

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"

setup() {
  PRE_PUSH="$BATS_TEST_DIRNAME/../pre-push"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
  cd "$TEST_DIR" || return 1
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

@test "AC-599-06: the scenario verdict writer is the skip-list renderer (anti-vacuity)" {
  # S6: the legacy closing banner is gone; the scenario path prints one verdict
  # row per gate, and a SKIP row carries its reason in parentheses. Drive the
  # real renderer (reportScenarioGateVerdicts) and assert its output.
  run node -e '
    const check = require(process.argv[1]);
    check.reportScenarioGateVerdicts("pre-push", {
      gates: {
        "G-PREPUSH-SPRINT": { status: "SKIP", failures: [{ detail: "script not found, parity NOT verified" }] },
        "G-WALKTHROUGH": { status: "PASS", failures: [] },
      },
    }, { getGateSkipDetail: () => "" });
  ' "$REPO_ROOT/src/npm-package/lib/check.js"
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'gate G-PREPUSH-SPRINT = SKIP (script not found, parity NOT verified)'
  echo "$output" | grep -q 'gate G-WALKTHROUGH = PASS'
}

@test "AC-599-06: a comma inside a skip reason does not become a second gate" {
  # S6: one verdict row per gate, reason verbatim; a comma inside the reason
  # cannot split into a second row. Count the emitted lines.
  run node -e '
    const check = require(process.argv[1]);
    check.reportScenarioGateVerdicts("pre-push", {
      gates: {
        "G-PREPUSH-SPRINT": { status: "SKIP", failures: [{ detail: "script not found, parity NOT verified|extra" }] },
        "G-WALKTHROUGH": { status: "PASS", failures: [] },
      },
    }, { getGateSkipDetail: () => "" });
  ' "$REPO_ROOT/src/npm-package/lib/check.js"
  [ "$status" -eq 0 ]
  [ "$(printf '%s\n' "$output" | grep -c '^\[xp-gate check --scenario pre-push\] gate ')" -eq 2 ]
  # No pipe-delimited skip list / comma-splitting renderer remains in the hook.
  if grep -q 'GATES_SKIPPED' "$PRE_PUSH"; then
    echo "pre-push still renders a comma-splitting skip list:"; return 1
  fi
}

@test "AC-599-06: the scenario report names a skip reason for every SKIP row" {
  # Drive the real report writer and assert every SKIP row has skip_reason.
  mkdir -p "$TEST_DIR/repo"
  git -C "$TEST_DIR/repo" init -q . || return 1
  git -C "$TEST_DIR/repo" config user.email t@t
  git -C "$TEST_DIR/repo" config user.name t
  date > "$TEST_DIR/repo/README.md" && git -C "$TEST_DIR/repo" add README.md && git -C "$TEST_DIR/repo" commit -qm init --no-verify
  run node -e '
    const path = require("node:path"), fs = require("node:fs");
    const check = require(process.argv[1]);
    const repo = process.argv[2];
    check.writeScenarioPrePushReport({
      exitCode: 0,
      gates: {
        "G-UI": { status: "SKIP", failures: [] },
        "G-MOCK": { status: "SKIP", failures: [{ detail: "module_not_found" }] },
        "G-WALKTHROUGH": { status: "PASS", failures: [] },
      },
      results: {},
    }, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const skips = j.gates.filter((g) => g.status === "SKIP");
    console.log(JSON.stringify({
      skipRows: skips.length,
      withReason: skips.filter((g) => typeof g.details.skip_reason === "string" && g.details.skip_reason.length > 0).length,
      mockReason: skips.find((g) => g.id === "G-MOCK").details.skip_reason,
    }));
  ' "$REPO_ROOT/src/npm-package/lib/check.js" "$TEST_DIR/repo"
  [ "$status" -eq 0 ]
  [ "$output" = '{"skipRows":2,"withReason":2,"mockReason":"module_not_found"}' ]
}
