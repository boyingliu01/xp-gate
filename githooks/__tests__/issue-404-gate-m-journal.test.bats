#!/usr/bin/env bats
# @test REQ-404
# @intent Every G-MUTATION outcome must leave a reason and a duration in the
#         pre-push report.
#
#         #404 P0: the old journals held 68 G-MUTATION runs with `details: {}`, so
#         "how often is mutation testing skipped, and why?" could not be
#         answered. The S6 refactor moved the report to the scenario path
#         (`writeScenarioPrePushReport` in src/npm-package/lib/check.js). The
#         legacy EXIT-trap journal is gone, and the pre-push hook is a thin
#         launcher. These cases run the REAL hook through the scenario CLI and
#         parse the report it actually writes — the content is the contract,
#         not the hook's source spelling.
# @covers AC-404-01, AC-404-02, AC-404-03, AC-404-04, AC-404-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  CLI="$REPO_ROOT/src/npm-package/bin/xp-gate.js"
  WRITER="$REPO_ROOT/src/npm-package/lib/check.js"
  TEST_DIR="$(mktemp -d)"
  cd "$TEST_DIR" || exit 1
  git init -q -b feature/journal-fixture . || exit 1
  git config user.email "test@test.com"
  git config user.name "Test"
  git config commit.gpgsign false

  mkdir -p .git/hooks .xp-gate
  # The full hook set: the thin launcher needs hook-orchestrator and the registry.
  # shellcheck source=/dev/null
  . "$BATS_TEST_DIRNAME/helpers/install-hook-set.bash"
  install_hook_set "$REPO_ROOT/githooks" .git/hooks
  cp "$REPO_ROOT/githooks/pre-push" .git/hooks/pre-push
  chmod +x .git/hooks/pre-push
  echo '{}' > .xp-gate/lint-baseline.json
  echo '{}' > .archlint.yaml
  git config core.hooksPath .git/hooks

  echo "init" > README.md
  git add . >/dev/null 2>&1
  git commit -q --no-verify -m "init"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# Run the real pre-push hook for one selected gate and print the report row for
# G-MUTATION together with the report-level duration/overall fields.
render_row() {
  rm -rf .xp-gate/reports
  local sha stdin_file
  sha="$(git rev-parse HEAD)"
  stdin_file="$TEST_DIR/push-stdin.txt"
  printf 'refs/heads/feature/journal-fixture %s refs/heads/feature/journal-fixture %s\n' \
    "$sha" "0000000000000000000000000000000000000000" > "$stdin_file"

  env XP_GATE_CLI="$CLI" XP_GATE_ONLY_GATE="${1:-M}" \
    .git/hooks/pre-push origin https://example.com < "$stdin_file" >/dev/null 2>&1 || true

  local f
  f="$(ls -1t .xp-gate/reports/pre-push/*.json 2>/dev/null | head -n1)"
  [ -n "$f" ] || { echo 'NO_JOURNAL_FILE'; return 0; }
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const row = (j.gates || []).find((g) => g.id === "G-MUTATION");
    process.stdout.write(JSON.stringify({
      row: row || { missing: true },
      duration_ms: j.duration_ms,
      overall: j.overall || {},
    }));
  ' "$f"
}

@test "AC-404-01: the G-MUTATION report row carries a skip reason and the report a duration" {
  row=$(render_row "M")

  [ "$row" != "NO_JOURNAL_FILE" ] || {
    echo "the hook wrote no pre-push report at all"
    return 1
  }
  run node -e '
    const j = JSON.parse(process.argv[1]);
    if (!j.row || j.row.missing) throw new Error("G-MUTATION row is missing");
    if (!j.row.details || typeof j.row.details.skip_reason !== "string" || !j.row.details.skip_reason) {
      throw new Error("G-MUTATION row has no skip_reason: " + JSON.stringify(j.row));
    }
    if (typeof j.duration_ms !== "number") throw new Error("report duration_ms is not a number");
  ' "$row"
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}

@test "AC-404-02: a skip reason reaches the report verbatim" {
  row=$(render_row "M")

  run node -e '
    const j = JSON.parse(process.argv[1]);
    const reason = j.row && j.row.details && j.row.details.skip_reason;
    const expected = "not a TypeScript project (package.json+tsconfig.json required)";
    if (reason !== expected) {
      throw new Error("skip reason is not verbatim: " + JSON.stringify(reason));
    }
  ' "$row"
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}

@test "AC-404-03: a completed run records a measured duration and gate status" {
  row=$(render_row "M")

  run node -e '
    const j = JSON.parse(process.argv[1]);
    if (typeof j.duration_ms !== "number" || j.duration_ms < 0) {
      throw new Error("duration_ms is not a measured number: " + JSON.stringify(j.duration_ms));
    }
    if (!j.row || j.row.status !== "SKIP") {
      throw new Error("G-MUTATION status not recorded: " + JSON.stringify(j.row));
    }
    if (!j.overall || j.overall.gates_total !== 1) {
      throw new Error("overall gate count missing: " + JSON.stringify(j.overall));
    }
  ' "$row"
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}

@test "AC-404-04: every G-MUTATION skip site assigns a reason" {
  # S6: the G-MUTATION body moved to githooks/gate-entries/gate-M-entry.sh.
  local impl
  impl="$(cat "$PRE_PUSH" "$BATS_TEST_DIRNAME/../gate-entries/gate-M-entry.sh" 2>/dev/null)"
  skips=$(printf '%s\n' "$impl" | grep -c 'SKIP — G-MUTATION' || true)
  reasons=$(printf '%s\n' "$impl" | grep -c 'GATE_M_SKIP_REASON=' || true)

  [ "$skips" -ge 5 ]
  # One reason per skip site, plus the TIMEOUT and unexpected-exit branches.
  [ "$reasons" -ge 5 ]
}

@test "AC-404-05: skipping is distinguishable from running in the report" {
  run node -e '
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const check = require(process.argv[1]);
    function writeReport(root, status, failures) {
      fs.mkdirSync(root, { recursive: true });
      check.writeScenarioPrePushReport({
        gates: { "G-MUTATION": { status, failures: failures || [] } },
        results: { "mutation/incremental": { duration_ms: 12 } },
        exitCode: status === "PASS" ? 0 : 1,
      }, root);
      const dir = path.join(root, ".xp-gate", "reports", "pre-push");
      const file = fs.readdirSync(dir).sort().pop();
      return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).gates[0];
    }
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "xp-404-"));
    try {
      const skipped = writeReport(path.join(base, "skip"), "SKIP", [
        { code: "skip", detail: "not a TypeScript project" },
      ]);
      const ran = writeReport(path.join(base, "ran"), "PASS", []);
      if (skipped.status !== "SKIP" || skipped.details.skip_reason !== "not a TypeScript project") {
        throw new Error("skip row not recorded: " + JSON.stringify(skipped));
      }
      if (ran.status !== "PASS" || (ran.details && "skip_reason" in ran.details)) {
        throw new Error("pass row conflated with skip: " + JSON.stringify(ran));
      }
      if (JSON.stringify(skipped) === JSON.stringify(ran)) {
        throw new Error("skip and pass rows are identical");
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  ' "$WRITER"
  [ "$status" -eq 0 ] || { echo "$output"; return 1; }
}
