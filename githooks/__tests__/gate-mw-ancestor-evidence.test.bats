#!/usr/bin/env bats

# Gate MW evidence identity — the commit must be HEAD or an ANCESTOR of it.
#
# Before this, the only accepted commit was the exact HEAD. Two consequences, both
# measured on 2026-11-26:
#
#   1. a review went stale the moment anything was committed after it, so a day of
#      work could not be pushed without re-reviewing everything;
#   2. a branch that had NEVER been pushed needed one review of its whole history.
#      The unpushed branch here had 223 files / 26713 changed lines; the review prompt
#      budget is 40 KB, so that is ~27 reviews minimum and the push was effectively
#      impossible. Batching was not merely awkward, it could not be done.
#
# Accepting an ANCESTOR is the correct rule, not a relaxation: the evidence names the
# commit the review saw, and that commit IS inside the pushed range.
#
# Test matrix:
#   - evidence for the exact HEAD                        → PASS
#   - evidence for HEAD~1 (an ancestor)                  → PASS
#   - evidence for a commit that is neither              → BLOCK
#   - evidence for a different branch                    → BLOCK

SOURCE_GITHOOKS="${XP_GATE_GITHOOKS:-$(cd "$BATS_TEST_DIRNAME/.." && pwd)}"
VALIDATOR="$SOURCE_GITHOOKS/lib/validate-code-walkthrough.cjs"

# The seats are READ from the repository's .delphi-config.json (seeded as
# <requested> / <resolved> pairs below), so this stays a test of the COMMIT rule.
# Hardcoding them made the failure look like a rule violation when the real cause was
# a changed seat -- measured, when the technical seat moved from g-glm-5.3.
seat_models() {
  node -e '
    const fs = require("fs"), os = require("os"), path = require("path");
    const p = path.join(os.homedir(), ".config", "xp-gate", ".delphi-config.json");
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    const prof = d.profiles[d.active_profile];
    for (const role of ["architecture", "technical", "feasibility"]) {
      const e = prof.experts[role];
      console.log(role + "=" + (e && e.model ? e.model : ""));
    }
  ' 2>/dev/null
}

# Seed an isolated HOME with the seats this file declares.
#
# The validator reads .delphi-config.json from <project> or <HOME>/.config/xp-gate,
# and it FAILS CLOSED when neither exists. Reading the developer's real HOME made
# the whole file green locally and red on CI, where no such file exists:
#
#   Invalid code walkthrough evidence: no .delphi-config.json found, so the
#   reviewer seats cannot be verified. Looked in: /tmp/.../.delphi-config.json,
#   /home/runner/.config/xp-gate/.delphi-config.json.
#
# The fixture now owns the HOME it is graded against, so the seats are whatever
# this file says they are -- on any machine.

setup() {
  export TEST_DIR="$(mktemp -d)"
  # Isolated HOME: the validator's seat lookup must not see this machine's config.
  export HOME="$TEST_DIR/home"
  export USERPROFILE="$TEST_DIR/home"
  unset XDG_CONFIG_HOME
  mkdir -p "$HOME/.config/xp-gate"
  cat > "$HOME/.config/xp-gate/.delphi-config.json" << 'CFG'
{
  "active_profile": "fixture",
  "profiles": {
    "fixture": {
      "experts": {
        "architecture": { "provider": "fixture", "model": "fixture-arch" },
        "technical": { "provider": "fixture", "model": "fixture-tech" },
        "feasibility": { "provider": "fixture", "model": "fixture-feas" }
      }
    }
  }
}
CFG
  cd "$TEST_DIR" || exit 1
  # A PROJECT-level config as well as the HOME one (#924).
  #
  # The validator prefers <project>/.delphi-config.json and only falls back to
  # $HOME/.config/xp-gate. Writing just the HOME copy left this file depending on
  # $HOME surviving into the validator's process -- which it does locally and did
  # not on CI, where every case here failed with
  #
  #     Looked in: /tmp/tmp.XXX/.delphi-config.json
  #
  # and no fallback path at all. A fixture that needs no machine state is the only
  # version that means the same thing in both places.
  cp "$HOME/.config/xp-gate/.delphi-config.json" "$TEST_DIR/.delphi-config.json"
  git init -q -b work .
  # A throwaway repository: the machine's GLOBAL hooks must not run here, or the
  # fixture commits are gated by the project's own pre-commit chain.
  git config user.email t@example.com
  git config user.name t
  printf 'a\n' > a.txt && git add a.txt && git commit -qm one --no-verify
  printf 'b\n' > b.txt && git add b.txt && git commit -qm two --no-verify
  local line role model
  while IFS= read -r line; do
    role="${line%%=*}"; model="${line#*=}"
    case "$role" in
      architecture) export SEAT_ARCH_MODEL="$model" ;;
      technical)    export SEAT_TECH_MODEL="$model" ;;
      feasibility)  export SEAT_FEAS_MODEL="$model" ;;
    esac
  done <<< "$(seat_models)"
  # resolved_model only has to be DISTINCT across seats and stable per run.
  export SEAT_ARCH_RESOLVED="resolved-architecture"
  export SEAT_TECH_RESOLVED="resolved-technical"
  export SEAT_FEAS_RESOLVED="resolved-feasibility"
  export HEAD_SHA="$(git rev-parse HEAD)"
  export PARENT_SHA="$(git rev-parse HEAD~1)"
  export BRANCH="$(git rev-parse --abbrev-ref HEAD)"
}

teardown() {
  cd /
  rm -rf "$TEST_DIR"
}

# write_evidence <file> <commit> <branch> [reviewed-paths-json]
write_evidence() {
  local file="$1" commit="$2" branch="$3" reviewed="${4:-null}"
  local now expires
  # Stamped in the PAST: the validator compares against a `now` it reads itself, and a
  # timestamp taken moments later made it fail as "in the future" (intermittent).
  #
  # ONE epoch base for both timestamps. Two separate `date` calls straddle a
  # second tick about 1 time in 1000: the first prints second S, the second
  # prints S+1 after the hour shift, and the validator's
  # `expires - timestamp === 3600` throws "expires must be exactly one hour
  # after timestamp" -- observed on CI (run 50115292698, 2026-12-17) while
  # the same file is green locally. The sibling suites
  # (gate-cjs-source-detection, gate-m2-threshold) already derive both from
  # `date -u +%s`; this file was the last one still calling `date` twice.
  local base_epoch
  base_epoch="$(date -u +%s)"
  now="$(date -u -d "@$((base_epoch - 300))" +%Y-%m-%dT%H:%M:%SZ)"
  expires="$(date -u -d "@$((base_epoch - 300 + 3600))" +%Y-%m-%dT%H:%M:%SZ)"
  cat > "$file" <<JSON
{
  "verdict": "APPROVED",
  "mode": "code-walkthrough",
  "timestamp": "${now}",
  "expires": "${expires}",
  "rounds_used": 1,
  "consensus_ratio": 0.9,
  "channel": "external",
  "fallback_reason": "bats fixture",
  "findings_addressed": ["fixture"],
  "commit": "${commit}",
  "branch": "${branch}",
  "reviewed_paths": ${reviewed},
  "experts": [
    {"role": "architecture", "verdict": "APPROVED", "confidence": 8,
     "result_type": "delphi_expert_result",
     "requested_model": "${SEAT_ARCH_MODEL}", "resolved_model": "${SEAT_ARCH_RESOLVED}",
     "channel": "external"},
    {"role": "technical", "verdict": "APPROVED", "confidence": 8,
     "result_type": "delphi_expert_result",
     "requested_model": "${SEAT_TECH_MODEL}", "resolved_model": "${SEAT_TECH_RESOLVED}",
     "channel": "external"},
    {"role": "feasibility", "verdict": "APPROVED", "confidence": 8,
     "result_type": "delphi_expert_result",
     "requested_model": "${SEAT_FEAS_MODEL}", "resolved_model": "${SEAT_FEAS_RESOLVED}",
     "channel": "external"}
  ]
}
JSON
}

@test "evidence for the exact HEAD is accepted" {
  write_evidence ev.json "$HEAD_SHA" "$BRANCH"
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -eq 0 ] || { echo "OUTPUT: $output" >&2; false; }
}

@test "evidence for an ANCESTOR of HEAD is accepted" {
  # The reviewed commit is inside the pushed range: the review did see this code, and
  # `reviewed_paths` says it also saw what changed since.
  write_evidence ev.json "$PARENT_SHA" "$BRANCH" '["b.txt"]' 
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -eq 0 ] || { echo "OUTPUT: $output" >&2; false; }
}

@test "evidence for a commit that is neither HEAD nor an ancestor is BLOCKED" {
  # Without this case the rule degenerates into "any commit passes" -- the two PASS
  # cases above would both be satisfied by accepting everything.
  #
  # The commit must EXIST: a made-up hash fails earlier, when the diff for the coverage
  # check cannot be computed, which is a different (also correct) block. A real commit on
  # a detached side branch exercises the ancestor rule itself.
  local side
  side="$(git rev-parse HEAD)"
  git checkout -q --detach
  git checkout -q -B side-branch
  printf 'side\n' > side.txt
  git add side.txt
  git commit -qm side --no-verify
  local side_sha
  side_sha="$(git rev-parse HEAD)"
  git checkout -q "$side"
  git branch -q -D side-branch

  write_evidence ev.json "$side_sha" "$BRANCH"
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -ne 0 ]
  [[ "$output" == *"commit does not match HEAD"* ]]
}

@test "evidence for a foreign branch is still BLOCKED" {
  write_evidence ev.json "$HEAD_SHA" "some-other-branch"
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -ne 0 ]
  [[ "$output" == *"branch does not match"* ]]
}

@test "an ancestor whose review did NOT cover the new work is BLOCKED" {
  # THE HOLE THIS CLOSES: evidence approved at an old commit says nothing about the
  # commits stacked on top of it. Accepting the ancestor without checking coverage let a
  # stale approval carry arbitrary unreviewed code into the push (three reviewers, one
  # round, same finding).
  write_evidence ev.json "$PARENT_SHA" "$BRANCH" '["something-else.txt"]' 
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -ne 0 ]
  [[ "$output" == *"did not cover"* ]]
}

@test "an ancestor with no reviewed_paths at all is BLOCKED" {
  # "No record" must not read as "covered everything".
  write_evidence ev.json "$PARENT_SHA" "$BRANCH" 'null'
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -ne 0 ]
  [[ "$output" == *"reviewed_paths must be an array"* ]]
}

@test "the exact HEAD does not require reviewed_paths" {
  # Nothing changed between the reviewed commit and HEAD, so there is no gap to cover.
  write_evidence ev.json "$HEAD_SHA" "$BRANCH" 'null'
  run node "$VALIDATOR" ev.json "$HEAD_SHA" "$BRANCH" "$(date -u -d '+30 minutes' +%Y-%m-%dT%H:%M:%SZ)" "$TEST_DIR"
  [ "$status" -eq 0 ]
}
