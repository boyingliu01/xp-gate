#!/usr/bin/env bats

# @test REQ-703
# @intent `githooks/adapters/java.sh` claims, beside its JaCoCo ASCII redirect:
#
#             A module whose artifactId itself is non-ASCII is the remaining
#             edge; it is reported rather than silently skipped.
#
#         Nothing implemented that. The redirect builds the execution-data path
#         as `${JACOCO_ASCII_DIR}/${project.artifactId}.exec`; an artifactId such
#         as `审计核心` interpolates back into a NON-ASCII path, which is exactly
#         the condition the redirection exists to avoid.
#
#         A promise written in a comment is not a report. The first version of
#         this file asserted "the block mentions artifactId and contains an echo"
#         -- both of which the surrounding COMMENT satisfied, so all three cases
#         passed against code that does nothing. What is pinned here now is that
#         the adapater actually INSPECTS the artifactId and emits a warning when
#         it is non-ASCII.
# @covers AC-703-05, AC-703-06

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO_ROOT/githooks/adapters/java.sh"
}

# The #703 redirection block, extracted from the live adapter.
redirection_block() {
  sed -n '/# #703: the JaCoCo agent silently writes NOTHING/,/^fi$/p' "$ADAPTER"
}

@test "#703 AC-703-06b: the redirection block is found and carries the assignment" {
  # Anti-vacuity: if this extraction is wrong, every assertion below proves
  # nothing about the adapter.
  local block
  block="$(redirection_block)"
  [ -n "$block" ]
  printf '%s\n' "$block" | grep -q 'JACOCO_ASCII_ARGS='
}

@test "#703 AC-703-05: the adapter INSPECTS a module artifactId for non-ASCII" {
  # Reading the artifactId is what makes a warning possible at all. A comment
  # that says "it is reported" must be backed by code that looks.
  local block
  block="$(redirection_block)"
  printf '%s\n' "$block" | grep -qE 'artifactId.*(grep|case|LC_ALL=C|\[\[)|((grep|case|LC_ALL=C).*artifactId)'
}

@test "#703 AC-703-06: a non-ASCII artifactId produces a warning the user can read" {
  # An active echo (not a comment, not inside a string) that names the edge.
  local block
  block="$(redirection_block)"
  printf '%s\n' "$block" | grep -qE '^[[:space:]]*echo .*(非 ASCII|non-ASCII).*(artifactId|module|模块)'
}

@test "#703 AC-703-07: the claim in the comment is gone or backed by code" {
  # The original text said the edge "is reported". If the sentence is still
  # there, the code must back it -- otherwise the comment is the defect.
  if grep -q 'it is reported rather than silently skipped' "$ADAPTER"; then
    local block
    block="$(redirection_block)"
    printf '%s\n' "$block" | grep -qE '^[[:space:]]*echo .*(非 ASCII|non-ASCII)'
  fi
}
