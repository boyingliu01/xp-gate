#!/usr/bin/env bats
# @test REQ-974 The legacy PMD arm must exclude build output that the repo already declared.
# @intent Measured on a Java/Maven repository: `pmd check -d .` found 1195 violations, of
#         which 339 came from `whaleaudit-bench/target/generated-sources/.../jmh_generated/`
#         -- code an annotation processor writes and nobody can or should edit.
#
#         The repository had ALREADY declared its exclusions in `.wc-java-lint.yaml`
#         (`check.exclude: [**/target/**, **/jmh_generated/**]`), and the legacy arm read
#         none of it: zero occurrences of `.wc-java-lint.yaml` in the adapter. So the
#         exclusion was a declaration nobody enforcing with it.
#
#         Two things are asserted: the leg reads that config, and it passes the result to
#         pmd. Renaming a flag would satisfy one and break the other.
# @covers AC-974-04, AC-974-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO_ROOT/githooks/adapters/java.sh"
}

@test "AC-974-04: the legacy arm reads the repository's .wc-java-lint.yaml exclusions" {
  local hits
  hits=$(grep -c 'wc-java-lint\.yaml' "$ADAPTER" || true)
  [ "$hits" -gt 0 ] || {
    echo "the legacy arm never reads .wc-java-lint.yaml, so a repository's declared"
    echo "exclusions do not reach the engine that scans the whole tree:"
    false
  }
}

@test "AC-974-05: the PMD arm passes exclusion arguments (reverse judgement: scan still runs)" {
  # The exclusion must be an ARGUMENT to pmd, not a filter applied afterwards -- a
  # post-filter would still spend the time and still report the generated files'
  # count in the summary.
  local pmd_line
  pmd_line=$(grep -n 'pmd check' "$ADAPTER" | head -1)
  [ -n "$pmd_line" ] || {
    echo "the pmd invocation is gone"
    false
  }
  # The flag may arrive as a literal or through a variable ($_pmd_excl), so check
  # the invocation AND the line that builds its arguments.
  local excl_line
  excl_line=$(grep -n '_legacy_pmd_exclude_args' "$ADAPTER" | head -2)
  [[ "$pmd_line" == *'exclude'* || "$pmd_line" == *'$_pmd_excl'* ]] || {
    echo "pmd is still invoked without any exclusion argument:"
    printf '%s\n' "$pmd_line"
    false
  }
  [ -n "$excl_line" ] || {
    echo "nothing builds the exclusion arguments"
    false
  }
  # Anti-vacuity: the arm must still scan SOMETHING. An implementation that stops
  # scanning altogether would pass the check above and report "0 violations".
  grep -qE 'pmd check -d ' "$ADAPTER" || {
    echo "the arm no longer scans a directory; '0 violations' would mean nothing"
    false
  }
}

@test "AC-974-06: a repository with no exclusion config still runs pmd (no config is not an error)" {
  # The config is optional. A repository that has never written one must not start
  # failing because the leg learned to read one.
  local guard
  guard=$(sed -n '/wc-java-lint\.yaml/,+6p' "$ADAPTER" | grep -cE '\[ -f |test -f ' || true)
  [ "$guard" -gt 0 ] || {
    echo "no existence check guards the config read; a missing file would error"
    false
  }
}
