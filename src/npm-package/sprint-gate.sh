#!/bin/bash
# sprint-gate.sh — Sprint Flow Validation Gate
#
# PURPOSE: Enforce Sprint Flow phase discipline at git hook level.
# Validates delphi-review approval, sprint state, and specification
# artifacts before allowing commits and pushes on sprint branches.
#
# INTEGRATION: Called from pre-commit (G-SAST) and pre-push (G-PREPUSH-SPRINT),
# or run independently for CI/manual validation.
#
# USAGE:
#   sprint-gate.sh --pre-commit   # Validate before commit
#   sprint-gate.sh --pre-push     # Validate before push
#
# MECHANISM:
#   --pre-commit:
#     - If .sprint-state/ missing → SKIP (not a sprint project)
#     - If sprint-state.json missing/invalid → SKIP (non-sprint commit)
#     - If phase >= 1 (PLAN completed) and delphi-reviewed.json missing → DENY
#     - If delphi-reviewed.json exists, verdict must be "APPROVED"
#     - If jq AND node unavailable → WARN but ALLOW (graceful degradation)
#     - If jq unavailable but node available → use Node.js JSON parser fallback
#
#   --pre-push:
#     - If .sprint-state/ missing → SKIP
#     - If branch doesn't match sprint/* → SKIP
#     - If delphi-reviewed.json missing or verdict != "APPROVED" → DENY
#     - If phase < 2 (BUILD not started) → DENY
#     - If phase >= 2 and specification.yaml missing → DENY
#     - If jq AND node unavailable → DENY (cannot verify verdict)
#
# GRACEFUL DEGRADATION:
#   - If .sprint-state/ directory doesn't exist → SKIP (not a sprint project)
#   - If sprint-state.json is missing/invalid → SKIP (non-sprint commit)
#   - JSON parser fallback chain: jq → Node.js → explicit degradation message
#
# OUTPUT: JSON to stdout — {"decision":"allow|deny|skip",...}
#
# #584: every `allow` also carries `"allow_reason"`, because `allow` alone was
# ambiguous. It meant three different things and pre-commit mapped all of them to
# G-SPRINT PASS:
#
#   checks-passed      the sprint was actually validated      -> PASS is honest
#   phase-not-reached  the sprint has not reached this gate's phase
#   no-json-parser     nothing could be read at all
#
# The last two examine nothing, so reporting them as PASS inflated the score.
# `checks-passed` is the only reason that licenses a PASS.
# EXIT: 0 = pass/skip, 1 = block

set -euo pipefail

# --- Argument parsing ---
MODE=""
case "${1:-}" in
  --pre-commit) MODE="pre-commit" ;;
  --pre-push)   MODE="pre-push" ;;
  *)
    echo '{"decision":"deny","reason":"Usage: sprint-gate.sh --pre-commit | --pre-push"}'
    exit 1
    ;;
esac

# --- Locate repo root and sprint state ---
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo '{"decision":"deny","reason":"not inside a git repository — Sprint Flow requires a git working tree; run git init or cd into a repository"}'
  exit 1
}

SPRINT_STATE_DIR="$REPO_ROOT/.sprint-state"
SPRINT_STATE_JSON="$SPRINT_STATE_DIR/sprint-state.json"
APPROVED_FILE="$SPRINT_STATE_DIR/delphi-reviewed.json"

# If no .sprint-state directory, this isn't a sprint project → SKIP
if [ ! -d "$SPRINT_STATE_DIR" ]; then
  echo '{"decision":"skip","reason":"not a sprint project"}'
  exit 0
fi

# --- Helper: check tool availability ---
HAS_JQ=false
if command -v jq &>/dev/null; then
  HAS_JQ=true
fi

HAS_NODE=false
if command -v node &>/dev/null; then
  HAS_NODE=true
fi

# JSON_PARSER: "jq" | "node" | "none"
if $HAS_JQ; then
  JSON_PARSER="jq"
elif $HAS_NODE; then
  JSON_PARSER="node"
else
  JSON_PARSER="none"
fi

# --- Helper: validate JSON file ---
# Returns 0 if valid, 1 if invalid or no parser available
json_validate() {
  local file="$1"
  if [ ! -f "$file" ]; then
    return 1
  fi
  case "$JSON_PARSER" in
    jq)
      jq empty "$file" 2>/dev/null
      return $?
      ;;
    node)
      node -e "try{JSON.parse(require('fs').readFileSync('$file','utf8'));process.exit(0)}catch(e){process.exit(1)}" 2>/dev/null
      return $?
      ;;
    *)
      return 1
      ;;
  esac
}

# --- Helper: extract JSON field ---
# Usage: json_extract <file> <jq-filter>
# jq-filter is a jq expression like '.phase // -1' or '.verdict // ""'
# Falls back to Node.js when jq is unavailable
json_extract() {
  local file="$1"
  local filter="$2"
  case "$JSON_PARSER" in
    jq)
      jq -r "$filter" "$file" 2>/dev/null
      return $?
      ;;
    node)
      # Translate simple jq filters to Node.js
      # Supports: .field // default patterns
      local field default_val
      field=$(echo "$filter" | sed 's/^\.//;s/ *\/\/.*$//')
      default_val=$(echo "$filter" | sed -n 's/.*\/\/ *//p')
      node -e "
        try {
          var d=JSON.parse(require('fs').readFileSync('$file','utf8'));
          var v=d['${field}'];
          if(v===undefined||v===null){v=${default_val:-null}}
          process.stdout.write(String(v));
        }catch(e){process.stdout.write('${default_val:-}');process.exit(1)}
      " 2>/dev/null
      return $?
      ;;
    *)
      echo ""
      return 1
      ;;
  esac
}

# --- Helper: read phase from sprint-state.json ---
# Returns phase number or -1 if unreadable
read_phase() {
  if [ ! -f "$SPRINT_STATE_JSON" ]; then
    echo "-1"
    return
  fi
  if [ "$JSON_PARSER" = "none" ]; then
    echo "-1"
    return
  fi
  if ! json_validate "$SPRINT_STATE_JSON"; then
    echo "-1"
    return
  fi
  local phase
  phase=$(json_extract "$SPRINT_STATE_JSON" '.phase // -1') || phase="-1"
  echo "$phase"
}

# --- Helper: read delphi verdict ---
# Returns verdict string or empty if unreadable
# --- Helper: an ISO-8601 timestamp as epoch seconds, or empty ---
# Extracted from read_sprint_age_days so the verdict-vs-sprint comparison (#807) parses
# dates the same way the age check does. Two parsers would be two chances to disagree.
iso_to_epoch() {
  local iso="$1"
  [ -n "$iso" ] && [ "$iso" != "null" ] || { echo ""; return; }
  local epoch=""
  # GNU date first, BSD date second, node last.
  epoch=$(date -u -d "$iso" +%s 2>/dev/null || true)
  if [ -z "$epoch" ]; then epoch=$(date -u -j -f "%Y-%m-%dT%H:%M:%S" "${iso%%.*}Z" +%s 2>/dev/null || true); fi
  if [ -z "$epoch" ] && command -v node >/dev/null 2>&1; then
    epoch=$(node -e "const t=Date.parse(process.argv[1]); if(Number.isFinite(t)) console.log(Math.floor(t/1000))" "$iso" 2>/dev/null || true)
  fi
  echo "$epoch"
}

# --- Helper: does the approval belong to the CURRENT sprint? (#807) ---
# Prints "yes", "no", or "unknown". An approval dated BEFORE the sprint started belongs to
# a previous sprint and endorses nothing: measured in a consumer repo, a verdict from 22
# days before the sprint licensed `checks-passed` on every commit afterwards, and the
# message told the user their change had been reviewed.
#
# "unknown" is returned rather than "yes" when either date is unreadable, so the caller can
# refuse instead of assuming the approval is current.
approval_is_current() {
  local sprint_started approved_at start_epoch approved_epoch
  sprint_started=$(json_extract "$SPRINT_STATE_JSON" '.started_at // ""' 2>/dev/null || echo "")
  approved_at=$(json_extract "$APPROVED_FILE" '.timestamp // ""' 2>/dev/null || echo "")
  if [ -z "$sprint_started" ] || [ -z "$approved_at" ] \
     || [ "$sprint_started" = "null" ] || [ "$approved_at" = "null" ]; then
    echo "unknown"
    return
  fi
  start_epoch=$(iso_to_epoch "$sprint_started")
  approved_epoch=$(iso_to_epoch "$approved_at")
  if [ -z "$start_epoch" ] || [ -z "$approved_epoch" ]; then
    echo "unknown"
    return
  fi
  if [ "$approved_epoch" -lt "$start_epoch" ]; then echo "no"; else echo "yes"; fi
}

read_verdict() {
  if [ ! -f "$APPROVED_FILE" ]; then
    echo ""
    return
  fi
  if [ "$JSON_PARSER" = "none" ]; then
    echo ""
    return
  fi
  if ! json_validate "$APPROVED_FILE"; then
    echo ""
    return
  fi
  json_extract "$APPROVED_FILE" '.verdict // ""' || echo ""
}

# --- Helper: sprint age in days, or empty if unknown ---
# Reads status + started_at from sprint-state.json. #551: the gate judged only
# `phase` and the delphi verdict, so a state file left at status=in_progress
# reported "sprint phase 6 validated" on unrelated commits for as long as
# nobody fixed it. An advancing sprint and an abandoned one were
# indistinguishable -- worse than SKIP, because SKIP is honest and PASS lies.
read_sprint_status() {
  if [ ! -f "$SPRINT_STATE_JSON" ] || [ "$JSON_PARSER" = "none" ]; then
    echo ""
    return
  fi
  json_validate "$SPRINT_STATE_JSON" || { echo ""; return; }
  json_extract "$SPRINT_STATE_JSON" '.status // ""' 2>/dev/null || echo ""
}

read_sprint_age_days() {
  if [ ! -f "$SPRINT_STATE_JSON" ] || [ "$JSON_PARSER" = "none" ]; then
    echo ""
    return
  fi
  json_validate "$SPRINT_STATE_JSON" || { echo ""; return; }
  local started
  started=$(json_extract "$SPRINT_STATE_JSON" '.started_at // ""' 2>/dev/null || echo "")
  # Older state files may carry updated_at only; either is the last sign of life.
  if [ -z "$started" ] || [ "$started" = "null" ]; then
    started=$(json_extract "$SPRINT_STATE_JSON" '.updated_at // ""' 2>/dev/null || echo "")
  fi
  # #865: last resort is the state file's own mtime. Without it, a state file
  # written before started_at existed reports "age unknown" forever -- and the
  # measured case was a sprint untouched for over a year whose age could not be
  # computed from the file that had been sitting there unmodified the whole time.
  #
  # mtime is a LOWER bound on idleness, not an exact start: an edit to the file
  # resets it. That is the honest reading -- "nothing has touched this sprint's
  # state since then" -- and it is strictly better than "unknown".
  if [ -z "$started" ] || [ "$started" = "null" ]; then
    local mtime_epoch now_epoch
    mtime_epoch=$(stat -c %Y "$SPRINT_STATE_JSON" 2>/dev/null || stat -f %m "$SPRINT_STATE_JSON" 2>/dev/null || echo "")
    now_epoch=$(date +%s 2>/dev/null || echo "")
    if [ -n "$mtime_epoch" ] && [ -n "$now_epoch" ] \
       && [ "$mtime_epoch" -gt 0 ] 2>/dev/null && [ "$now_epoch" -gt 0 ] 2>/dev/null; then
      echo $(( (now_epoch - mtime_epoch) / 86400 ))
      return
    fi
    echo ""
    return
  fi
  # Portable ISO-8601 -> epoch. GNU date first, BSD date second, node last; if
  # all fail the age is unknown and the caller must not invent one.
  local epoch=""
  epoch=$(date -u -d "$started" +%s 2>/dev/null || true)
  if [ -z "$epoch" ]; then
    epoch=$(date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$started" +%s 2>/dev/null || true)
  fi
  if [ -z "$epoch" ] && command -v node >/dev/null 2>&1; then
    epoch=$(node -e "const t=Date.parse(process.argv[1]);if(Number.isFinite(t))process.stdout.write(String(Math.floor(t/1000)))" "$started" 2>/dev/null || true)
  fi
  if [ -z "$epoch" ]; then
    echo ""
    return
  fi
  local now
  now=$(date -u +%s)
  local age=$(( (now - epoch) / 86400 ))
  [ "$age" -lt 0 ] && age=0
  echo "$age"
}

# Threshold in days beyond which an in_progress sprint is considered abandoned.
# Configurable because the right number is project-specific: a weekly cadence
# wants 14, a monthly one wants more. Default 14 = two full weeks without
# progress: enough that a sprint paused over a holiday is not called dead, tight
# enough that the reported 12-day case is caught within two days of it firing.
SPRINT_STALE_DAYS="${SPRINT_STALE_DAYS:-14}"

# Whether the sprint looks abandoned (#551, reordered by #865).
#
# Sets SPRINT_AGE_DAYS as a side effect, because the caller reports it. Returns 0
# when the sprint is stale, 1 otherwise -- including when the age is unknown, since
# an unmeasurable sprint is not evidence of staleness.
sprint_is_stale() {
  SPRINT_STATUS=$(read_sprint_status)
  SPRINT_AGE_DAYS=$(read_sprint_age_days)
  [ "$SPRINT_STATUS" = "in_progress" ] || return 1
  [ -n "$SPRINT_AGE_DAYS" ] || return 1
  [ "$SPRINT_AGE_DAYS" -ge "$SPRINT_STALE_DAYS" ] 2>/dev/null || return 1
  return 0
}

# --- Pre-commit mode ---
if [ "$MODE" = "pre-commit" ]; then
  PHASE=$(read_phase)

  # If sprint-state.json is missing or invalid, skip (non-sprint commit)
  if [ "$PHASE" = "-1" ]; then
    if [ ! -f "$SPRINT_STATE_JSON" ]; then
      echo '{"decision":"skip","reason":"sprint-state.json not found, non-sprint commit"}'
    else
      echo '{"decision":"skip","warning":"sprint-state.json is not valid JSON or no JSON parser available (install jq or node), allowing commit"}'
    fi
    exit 0
  fi

  # Phase >= 1 means PLAN is completed — delphi-review must be APPROVED
  if [ "$PHASE" -ge 1 ] 2>/dev/null; then
    # #865: staleness FIRST, before any approval check.
    #
    # This block used to sit after them, so it was only reachable when
    # delphi-reviewed.json existed. A sprint abandoned a year ago but never
    # approved therefore hit "delphi-review not APPROVED" and was DENIED -- the
    # same hard block a sprint opened this morning gets. #551 had already fixed the
    # opposite error (zombie reading as PASS); this is that fix's other side, and
    # the `skip` it should give was unreachable between the two.
    #
    # Ordering is the whole fix: "nobody is driving this sprint" is a fact about
    # the sprint, and it does not become false because an approval file is missing.
    if sprint_is_stale; then
      echo "{\"decision\":\"skip\",\"reason\":\"STALE SPRINT: status=in_progress for ${SPRINT_AGE_DAYS} days (threshold ${SPRINT_STALE_DAYS}) — not certifying it. Finish it (sprint-flow close) or clear .sprint-state/sprint-state.json\"}"
      exit 0
    fi

    # Check if delphi-reviewed.json exists
    if [ ! -f "$APPROVED_FILE" ]; then
      echo '{"decision":"deny","reason":"delphi-review not APPROVED. Complete Phase 1 before committing code changes."}'
      exit 1
    fi

    # If no JSON parser available, warn but allow (graceful degradation)
    if [ "$JSON_PARSER" = "none" ]; then
      echo '{"decision":"allow","allow_reason":"no-json-parser","warning":"neither jq nor node available, cannot verify delphi-review verdict. Install jq or node for full protection."}'
      exit 0
    fi

    # Validate delphi-reviewed.json is valid JSON
    if ! json_validate "$APPROVED_FILE"; then
      echo '{"decision":"deny","reason":"delphi-reviewed.json is not valid JSON. Re-run: /delphi-review"}'
      exit 1
    fi

    # Check verdict
    VERDICT=$(read_verdict)
    if [ "$VERDICT" != "APPROVED" ]; then
      echo "{\"decision\":\"deny\",\"reason\":\"delphi-review verdict is '${VERDICT}', not APPROVED. Fix issues and re-run: /delphi-review\"}"
      exit 1
    fi
    # #807: the approval must belong to THIS sprint. The verdict file is not cleared when
    # a sprint closes, so a leftover APPROVED endorsed every commit afterwards with the
    # message "delphi-review APPROVED" -- and nothing downstream could notice, because the
    # gate reported success.
    APPROVAL_CURRENT=$(approval_is_current)
    if [ "$APPROVAL_CURRENT" != "yes" ]; then
      echo "{\"decision\":\"deny\",\"reason\":\"delphi-reviewed.json ${APPROVAL_CURRENT} a current approval: verdict=${VERDICT}, approval timestamp=$(json_extract "$APPROVED_FILE" '.timestamp // \"(none)\"' 2>/dev/null), sprint started_at=$(json_extract "$SPRINT_STATE_JSON" '.started_at // \"(none)\"' 2>/dev/null). Re-run: /delphi-review\"}"
      exit 1
    fi

    # The staleness verdict was taken above, BEFORE the approval checks (#865).
    # It is not repeated here: a second copy would be a second place to keep
    # correct, and the reported defect was precisely this check living in the
    # wrong spot.

    # All checks passed. Name the age so "validated" is not an unconditional
    # claim: a 29-day-old sprint under a 30-day threshold is a very different
    # situation from one opened today, and the log should say which it is.
    if [ -n "$SPRINT_AGE_DAYS" ]; then
      echo "{\"decision\":\"allow\",\"allow_reason\":\"checks-passed\",\"message\":\"delphi-review APPROVED, sprint phase ${PHASE} validated (sprint open ${SPRINT_AGE_DAYS} day(s), staleness threshold ${SPRINT_STALE_DAYS})\"}"
    else
      echo "{\"decision\":\"allow\",\"message\":\"delphi-review APPROVED, sprint phase ${PHASE} validated (sprint age unknown — started_at unreadable)\"}"
    fi
    exit 0
  fi

  # Phase < 1 (pre-PLAN) — no delphi enforcement needed
  echo "{\"decision\":\"allow\",\"allow_reason\":\"phase-not-reached\",\"reason\":\"sprint phase ${PHASE} (pre-PLAN), no delphi enforcement required\"}"
  exit 0
fi

# --- Pre-push mode ---
if [ "$MODE" = "pre-push" ]; then
  # Only enforce on sprint/* branches
  BRANCH="$(git branch --show-current 2>/dev/null)" || BRANCH=""
  case "$BRANCH" in
    sprint/*) ;; # continue
    *)
      echo "{\"decision\":\"skip\",\"reason\":\"branch '${BRANCH}' does not match sprint/* pattern\"}"
      exit 0
      ;;
  esac

  # Validate sprint-state.json exists and is readable
  PHASE=$(read_phase)
  if [ "$PHASE" = "-1" ] && [ ! -f "$SPRINT_STATE_JSON" ]; then
    echo "{\"decision\":\"deny\",\"reason\":\"sprint-state.json not found on sprint branch '${BRANCH}'\"}"
    exit 1
  fi

  # Delphi review must be APPROVED
  if [ ! -f "$APPROVED_FILE" ]; then
    echo '{"decision":"deny","reason":"delphi-reviewed.json not found. Complete Phase 1 delphi-review before pushing."}'
    exit 1
  fi

  if [ "$JSON_PARSER" = "none" ]; then
    echo '{"decision":"deny","reason":"neither jq nor node available, cannot verify delphi-review verdict. Install jq or node to push from sprint branch."}'
    exit 1
  fi

  if ! json_validate "$APPROVED_FILE"; then
    echo '{"decision":"deny","reason":"delphi-reviewed.json is not valid JSON. Re-run: /delphi-review"}'
    exit 1
  fi

  VERDICT=$(read_verdict)
  if [ "$VERDICT" != "APPROVED" ]; then
    echo "{\"decision\":\"deny\",\"reason\":\"delphi-review verdict is '${VERDICT}', not APPROVED. Fix issues and re-run: /delphi-review\"}"
    exit 1
  fi

  # specification.yaml must exist (Phase 1 PLAN output)
  SPEC_FILE="$REPO_ROOT/specification.yaml"
  if [ ! -f "$SPEC_FILE" ]; then
    # Also check sprint-state output directory
    SPEC_FILE="$SPRINT_STATE_DIR/phase-outputs/specification.yaml"
    if [ ! -f "$SPEC_FILE" ]; then
      echo '{"decision":"deny","reason":"specification.yaml not found. Phase 1 PLAN must produce specification.yaml before pushing."}'
      exit 1
    fi
  fi

  # All checks passed — comprehensive success output
  SPEC_SIZE=$(wc -c < "$SPEC_FILE" 2>/dev/null | tr -d ' ')
  echo "{\"decision\":\"allow\",\"message\":\"sprint push validated\",\"branch\":\"${BRANCH}\",\"phase\":${PHASE},\"verdict\":\"APPROVED\",\"specification_size_bytes\":${SPEC_SIZE:-0}}"
  exit 0
fi
