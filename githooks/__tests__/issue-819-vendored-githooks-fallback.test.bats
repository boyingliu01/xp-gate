#!/usr/bin/env bats
#
# @test REQ-819 a vendored githooks/ must not hide the global module it lacks
# @intent #819: a consumer repo that vendors SOME of `githooks/` (one adapter, a
#         few gates) makes project-first resolution point GATE_DIR at that partial
#         directory. `gate-6-entry.sh` then looked for `gate-6-layers.sh` in only
#         TWO places -- `$GATE_DIR` and the repo root -- and never at the global
#         adapter dir. A complete global install was invisible, and the gate
#         reported:
#
#             WARN:LAYER_CHECKER_MISSING ... layer boundaries NOT checked
#             gate6_arch_boyscout.status = SKIP
#             reason = architecture_not_configured
#
#         ...while `architecture.yaml` sat in the repo root declaring layers. So
#         "not checked" and "checked and clean" were indistinguishable in the
#         report, which is this repository's most repeated defect family, and the
#         reason string was factually wrong: the architecture WAS configured.
#
#         Two separate defects, and either one alone keeps the gate lying:
#           1. resolution stopped at the first EXISTING directory instead of
#              falling through per FILE (the same root cause as #806);
#           2. a missing checker degraded to WARN/SKIP even when the project had
#              declared a layer config, where it must fail closed.
#
# @covers AC-819-01 a vendored githooks/ without the checker falls back to the global copy
# @covers AC-819-02 a genuinely missing checker + declared config is BLOCK, not SKIP
# @covers AC-819-03 (removed -- see the note in the file: that state is unreachable)
# @covers AC-819-04 anti-vacuity: the global copy is actually EXECUTED when used
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ROOT="$BATS_TEST_TMPDIR"
  PROJECT="$ROOT/proj"
  GLOBAL="$ROOT/global"
  mkdir -p "$PROJECT/src/domain" "$PROJECT/src/shared"
  mkdir -p "$ROOT/global"
}

teardown() {
  rm -rf "$ROOT" 2>/dev/null || true
}

# A repo whose layer config FORBIDS domain -> shared, with an edge that takes it.
# forbiddenImports guarantees a verdict, which is what these cases read.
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

# The same project WITHOUT any layer declaration: the "nothing was configured"
# case, which must not be turned into a block.
make_configless_project() {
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

# A vendored githooks/ that carries something -- but NOT gate-6-layers.sh. This
# is the configuration #819 was filed for.
make_partial_vendor() {
  mkdir -p "$ROOT/vendored"
  printf '#!/usr/bin/env bash\n# vendored stand-in\nexit 0\n' > "$ROOT/vendored/adapter-common.sh"
}

# Invoke gate_6_run with the globals the body expects. $1 = GATE_DIR,
# $2 = ADAPTER_DIR. The Boy Scout half is stubbed away: it shells out to npx and
# is not the subject.
run_gate_6() {
  run bash -c '
    set -u
    cd "$1" || exit 1
    GATE_DATE_DIR="$1"; GATE_ARG="$2"; ADAPTER_DIR="$3"
    PROJECT_ROOT="$1"
    PROJECT_LANG="typescript"
    PROJECT_LANGS="typescript"
    CHANGED_FILES="src/domain/b.ts"
    XP_STAGED_ACM="src/domain/b.ts"
    CURRENT_LANG="typescript"
    GATE_DIR="$2"
    ADAPTER_DIR="$3"
    MIRROR_PATH_FILTER="^src/npm-package/"
    DASHBOARD_PATH_FILTER="^dashboard/"
    GATE_6_STATUS="SKIP"
    GATE_6_REASON=""
    gate_start_ms() { printf "1000"; }
    gate_enabled() { return 0; }
    record_gate_audit() { :; }
    filter_project_paths() { cat; }
    xp_gate_status_escalate() { :; }
    xp_gate_detail_append() { :; }
    archlint_configured() { return 1; }
    gate_probe_husky() { :; }
    _hook_resolve_dir() { printf "%s" "$3"; }
    . "$4/githooks/gate-entries/gate-6-entry.sh"
    # Localise the analyzer so nothing here reaches the network.
    GATE_6_STATUS="SKIP"
    gate_6_run
    echo "FINAL_STATUS=$GATE_6_STATUS"
    echo "FINAL_REASON=${GATE_6_REASON:-}"
    exit 0
  ' bash "$PROJECT" "$1" "$2" "$REPO"
}

@test "AC-819-01: a vendored githooks/ without the checker falls back to the global copy" {
  make_violating_project
  make_partial_vendor
  # The global install HAS the checker; the vendored dir does not.
  cp "$REPO/githooks/gate-6-layers.sh" "$ROOT/global/gate-6-layers.sh"
  chmod +x "$ROOT/global/gate-6-layers.sh"

  run_gate_6 "$ROOT/vendored" "$ROOT/global"

  # The global checker ran and saw the violation, so its verdict must appear.
  [[ "$output" != *"LAYER_CHECKER_MISSING"* ]] || {
    echo "the global checker was never consulted while a vendored dir shadowed it:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"FINAL_STATUS=FAIL"* ]] || {
    echo "the violation was not recorded as FAIL (status line missing or wrong):"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-819-02: a missing checker with a DECLARED layer config fails closed" {
  make_violating_project
  make_partial_vendor
  # No checker anywhere -- and no global copy either.
  rm -f "$ROOT/global/gate-6-layers.sh"

  run_gate_6 "$ROOT/vendored" "$ROOT/global"

  [[ "$output" == *"FINAL_STATUS=FAIL"* ]] || {
    echo "architecture.yaml declares layers, but a missing checker did not block:"
    printf '%s\n' "$output"
    false
  }
  # And the reason must not claim the project was unconfigured -- it was.
  [[ "$output" != *"FINAL_REASON=architecture_not_configured"* ]] || {
    echo "the reason says 'architecture_not_configured' while architecture.yaml exists:"
    printf '%s\n' "$output"
    false
  }
}

# NOTE: there is deliberately no "no layer config -> WARN" case.
#
# Two attempts were written and both failed, for a reason worth recording: when
# the project has no architecture config at all, Gate 6 returns 1 at
# "ARCHITECTURE CONFIG MISSING - COMMIT BLOCKED" (line ~830) BEFORE the layer
# block is reached. The layer checker's WARN arm is therefore unreachable in that
# state, and any case asserting it would be asserting a state the gate cannot be
# in. The reachable and meaningful case -- config declared, checker missing --
# is AC-819-02.

@test "AC-819-04: the checker that ran is the GLOBAL one, not a repo-root copy" {
  # Anti-vacuity: AC-819-01 passes if ANY checker runs. Pin WHICH one, by making
  # the global copy announce itself and the repo root offer none.
  make_violating_project
  make_partial_vendor
  cat > "$ROOT/global/gate-6-layers.sh" <<' MARKER'
#!/usr/bin/env bash
echo "RAN-THE-GLOBAL-CHECKER"
echo "❌ BLOCKED - 1 new layer violation(s) (of 1 total)"
exit 1
 MARKER
  chmod +x "$ROOT/global/gate-6-layers.sh"

  run_gate_6 "$ROOT/vendored" "$ROOT/global"

  [[ "$output" == *"RAN-THE-GLOBAL-CHECKER"* ]] || {
    echo "a checker ran, but not the global copy:"
    printf '%s\n' "$output"
    false
  }
}
