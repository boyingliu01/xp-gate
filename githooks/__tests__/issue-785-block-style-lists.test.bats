#!/usr/bin/env bats
#
# @test REQ-785 a BLOCK-STYLE list parses the same as a flow-style list
# @intent `allowedImports` and `forbiddenImports` are YAML lists, and YAML has two
#         spellings for the same value:
#
#             allowedImports: [shared]        # flow
#             allowedImports:                 # block
#               - shared
#
#         The parser read the value from the SAME LINE as the key (`substr` after
#         the ':'), so the block form produced an EMPTY string -- an allow-list
#         that permits nothing. A repository that wrote the perfectly standard
#         block style therefore had every legal import reported as a violation.
#
#         Measured 2026-11-29: a domain layer with a block-style
#         `allowedImports: - shared` importing its own shared layer was BLOCKED
#         with "A layer may import only what its allowedImports lists."
#
#         The direction matters as much as the bug: the failure is a FALSE
#         POSITIVE against compliant code. A gate that accuses innocent code gets
#         baselined, and a baselined gate stops being read -- which is how the
#         stricter-looking mistake becomes the weaker one over time.
#
# @covers AC-785-01 block-style allowedImports permits the listed layer
# @covers AC-785-02 block-style forbiddenImports still denies the listed layer
# @covers AC-785-03 flow style keeps working (anti-vacuity)
# @covers AC-785-04 an empty block list permits nothing (anti-vacuity, fail-closed)
#
# ASCII only.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  CHECKER="$REPO/githooks/gate-6-layers.sh"
  WORK="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$WORK/src/domain" "$WORK/src/shared"
  cd "$WORK" || return 1
  git init -q
  git config user.email t@example.com
  git config user.name Test
  git config core.hooksPath /dev/null
  echo 'export const a = 1;' > src/shared/a.ts
  printf "import { a } from '../shared/a';\nexport const c = a;\n" > src/domain/b.ts
  git add -A
}

teardown() {
  cd / || return 0
  rm -rf "$WORK"
}

# Run the checker and echo its exit status plus reason.
run_checker() {
  run env XP_GATE_LAYER_CONFIG=architecture.yaml \
      XP_GATE_LAYER_BASELINE="$BATS_TEST_TMPDIR/.lb.json" \
      bash "$CHECKER"
}

@test "AC-785-01: block-style allowedImports permits the listed layer" {
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports:
      - shared
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "a legal import was BLOCKED because the allow-list parsed as empty."
    echo "The block form is standard YAML; the flow form is the special case."
    printf '%s\n' "$output"
    false
  }
}

@test "AC-785-02: block-style forbiddenImports still denies the listed layer" {
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
    forbiddenImports:
      - shared
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 1 ] || {
    echo "a forbidden edge was NOT blocked; the block list parsed as empty"
    echo "and an explicit denial became permission:"
    printf '%s\n' "$output"
    false
  }
  case "$output" in
    *forbidden*) : ;;
    *) echo "the denial fired without naming itself as forbidden:"; printf '%s\n' "$output"; false ;;
  esac
}

@test "AC-785-03 anti-vacuity: the flow style behaves identically" {
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 0 ] || { echo "the flow style stopped working:"; printf '%s\n' "$output"; false; }
}

@test "AC-785-05: an item under an UNRECOGNISED key does not join the previous list" {
  # Delphi round-1 (2 of 3 experts, independently): `listkey` stays set after a
  # pure block list, so a following key the parser does not know -- `notes:`,
  # `description:`, a future field -- leaves it pointing at the list above, and
  # the items under THAT key are appended to it.
  #
  # Measured 2026-08-30 before the fix: `allowedImports:` with a block list
  # followed by `notes:` + `- shared` silently added `shared` to the allow-list.
  # Here the leak would ADD a denial, so it is observable: `forbiddenImports`
  # is written as a block list, then `notes` repeats the same value. If notes
  # leaks in, the list holds the value twice -- harmless -- so the case is
  # written the other way round: the list is left EMPTY and notes supplies the
  # only entry. A parser that leaks blocks; one that does not permits.
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
    forbiddenImports:
    notes:
      - shared
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "an item under an UNRELATED key was appended to forbiddenImports,"
    echo "so a legal import was denied by a note:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-785-06: a block list survives a nested map after it" {
  # Delphi payload-A round 5 (technical seat, HIGH): "resetting listkey on ANY
  # unknown key line violates YAML semantics for nested maps". The seat inferred
  # that from the rule; this case checks the BEHAVIOUR. A nested map under an
  # unrecognised key must neither swallow the block list above it nor let its own
  # items leak into it.
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports:
      - shared
    meta:
      owner: team-a
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "a block list stopped working because a nested map followed it:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-785-07: an item nested under another key does not leak into a list" {
  # The leak direction the seats worried about: `meta: notes: - shared` must not
  # reach `forbiddenImports`, which is left EMPTY on purpose so the leak would be
  # observable as a false denial.
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports: ["shared"]
    forbiddenImports:
    meta:
      notes:
        - shared
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "a note nested under an unrelated key was read as a forbiddenImports item:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-785-08: each layer's block lists stay with their own layer" {
  # Cross-record: two layers each using a block list. A parse that carries state
  # between records would attribute shared's list to domain.
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports:
      - shared
  shared:
    patterns: ["src/shared/**"]
    forbiddenImports:
      - domain
YAML
  run_checker
  [ "$status" -eq 0 ] || {
    echo "block lists crossed layer records:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-785-04 anti-vacuity: an empty block list still permits nothing" {
  #   allowedImports:
  #   shared:
  # The key is present with no items. That must stay fail-closed -- a parser that
  # "helpfully" falls back to allowing everything would turn a typo into an
  # unenforced gate, which is the opposite error from the one this issue fixes.
  cat > architecture.yaml <<'YAML'
layers:
  domain:
    patterns: ["src/domain/**"]
    allowedImports:
  shared:
    patterns: ["src/shared/**"]
YAML
  run_checker
  [ "$status" -eq 1 ] || {
    echo "an empty allow-list permitted an import; a missing value became a grant:"
    printf '%s\n' "$output"
    false
  }
}
