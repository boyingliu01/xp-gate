#!/usr/bin/env bats
#
# @test REQ-GATE6-LAYER-BLOCKS a layer violation BLOCKS the commit AND is recorded
# @intent Gate 6's layer checker prints "❌ BLOCKED - N new layer violation(s)" and
#         exits 1. The gate entry turned that into GATE_6_STATUS="FAIL" for the
#         report -- and then the function ended with an unconditional `return 0`,
#         so the driver (which blocks on a non-zero RETURN, not on the status
#         variable) let the commit through.
#
#         Measured 2026-11-29 on a fixture with a forbiddenImports violation,
#         XP_GATE_ONLY_GATE=6:
#
#             stdout : ❌ BLOCKED - 1 new layer violation(s) (of 1 total)
#             report : Gate 6: Architecture + Boy Scout   FAIL
#             rc     : 0
#             result : the commit was CREATED (ba47259)
#
#         This is the worst shape in the repository's own vocabulary: a gate that
#         says "BLOCKED" to the person watching, writes "FAIL" to the journal, and
#         permits the commit. Every downstream reader -- the operator, the audit,
#         the quality report -- is told a different story, and the one that
#         decides is the only one that says "fine".
#
#         Relevant to #852, and to the layer half of #813 / #826: the status and
#         the reason disagree with the return value, so the verdict channel is
#         split in three.
#
# @covers AC-852-01 a layer BLOCK returns non-zero (the driver blocks the commit)
# @covers AC-852-02 the recorded status is FAIL, not SKIP or PASS
# @covers AC-852-03 the recorded reason names the layer failure, not
#                   layers_config_not_enforced
# @covers AC-852-04 anti-vacuity: a CLEAN layer tree still returns 0
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ENTRY="$REPO/githooks/gate-entries/gate-6-entry.sh"
  PROJECT="$BATS_TEST_TMPDIR/proj"
  mkdir -p "$PROJECT/src/domain" "$PROJECT/src/shared"
}

teardown() {
  rm -rf "$PROJECT" 2>/dev/null || true
}

# A repo whose layer config FORBIDS the domain -> shared edge, with a file that
# takes it. forbiddenImports is used rather than a missing allow-list because the
# checker treats "imports a layer that is not declared at all" as unclassifiable
# and stays silent; this fixture guarantees a verdict, which is what the test is
# about.
make_violating_project() {
  cat > "$PROJECT/architecture.yaml" <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
    forbiddenImports: ["shared"]
  shared:
    patterns: ["src/shared/**"]
YAML
  echo 'export const a = 1;' > "$PROJECT/src/shared/a.ts"
  printf "import { a } from '../shared/a';\nexport const c = a;\n" > "$PROJECT/src/domain/b.ts"
  (
    cd "$PROJECT" || exit 1
    git init -q
    git config user.email t@example.com
    git config user.name Test
    git add -A
  )
}

# A repo with the same shapes but no forbidden edge: the anti-vacuity case.
make_clean_project() {
  cat > "$PROJECT/architecture.yaml" <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
  shared:
    patterns: ["src/shared/**"]
YAML
  echo 'export const a = 1;' > "$PROJECT/src/shared/a.ts"
  printf "import { a } from '../shared/a';\nexport const c = a;\n" > "$PROJECT/src/domain/b.ts"
  (
    cd "$PROJECT" || exit 1
    git init -q
    git config user.email t@example.com
    git config user.name Test
    git add -A
  )
}

# Invoke gate_6_run the way the driver does: in a shell that has the gate entry
# sourced, with the globals the body expects. The Boy Scout half is stubbed away
# because it shells out to npx and is not the subject.
run_gate_6() {
  run bash -c '
    cd "$1" || exit 1
    set -u
    GATE_6_STATUS="SKIP"
    GATE_6_REASON=""
    PROJECT_ROOT="$1"
    PROJECT_LANG="typescript"
    PROJECT_LANGS="typescript"
    CHANGED_FILES="src/domain/b.ts"
    XP_STAGED_ACM="src/domain/b.ts"
    CURRENT_LANG="typescript"
    ADAPTER_DIR="$3/githooks"
    GATE_DIR="$3/githooks"
    MIRROR_PATH_FILTER="^src/npm-package/"
    DASHBOARD_PATH_FILTER="^dashboard/"
    declare -A GATE_6_REASON_BY_LANG 2>/dev/null || true
    gate_start_ms() { printf "1000"; }
    gate_enabled() { return 0; }
    record_gate_audit() { :; }
    filter_project_paths() { cat; }
    xp_gate_status_escalate() { :; }
    xp_gate_detail_append() { :; }
    archlint_configured() { return 0; }
    find_architecture_config() { printf "%s" "$1/architecture.yaml"; }
    npx() { return 127; }
    export -f npx 2>/dev/null || true
    # shellcheck source=/dev/null
    . "$2" >/dev/null 2>&1 || true
    gate_6_run >/dev/null 2>&1
    rc=$?
    echo "RC=$rc"
    echo "STATUS=$GATE_6_STATUS"
    echo "REASON=$GATE_6_REASON"
  ' _ "$PROJECT" "$ENTRY" "$REPO"
}

@test "AC-852-01: a layer violation makes Gate 6 return non-zero" {
  make_violating_project
  run_gate_6
  printf '%s\n' "$output" | grep -qE '^RC=[1-9]' || {
    echo "Gate 6 named a blocking layer violation but returned 0."
    echo "The driver blocks on the RETURN value, so the commit was allowed."
    echo "observed:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-852-02: the blocked layer verdict is recorded as FAIL" {
  make_violating_project
  run_gate_6
  printf '%s\n' "$output" | grep -q '^STATUS=FAIL' || {
    echo "the layer violation was not recorded as FAIL:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-852-03: the recorded reason names the layer failure" {
  make_violating_project
  run_gate_6
  # layers_config_not_enforced is the reason for "the repo declares layers and
  # nothing measured them". It must not be stamped over a real, measured BLOCK.
  if printf '%s\n' "$output" | grep -q '^REASON=layers_config_not_enforced$'; then
    echo "a measured layer BLOCK was recorded with the unmeasured-config reason:"
    printf '%s\n' "$output"
    false
  fi
  printf '%s\n' "$output" | grep -qE '^REASON=(layer_|.*layer.*violation)' || {
    echo "the reason does not name the layer failure:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-852-05: an UNKNOWN status is not silently treated as non-blocking" {
  # Delphi round-1 (2 of 3 experts): the mapping was `case ... FAIL) return 1; *)
  # return 0`. The `*` arm makes every FUTURE status non-blocking by default, so
  # adding a status that should block -- or a typo in an existing assignment --
  # would silently reopen the fail-open this issue closed.
  #
  # The contract is that the blocking states are ENUMERATED and anything else is
  # reported rather than assumed safe.
  local mapping
  # Anchored to the case's own `esac` at column 0: the arms contain indented
  # lines and a non-anchored range stops at the first `esac`-like text, which
  # truncates the mapping before the combined `PASS|WARN|SKIP` arm.
  mapping=$(awk '/^case "\$GATE_6_STATUS" in/{f=1} f{print} f&&/^esac/{exit}' "$ENTRY")
  [ -n "$mapping" ] || { echo "the status-to-return mapping is gone"; false; }
  # Every status the file can assign is accounted for explicitly.
  # A status is enumerated when its name appears as a case PATTERN (`PASS)`,
  # `PASS|WARN)`, ...). Matching on the name plus a following `)` or `|` accepts
  # both the one-per-arm and the combined-arm spellings.
  local st
  for st in PASS FAIL WARN SKIP; do
    if ! printf '%s\n' "$mapping" | grep -qE "(^|[ |])${st}[)|]"; then
      echo "status $st is not enumerated in the return mapping:"
      printf '%s\n' "$mapping"
      false
    fi
  done
  # ...and a non-status value must not fall through to "everything is fine".
  #
  # Delphi payload-A round 5, TWO of three seats, independently: an enforcement
  # gate that meets a status it does not recognise must FAIL CLOSED. Returning 0
  # with only a warning is the same fail-open this issue closed, restored for
  # every status somebody adds later. The four statuses the file can produce are
  # enumerated above, so "unknown" means the code and the mapping have diverged --
  # which is a reason to stop the commit, not to wave it through.
  case "$mapping" in
    *"*)"*) 
      # A catch-all is allowed only if it does NOT return 0 unconditionally:
      # it has to distinguish "declined" from "unrecognised".
      # The catch-all must BLOCK. A named warning that still returns 0 is the
      # shape the seats called out: it reads as diligence and behaves as a pass.
      local arm
      arm=$(printf '%s\n' "$mapping" | awk '/\*\)/{f=1} f{print} f&&/;;/{exit}')
      case "$arm" in
        *"return 1"*|*"return 2"*) : ;;
        *)
          echo "the catch-all arm does not block; an unrecognised status passes:"
          printf '%s\n' "$arm"
          false
          ;;
      esac
      ;;
  esac
}

@test "AC-852-04 anti-vacuity: a clean layer tree still returns 0" {
  # Without this the fix could be "always return 1", which would block every
  # commit and pass the three cases above.
  make_clean_project
  run_gate_6
  printf '%s\n' "$output" | grep -q '^RC=0' || {
    echo "a clean layer tree was blocked; the fix is over-applied:"
    printf '%s\n' "$output"
    false
  }
}
