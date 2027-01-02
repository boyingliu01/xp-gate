#!/usr/bin/env bats
# @test REQ-970-S2 The change set and its language set are built by one callable.
# @intent Before S2 those two answers were computed inline at the top of G-VERSION, which
#         made G-VERSION the chain's context INITIALISER rather than a gate: every reader
#         depended on G-VERSION having run first, in the same shell. Measured
#         consequence -- `xp-gate check --all` could not drive any of those gates as a
#         separate process. A gate invoked on its own had no CHANGED_FILES, so it
#         reported "no changed code files in this run", which reads like a clean tree.
#
#         S2 moves the DEFINITION into lib/gate-context.sh so anything that sources
#         the library can build the context. This is a move, not a redesign: the
#         variable names and their semantics are unchanged, because 8 gates read them.
#
#         The golden half is the point. A refactor of shared state is exactly where
#         "it still runs" and "it still means the same thing" diverge, so the same
#         fixtures are asserted against a recorded expectation rather than against
#         whatever the new code happens to say.
# @covers AC-970-S2-01, AC-970-S2-02, AC-970-S2-03, AC-970-S2-04

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib"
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

# Source the three libraries in the order pre-commit uses, then build the context.
build_context() {
  bash -c "
    source '$LIB/jscpd-run.sh'
    source '$LIB/docs-only.sh'
    source '$LIB/gate-context.sh'
    xp_gate_build_context
    printf 'RAW=%s\n' \"\$RAW_CHANGED_FILES\"
    printf 'CHANGED=%s\n' \"\$CHANGED_FILES\"
    printf 'DOCS=%s\n' \"\$DOCS_ONLY_COMMIT\"
  "
}

# `--no-verify` still runs the INSTALLED hook's bookkeeping when this repository has no
# `core.hooksPath` override, and that hook writes `.xp-gate/bypass-audit.jsonl` into the
# working tree. A blanket `git add -A` afterwards would stage that file and every
# assertion about the change set would see it. Stage the fixture's own paths.
stage_commit() {
  git add -A
  git commit -q --no-verify -m fixture
  # The installed hook writes its bypass ledger into THIS repository. Remove it so
  # the change set under test contains only the fixture's own files.
  git rm -q --cached -r --ignore-unmatch .xp-gate >/dev/null 2>&1 || true
  rm -rf .xp-gate
}

@test "AC-970-S2-01: the library builds the context without G-VERSION running" {
  # The whole point of S2: a caller that is not G-VERSION, in its own process.
  echo 'const a = 1;' > src.js
  stage_commit
  echo 'const a = 2;' > src.js
  git add -A

  run build_context
  [ "$status" -eq 0 ]
  [[ "$output" == *"RAW=src.js"* ]]
  [[ "$output" == *"CHANGED=src.js"* ]]
  [[ "$output" == *"DOCS=false"* ]]
}

@test "AC-970-S2-02: build output is excluded from CHANGED_FILES but kept in RAW (golden)" {
  # The #649 rule, recorded rather than re-derived: a dependency that reaches the
  # index is listed by `git diff --cached` and must NOT be handed to a scanner, while
  # RAW stays truthful so a future "you committed dependencies" warning can see it.
  mkdir -p node_modules/pkg
  echo 'x' > node_modules/pkg/index.js
  echo 'const b = 1;' > app.js
  git add -A

  run build_context
  [ "$status" -eq 0 ]
  [[ "$output" == *"node_modules/pkg/index.js"*"app.js"* ]]
  [[ "$output" == *"CHANGED=app.js"* ]]
}

@test "AC-970-S2-03: a docs-only change set reports DOCS=true (golden)" {
  echo '# title' > README.md
  stage_commit
  echo '# title changed' > README.md
  git add -A

  run build_context
  [ "$status" -eq 0 ]
  [[ "$output" == *"DOCS=true"* ]]
}

@test "AC-970-S2-04: a missing dependency fails loudly instead of degrading (reverse judgement)" {
  # Without jscpd-run.sh every staged file looks like project code, and without
  # docs-only.sh DOCS_ONLY_COMMIT silently stays false. Both are "the run worked and
  # decided nothing was special", which is the shape this repository keeps removing.
  run bash -c "source '$LIB/gate-context.sh'; xp_gate_build_context"
  [ "$status" -ne 0 ]
  [[ "$output" == *"jscpd-run.sh"* ]]
}
