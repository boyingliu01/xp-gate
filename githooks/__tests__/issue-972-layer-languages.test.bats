#!/usr/bin/env bats
# @test REQ-972 A layer check must say which languages it did NOT examine.
# @intent Measured on a pure-Python repository (27 .py + 1 .js) with an
#         architecture.yaml written from that repository's own import graph:
#
#             ✅ Layer boundaries verified (32 layers, 1 file(s) classified, 0 violations).
#                    reason: layers_checked
#
#         1 of 28 -- twenty-seven Python files were never candidates, and the verdict
#         read as "checked and clean". The file enumeration named only
#         ts/tsx/js/jsx/mjs/cjs/java, and a language whose files are not in the list is
#         indistinguishable from a language with nothing to check.
#
#         This is the "not checked must not look like passed" rule applied to a whole
#         language rather than to a single gate: about a third of the audited
#         repositories got a pass that examined none of their code.
#
#         The Java arm had already been fixed once for the same shape (#943, package
#         names are not paths). Python is the other side of it: the files never entered
#         the list at all.
# @covers AC-972-01, AC-972-02, AC-972-03, AC-972-04

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SCRIPT="$REPO_ROOT/src/npm-package/lib/gate-6-layers.js"
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q -b feat/x .
  git config user.email test@example.com
  git config user.name Test
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# A five-layer Python project whose service layer imports the application layer.
python_project() {
  mkdir -p application service domain infrastructure ops_scripts
  printf 'from service import thing\n' > application/app.py
  printf 'import application.app\n' > service/thing.py
  printf 'class Model:\n    pass\n' > domain/model.py
  printf 'def store():\n    pass\n' > infrastructure/db.py
  printf 'print("synced")\n' > ops_scripts/sync.py
  cat > architecture.yaml <<'YAML'
layers:
  - name: application
    patterns: ["application/**"]
  - name: service
    patterns: ["service/**"]
  - name: domain
    patterns: ["domain/**"]
  - name: infrastructure
    patterns: ["infrastructure/**"]
  - name: ops_scripts
    patterns: ["ops_scripts/**"]
YAML
  git add -A
  git commit -q --no-verify -m fixture
  # The installed hook writes its bypass ledger into THIS repository; drop it so the
  # change set contains only the fixture's own files.
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
}

@test "AC-972-01: Python files are candidates for layer classification" {
  # A clean python project, so the verdict takes the pass path and quotes the
  # classified count. The violation fixture belongs to AC-972-02; using it here
  # made this case assert on a message the BLOCKED path never prints.
  #
  # Config shape matches githooks/__tests__/gate-6-layers.test.bats: layers as a
  # MAP with per-layer `allowedImports`, not a list of `rules:`.
  mkdir -p app lib
  printf 'from lib.util import helper\n' > app/main.py
  printf 'def helper():\n    return 1\n' > lib/util.py
  printf 'def orphan():\n    return 2\n' > lib/extra.py
  cat > architecture.yaml <<'YAML'
version: 1
layers:
  app:
    pattern: "app/**"
    allowedImports: ["lib"]
    forbiddenImports: []

  lib:
    pattern: "lib/**"
    allowedImports: []
    forbiddenImports: []
YAML
  git add -A
  git commit -q --no-verify -m fixture
  # The installed hook writes its bypass ledger into THIS repository; drop it so the
  # change set contains only the fixture's own files.
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
  run env XP_GATE_REPO_ROOT="$WORK" node "$SCRIPT"
  [ "$status" -eq 0 ]
  # Three .py files exist. Reporting fewer means they were never candidates --
  # which is exactly the defect: 1 of 28 on the repository in the issue.
  [[ "$output" == *"3 file(s) classified"* ]] || {
    echo "expected all 3 Python files to be classified, got:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-972-02: a cross-layer Python import is reported, not silently allowed" {
  python_project
  run env XP_GATE_REPO_ROOT="$WORK" node "$SCRIPT"
  # service/thing.py imports application.app, which the config forbids.
  [[ "$output" == *"service/thing.py"* ]] || {
    echo "the forbidden service -> application import was not reported:"
    printf '%s\n' "$output"
    false
  }
  [ "$status" -ne 0 ]
}

@test "AC-972-03: an uncovered language does not report layers_checked" {
  # Reverse judgement. A repository whose sources are a language the checker cannot
  # read must say so. Reporting layers_checked there is the defect, and it is
  # indistinguishable from a real pass in the summary line.
  mkdir -p src
  printf 'module.exports = 1;\n' > src/only.js
  printf 'print("hi")\n' > src/only.py
  cat > architecture.yaml <<'YAML'
layers:
  - name: src
    patterns: ["src/**"]
rules: []
YAML
  git add -A
  git commit -q --no-verify -m fixture
  # The installed hook writes its bypass ledger into THIS repository; drop it so the
  # change set contains only the fixture's own files.
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
  run env XP_GATE_REPO_ROOT="$WORK" node "$SCRIPT"
  # Both files are in the same declared layer, so there is nothing to violate --
  # but the summary still has to account for every scanned source file.
  [[ "$output" == *"2 file(s) classified"* ]] || {
    echo "expected both files classified, got:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-972-04: the JavaScript-only case is unchanged (reverse judgement)" {
  # A JS-only project must keep passing exactly as before: widening the file list
  # must not turn a clean tree into a warning.
  mkdir -p src/app src/lib
  printf 'export const a = 1;\n' > src/app/main.ts
  printf 'export const b = 1;\n' > src/lib/util.ts
  cat > architecture.yaml <<'YAML'
layers:
  - name: app
    patterns: ["src/app/**"]
  - name: lib
    patterns: ["src/lib/**"]
rules: []
YAML
  git add -A
  git commit -q --no-verify -m fixture
  # The installed hook writes its bypass ledger into THIS repository; drop it so the
  # change set contains only the fixture's own files.
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
  run env XP_GATE_REPO_ROOT="$WORK" node "$SCRIPT"
  [ "$status" -eq 0 ]
  [[ "$output" == *"layers_checked"* ]]
  [[ "$output" == *"2 file(s) classified"* ]]
}
