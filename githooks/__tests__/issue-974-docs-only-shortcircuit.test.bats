#!/usr/bin/env bats
# @test REQ-974 A docs-only commit must short-circuit before the heavy gates.
# @intent A project whose package.json carries tsx/esbuild is detected as
#         PROJECT_LANG=typescript, so a commit that changed four .md files still went
#         into the jscpd and archlint branches:
#
#             Gate 2: jscpd not available
#             Gate 6: archlint not installed  ->  return 1, and the chain STOPS there
#
#         so every gate after 6 was never reached. `DOCS_ONLY_COMMIT=true` -- computed
#         by Gate 0 from the change set -- was consumed by Gate 2 and by nothing else.
#
#         This is the "input short-circuit before tool probe" rule: asking "is the tool
#         installed?" must not run at all when asking "is there anything to check?"
#         already answered no.
# @covers AC-974-07, AC-974-08

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  GATE2="$REPO_ROOT/githooks/gate-entries/gate-2-entry.sh"
  GATE6="$REPO_ROOT/githooks/gate-entries/gate-6-entry.sh"
}

@test "AC-974-07: Gate 6 consumes the docs-only verdict like Gate 2 does" {
  local g2 g6
  g2=$(grep -c 'DOCS_ONLY_COMMIT' "$GATE2" || true)
  g6=$(grep -c 'DOCS_ONLY_COMMIT' "$GATE6" || true)
  [ "$g2" -gt 0 ] || { echo "Gate 2 lost its short-circuit"; false; }
  [ "$g6" -gt 0 ] || {
    echo "Gate 6 does not consult DOCS_ONLY_COMMIT, so a docs-only commit still"
    echo "runs archlint and can terminate the chain:"
    false
  }
}

@test "AC-974-08: the short-circuit is a skip, not a silent pass (reverse judgement)" {
  # The skip must be RECORDED: a gate that cannot run sets its status and says why.
  # A gate that merely returns 0 without recording would read as "checked and clean".
  local block
  block=$(grep -A3 'DOCS_ONLY_COMMIT' "$GATE6" | head -8)
  [[ "$block" == *'SKIP'* || "$block" == *'Skipped'* || "$block" == *'SKIPPED'* ]] || {
    echo "Gate 6's docs-only branch does not say it skipped:"
    printf '%s\n' "$block"
    false
  }
}
