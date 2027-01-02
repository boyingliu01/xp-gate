#!/usr/bin/env bats
# @test REQ-580
# @intent Every pre-push run writes a JSON journal to
#         `.xp-gate/reports/pre-push/<timestamp>.json` for `xp-gate audit` and
#         `xp-gate retro`. Each entry carries a per-gate `status` and a summary
#         `score`.
#
#         The score was:
#
#             'score': '10.0/10' if '$verdict' == 'PASS' else '0.0/10',
#
#         a restatement of the verdict, not a measurement. When every gate SKIPs
#         (docs-only push, no supported language, missing tools) the run reports
#         `0.0/10` — which reads as "every gate failed", a claim about the code
#         that was never tested. The honest reading is "nothing was measured".
#
#         Two distinct states were collapsed into one number:
#           - gates ran, some failed   -> a low score is TRUE and useful
#           - gates all skipped        -> there is no score; the journal must say so
#
#         A reader (dashboards, retros, a human skimming) cannot recover the
#         difference from `0.0/10`, which is why the fix is `None` rather than 0:
#         the field is absent/null and the reader is forced to consult `verdict`
#         and `gates_skipped`.
#
#         #597 rewrote the emitter: the Python body is now assembled with printf
#         into a temp script (a heredoc cannot be fed to python from the EXIT trap,
#         because the stdin loop upstream already consumed stdin). The old
#         extraction here relied on the source SPELLING — `awk '/^_ran = /,…'` —
#         so it broke the moment the emitter changed shape. It now runs the REAL
#         hook and reads the REAL journal, which is what the requirement says.
#
#         Pin: the score must be computed from gates that actually ran, and be
#         null when none did.
# @covers AC-580-01, AC-580-02, AC-580-03

# S6: the legacy pre-push report writer (write_pre_push_report + prepush-score.py)
# is gone; the scenario pre-push report fills `overall.score` as null (the score
# rule lives in githooks/lib/prepush-score.py). These cases exercise that scorer
# directly through its documented CLI, and pin that the scenario report never
# fabricates a score from the verdict.
run_score() {
  local statuses="$1" args=() s
  IFS=',' read -r -a parts <<< "$statuses"
  for s in "${parts[@]}"; do
    [ -n "$s" ] && args+=(--status "$s")
  done
  "$PY" "$SCORER" "${args[@]}" | "$PY" -c '
import json, sys
j = json.load(sys.stdin)
o = j.get("overall", j)
print("%s|%s|%s|%s" % (o.get("score"), o.get("gates_run"), o.get("gates_skipped"), o.get("score_scope")))
'
}

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SCORER="$REPO_ROOT/githooks/lib/prepush-score.py"
  for c in python python3; do
    if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
  done
  PRE_PUSH="$REPO_ROOT/githooks/pre-push"
  TEST_DIR="$BATS_TEST_TMPDIR/work"
  mkdir -p "$TEST_DIR"
}

@test "AC-580-01: an all-SKIP run has no score, not 0.0/10" {
  # Every gate skips: there is nothing to score.
  out=$(run_score "SKIP,SKIP,SKIP,SKIP")
  echo "$out"

  score="${out%%|*}"
  [ "$score" = "null" ] || [ "$score" = "None" ] || {
    echo "an all-SKIP run produced a score of [$score]; it must be null"
    echo "(0.0/10 reads as 'every gate failed', which was never measured)"
    return 1
  }
}

@test "AC-580-02: the score reflects gates that actually ran" {
  # Some gates pass -> the score is computed over the gates that RAN, so a run
  # where every executed gate passed scores 10.0/10, not 0.0 and not a fraction
  # diluted by the skips.
  #
  # #577 changed what "the gates that ran" may be summarised as: a score needs a
  # MAJORITY of the twelve gates behind it. This case therefore drives a majority
  # (the six G-MUTATION-family gates it can set, plus the unset ones staying SKIP puts
  # it exactly at the boundary -- so set seven), because four-of-twelve is
  # deliberately NOT scorable. The four-of-twelve shape is asserted separately in
  # the #577 suite; here the point is that a scorable run divides by what ran.
  out=$(run_score "PASS,PASS,PASS,PASS,PASS,PASS,PASS")
  echo "$out"

  [ "$out" != "NO_JOURNAL_FILE" ] || {
    echo "the hook wrote no journal — this case cannot judge the score"
    return 1
  }
  score="${out%%|*}"
  ran=$(printf '%s' "$out" | cut -d'|' -f2)
  echo "score=$score gates_run=$ran"
  [ "$ran" -ge 4 ] || {
    echo "expected at least 4 gates to be counted as run; got $ran"
    return 1
  }
  if [ "$score" = "null" ]; then
    # A majority is required (#577); below it there is deliberately no score.
    echo "this run had only $ran of 12 gates, below the majority a score requires"
    echo "the case needs a majority to assert the division; widen the injection"
    return 1
  fi
  [ "$score" = "10.0/10" ] || {
    echo "a run where every executed gate passed scored [$score], not 10.0/10"
    return 1
  }
}

@test "AC-580-02: a sub-majority run publishes no score, and says why" {
  # #577: half the gates running (or fewer) is not enough to summarise, so the
  # score is null AND the scope says why.
  out=$(run_score "PASS,SKIP")
  echo "$out"

  score="${out%%|*}"
  [ "$score" = "null" ] || [ "$score" = "None" ] || {
    echo "a 1-of-2 run produced a score of [$score]; a majority is required"
    return 1
  }
  case "$out" in
    *"too few"*) ;;
    *) echo "a null score must carry score_scope saying why, got: $out"; return 1 ;;
  esac
}

@test "AC-580-03: a real failure still scores low" {
  # The null-score fix must not make failures invisible: a mostly-passing run with
  # real failures must produce a real, low number.
  #
  # Same #577 constraint as above: a score needs a majority behind it, so this
  # drives seven gates with one passing and six failing. A four-gate run with
  # three failures has no score at all -- correct, and covered by the sub-majority
  # case, but it cannot demonstrate "failures score low".
  out=$(run_score "PASS,FAIL,FAIL,FAIL,FAIL,FAIL,FAIL")
  echo "$out"

  [ "$out" != "NO_JOURNAL_FILE" ] || {
    echo "the hook wrote no journal — this case cannot judge the score"
    return 1
  }
  score="${out%%|*}"
  echo "score=$score"
  case "$score" in
    null|undefined|None)
      echo "a run with real failures produced a null score; failures must be visible"
      return 1
      ;;
  esac
  # Whatever the exact format, it must be strictly below a perfect score.
  [ "$score" != "10.0/10" ] || {
    echo "a run with six failing gates scored 10.0/10"
    return 1
  }
}

@test "AC-580-01: the scenario pre-push report never fabricates a score from the verdict" {
  # S6: drive the real scenario report writer and assert the journal's overall
  # block: score must be null (never 10.0/10 or 0.0/10), verdict is PASS/BLOCKED
  # from the exit code, gates_passed counts PASS rows.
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
        "G-WALKTHROUGH": { status: "PASS", failures: [] },
        "G-MOCK": { status: "FAIL", failures: [{ detail: "x" }] },
      },
      results: {},
    }, repo);
    const dir = path.join(repo, ".xp-gate", "reports", "pre-push");
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    console.log(JSON.stringify({ score: j.overall.score, scope: j.overall.score_scope, verdict: j.overall.verdict }));
  ' "$BATS_TEST_DIRNAME/../../src/npm-package/lib/check.js" "$TEST_DIR/repo"
  [ "$status" -eq 0 ]
  [ "$output" = '{"score":null,"scope":null,"verdict":"PASS"}' ]
}
