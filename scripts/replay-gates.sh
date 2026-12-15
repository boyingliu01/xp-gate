#!/usr/bin/env bash
#
# STATUS: verified 2026-12-16 against two commits whose verdicts are known
#   independently --
#     * 3fc45a4814  -> BLOCKED, and the ESLint findings it reports
#       (issue-968-argv-limit.test.ts:39 spawnE2big,
#        gate-3.ts:153 DEFAULT_LIZARD_ARGV_BUDGET) match CI's own log line for
#       line;
#     * 524880b5    -> PASS.
#   Read the invariants below before trusting a new result from it.
#
# THE ONE INVARIANT THAT MUST HOLD
#   While the pre-commit hook runs, HEAD is the LAST commit and the index is the
#   change about to land -- so `git diff --cached` IS this commit's content.
#   Every gate reads that staged set. Advancing HEAD to the target commit (a
#   previous revision did this, "so tests can see the change") empties
#   `git diff --cached`, every gate short-circuits on "No files changed", and
#   the run reports PASS for a commit with seven ESLint errors.
#
#   The ~20 test files that call `git rev-parse` / `git log` build their own
#   throwaway repositories; they do not read this checkout's HEAD, so leaving
#   HEAD at the parent costs nothing.
#
# Replay a range of commits through the gate chain AS IT EXISTED AT EACH COMMIT.
#
# WHAT THIS ANSWERS
#   "Which commits landed because a gate was not consulted, and what would that
#   gate have said?"  It is the tool for the question a push-only or CI-only
#   failure raises after the fact: a gate was inert for a period, so what did
#   nobody check?
#
# WHY EACH COMMIT RUNS ITS OWN GATE CODE
#   Judging an old commit with today's gates answers a different question ("would
#   today's gates block it?"). The question here is historical: the gate that
#   existed then, against the change that existed then. A commit that was fine
#   under its own gates but fails today's is a normal consequence of tightening;
#   a commit that failed its own gates is the one that escaped.
#
# HOW THE RECONSTRUCTION STAYS HONEST
#   `git archive` exports a commit's exact tree with no index or working-tree
#   state to carry over. A throwaway repo replays the PARENT as commit 1, then
#   stages the target commit's tree on top, so the staged change is exactly that
#   commit. Three self-checks decide whether a run is countable at all; a run
#   that fails one is reported UNVERIFIED, never as PASS or BLOCKED.
#
# WHY A THROWAWAY REPO AND NOT A WORKTREE
#   A `git worktree` shares its common directory with the repository it was cut
#   from, so `git config <key> <value>` inside it writes to the SHARED config.
#   This was measured the hard way on 2026-12-15: a replay harness living in a
#   worktree turned its own repository's gates off by running
#   `git config core.hooksPath /dev/null`. `git archive` cannot do that -- there
#   is no repository to reach.
#
# BUILD ARTEFACTS ARE REGENERATED, NOT COPIED
#   The package mirrors and plugins/dsh/lib are .gitignore'd outputs, so the
#   archive cannot carry them and Gate 12b / npm's prepack drift-check fail on
#   their absence. They are produced from the commit's OWN canonical tree by the
#   repository's own generator. Copying today's copies instead (an earlier
#   version of this script did) puts a different adapter beside a historical
#   canonical file and fails both checks for a reason unrelated to the commit.
#
# USAGE
#   bash scripts/replay-gates.sh --since 2026-12-09T14:00:32Z
#   bash scripts/replay-gates.sh --since 2026-12-09T14:00:32Z --limit 10
#   bash scripts/replay-gates.sh <sha> [<sha> ...]
#
# OUTPUT
#   A TSV to stdout (sha, date, time, rc, result, subject, reason) plus a
#   summary on stderr. Advisory: this is a diagnostic, so it always exits 0 --
#   a script that gates on it would turn "here is information" into "here is a
#   verdict".
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# A PER-PROCESS scratch root. Two replays running at once share the directory
# name otherwise, and each one's `rm -rf $SCRATCH/cur` deletes the other's
# checkout mid-run -- measured 2026-12-16: a background full run and a foreground
# single-commit re-run overlapped, and the single one reported "staging failed"
# for a commit that stages perfectly well. A PID suffix makes that impossible.
BASE_SCRATCH="${XP_GATE_REPLAY_SCRATCH:-${TMPDIR:-/tmp}/xp-gate-replay}"
SCRATCH="$BASE_SCRATCH/$$"
GATE_TIMEOUT="${XP_GATE_REPLAY_TIMEOUT:-900}"

log() { printf '%s\n' "$*" >&2; }

usage() {
  sed -n '3,45p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
}

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
SINCE=""
LIMIT=""
SHAS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --since) SINCE="${2:-}"; shift 2 ;;
    --limit) LIMIT="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    -*) log "unknown option: $1"; exit 2 ;;
    *) SHAS+=("$1"); shift ;;
  esac
done

if [ "${#SHAS[@]}" -eq 0 ]; then
  if [ -z "$SINCE" ]; then
    log "need --since <date> or at least one commit"
    exit 2
  fi
  # Newest first: a replay is usually aimed at the most recent escape.
  mapfile -t SHAS < <(git -C "$REPO_ROOT" log --format='%H' --since="$SINCE")
fi

if [ -n "$LIMIT" ]; then
  SHAS=("${SHAS[@]:0:$LIMIT}")
fi

if [ "${#SHAS[@]}" -eq 0 ]; then
  log "no commits selected"
  exit 0
fi

# ---------------------------------------------------------------------------
# One replay
# ---------------------------------------------------------------------------

# Materialise the commit's own canonical tree plus the build outputs it implies.
prepare_tree() {
  local sha="$1" repo="$2"
  git -C "$REPO_ROOT" archive "$sha" | tar -x -C "$repo" || return 1

  # plugins/dsh/lib is added AFTER the staged change is built (see replay_one):
  # sync-package-content refuses to run without it, but copying it earlier would
  # put a file no commit contains into the staged diff and break the
  # reconstruction check.

  # node_modules is required by several gates; symlinked, not copied.
  ln -s "$REPO_ROOT/node_modules" "$repo/node_modules" 2>/dev/null

  return 0
}

# Rebuild the commit's staged change on top of its parent.
stage_change() {
  local sha="$1" repo="$2" parent="$3"
  cd "$repo" || return 1
  git init -q -b replay-branch >/dev/null 2>&1 || return 1
  git config user.email replay@example.com
  git config user.name replay
  git config core.hooksPath /dev/null   # this throwaway repo only
  printf 'node_modules\n' >> .git/info/exclude

  if [ -n "$parent" ]; then
    # The parent tree must be laid down on a CLEAN directory. `prepare_tree`
    # already extracted the target commit, and `tar -x` overwrites but never
    # deletes, so a file the target ADDS would survive into the parent commit --
    # the staged diff then reads "M" where the commit says "A", and the replay
    # judges a tree that never existed. Measured: 3fc45a4814 and 7422f57f both
    # reported reconstruction mismatch for exactly this reason. The self-check
    # caught it, which is why they were UNVERIFIED rather than wrong.
    find . -mindepth 1 -maxdepth 1 -not -name .git -not -name node_modules -exec rm -rf {} + 2>/dev/null
    git -C "$REPO_ROOT" archive "$parent" | tar -x -C "$repo" || return 1
    git add -A -f . >/dev/null 2>&1
    git -c user.email=r@e.x -c user.name=replay commit -q -m parent --no-verify >/dev/null 2>&1
    ln -s "$REPO_ROOT/node_modules" "$repo/node_modules" 2>/dev/null
  fi

  git -C "$REPO_ROOT" archive "$sha" | tar -x -C "$repo" || return 1
  git add -A -f . >/dev/null 2>&1
}

# Self-check: the staged change must equal the commit's own change set.
reconstruction_matches() {
  local sha="$1" repo="$2" parent="$3"
  [ -n "$parent" ] || return 0
  local expected actual
  expected="$(git -C "$REPO_ROOT" diff-tree --no-commit-id --name-status -r "$sha" | sort | paste -sd'|')"
  actual="$(cd "$repo" && git diff --cached --name-status -r HEAD | sort | paste -sd'|')"
  if [ "$expected" != "$actual" ]; then
    log "  expected: ${expected:0:200}"
    log "  actual:   ${actual:0:200}"
    return 1
  fi
  return 0
}

replay_one() {
  local sha="$1"
  local repo="$SCRATCH/cur"
  local parent
  parent="$(git -C "$REPO_ROOT" rev-parse "$sha^" 2>/dev/null || echo "")"

  rm -rf "$repo"
  mkdir -p "$repo"

  prepare_tree "$sha" "$repo" || { echo "UNVERIFIED|export failed"; return; }
  stage_change "$sha" "$repo" "$parent" || { echo "UNVERIFIED|staging failed"; return; }

  # Self-check 1: something was extracted.
  local files
  files="$(cd "$repo" && git ls-files | wc -l)"
  if [ "$files" -lt 10 ]; then
    echo "UNVERIFIED|extracted only ${files} files"
    return
  fi

  # Self-check 1b: an EMPTY index is the worst possible state to run a gate on.
  # Every gate short-circuits on "no staged files" and reports PASS, so a
  # replay that loses the index produces a flawless green for a commit nothing
  # examined. Measured 2026-12-15: a `git rm --cached` in this script emptied it
  # and 3fc45a4814 -- a commit with 7 ESLint errors -- came back PASS.
  local staged
  staged="$(cd "$repo" && git diff --cached --name-only HEAD | wc -l)"
  if [ "$staged" -eq 0 ]; then
    echo "UNVERIFIED|staged change set is empty -- every gate would short-circuit to PASS"
    return
  fi

  # Self-check 2: the staged change equals the commit's change set.
  if ! reconstruction_matches "$sha" "$repo" "$parent"; then
    echo "UNVERIFIED|reconstruction mismatch"
    return
  fi

  # HEAD stays at the parent commit: that is what `git commit` looks like
  # WHILE the pre-commit hook runs -- HEAD = the last commit, index = the change
  # about to land, and therefore `git diff --cached` is exactly this commit's
  # content. Advancing HEAD here (which an earlier revision did, "so that tests
  # can see the change") makes `git diff --cached` empty, every gate short-
  # circuits on "No files changed", and the run reports PASS for a commit with
  # seven ESLint errors.
  #
  # The 20 test files that call `git rev-parse` / `git log` build their own
  # throwaway repositories; they do not read this checkout's HEAD.

  # Build outputs the gates and their tests need. They are restored AFTER the
  # staged change is fixed, so they cannot contaminate the diff -- but BEFORE
  # the mirrors are generated, because sync-package-content refuses to run
  # without src/npm-package/plugins/dsh/lib/index.js (its own
  # assertDshBundleEntry exits 1) and a failed sync leaves Gate 12b reporting
  # "no mirror" for every staged canonical file. Measured 2026-12-16: that is
  # what produced a dozen Gate-12b BLOCKED verdicts for commits whose mirrors
  # are in fact in sync.
  for dsh_artefact in plugins/dsh/lib src/npm-package/plugins/dsh/lib; do
    if [ -d "$REPO_ROOT/$dsh_artefact" ]; then
      mkdir -p "$repo/$dsh_artefact"
      cp -a "$REPO_ROOT/$dsh_artefact/." "$repo/$dsh_artefact/" 2>/dev/null
    fi
  done

  # The mirrors, generated from THIS commit's canonical tree. A failure here is
  # not fatal to the replay: Gate 12b will say so itself, which is a verdict
  # worth having.
  if [ -f "$repo/src/npm-package/scripts/sync-package-content.js" ]; then
    ( cd "$repo" && node src/npm-package/scripts/sync-package-content.js --fix >/dev/null 2>&1 ) || true
  fi

  # The lint baseline is a gitignore'd LOCAL STATE file: it records the lint
  # debt that already exists, so a gate blocks only on NEW findings. It is not
  # in any commit, so the archive cannot carry it, and Gate 1 then takes the
  # "no baseline" branch where EVERY warning is a new one -- blocking every
  # commit that touches a shell file. Measured 2026-12-16: 15 of the first 37
  # replays came back BLOCKED with "SHELLCHECK ERRORS detected" for that reason
  # alone.
  #
  # It is generated from THIS commit's own tree, which is the only value that
  # means anything for it: today's baseline would count TODAY's debt against a
  # commit that predates it.
  if [ -f "$repo/scripts/gen-lint-baseline.cjs" ]; then
    ( cd "$repo" && node scripts/gen-lint-baseline.cjs >/dev/null 2>&1 ) || true
  fi

  ( cd "$repo" && timeout "$GATE_TIMEOUT" bash githooks/pre-commit > "$SCRATCH/out.txt" 2>&1 )
  local rc=$?

  # Self-check 3: a verdict exists.
  if ! grep -qE 'Quality Report' "$SCRATCH/out.txt"; then
    echo "UNVERIFIED|gate chain produced no verdict"
    return
  fi

  # The reason is the LAST '❌' line: ESLint prints its JSON report (containing
  # '❌' inside message text, pipes and quotes) BEFORE the human summary line,
  # and taking the first match produced a "reason" that was a 100-char slice of
  # JSON full of tab/pipe characters -- which broke the TSV separator and made
  # the whole table unparseable.
  local reason
  reason="$(grep -E '❌' "$SCRATCH/out.txt" | tail -1 | sed 's/[[:space:]]\+/ /g' | tr '\t|' '  ' | cut -c1-100)"
  if [ "$rc" -eq 0 ]; then
    echo "PASS|"
  else
    echo "BLOCKED|${reason:-rc=${rc}}"
  fi
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
mkdir -p "$SCRATCH"
# The TSV is stdout and nothing else; every progress line goes to stderr. Pipe
# stdout to a file to get a machine-readable table:
#   bash scripts/replay-gates.sh --since <date> > replay.tsv
printf 'sha\tdate\ttime\trc\tresult\tsubject\treason\n'

total="${#SHAS[@]}"
n=0
pass=0
blocked=0
unverified=0

for sha in "${SHAS[@]}"; do
  n=$((n + 1))
  date="$(git -C "$REPO_ROOT" log -1 --format='%ad' --date=format:'%m-%d' "$sha" 2>/dev/null)"
  time="$(git -C "$REPO_ROOT" log -1 --format='%ad' --date=format:'%H:%M' "$sha" 2>/dev/null)"
  subject="$(git -C "$REPO_ROOT" log -1 --format='%s' "$sha" 2>/dev/null)"

  out="$(replay_one "$sha")"
  result="${out%%|*}"
  reason="${out#*|}"

  case "$result" in
    PASS) pass=$((pass + 1)) ;;
    BLOCKED) blocked=$((blocked + 1)) ;;
    *) result="UNVERIFIED"; unverified=$((unverified + 1)) ;;
  esac

  log "[$n/$total] $(printf '%-11s' "$result") ${date} ${time}"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$sha" "$date" "$time" "$result" "$result" "$subject" "$reason"
done

log ""
log "=== summary ==="
log "  PASS        ${pass}"
log "  BLOCKED     ${blocked}"
log "  UNVERIFIED  ${unverified}"
log ""
log "UNVERIFIED runs are NOT evidence either way: the reconstruction or the"
log "chain did not complete, so nothing was judged. Do not count them as clean."
exit 0
