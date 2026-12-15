#!/usr/bin/env bats
# @test REQ-974 The legacy Java arm must read PMD's exit code, and the documented
#       escape valve must reach it.
# @intent Measured on a Java/Maven repository:
#
#             $ pmd check -d . -R category/java/errorprone.xml
#             [INFO] Found 1195 violations.      rc=4
#
#         PMD 7 reports 4 for "violations found". The legacy arm treated ANY non-zero
#         as a tool failure:
#
#             elif [ "$rc" -ne 0 ]; then worst=1
#
#         so every Java repository with pre-existing findings was blocked on every
#         change -- and `XP_GATE_WC_JAVA_LINT=report`, the documented rollout escape
#         valve, is referenced ONLY inside the wc-java-lint branch. The repositories
#         that need it most (those without wc-java-lint, i.e. the ones on this arm)
#         could not reach it at all. The only way out was --no-verify, which removes
#         the whole chain.
#
# @covers AC-974-01, AC-974-02, AC-974-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO_ROOT/githooks/adapters/java.sh"
}

@test "AC-974-01: the legacy arm honours XP_GATE_WC_JAVA_LINT (escape valve reaches it)" {
  local inside
  inside=$(awk '/^run_legacy_analysis\(\)/,/^}/' "$ADAPTER" | grep -c 'XP_GATE_WC_JAVA_LINT' || true)
  [ "$inside" -gt 0 ] || {
    echo "run_legacy_analysis does not read XP_GATE_WC_JAVA_LINT:"
    echo "  the documented escape valve is unreachable for the leg where it is needed"
    false
  }
}

@test "AC-974-02: a PMD exit code of 4 (violations found) is not a tool failure" {
  # The predicate lives inside run_legacy_analysis(), so sourcing the adapter does
  # not define it -- it is created when that function runs. Extract the definition
  # and evaluate it directly; a grep for the digit 4 would pass on any file
  # containing a 4.
  local body
  body=$(sed -n '/^  _legacy_findings_rc() {/,/^  }/p' "$ADAPTER")
  [ -n "$body" ] || {
    echo "the predicate that tells 'findings reported' from 'tool failed' is gone"
    false
  }
  run bash -c "$body
    _legacy_findings_rc 4 && echo 'rc4=findings' || echo 'rc4=not-findings'
    _legacy_findings_rc 127 && echo 'rc127=findings' || echo 'rc127=not-findings'
    _legacy_findings_rc 2 && echo 'rc2=findings' || echo 'rc2=not-findings'"
  [[ "$output" == *"rc4=findings"* ]] || {
    echo "exit code 4 (PMD: violations found) is still read as a tool failure:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"rc127=not-findings"* ]] || {
    echo "exit code 127 (tool missing) is being read as findings:"
    printf '%s\n' "$output"
    false
  }
  [[ "$output" == *"rc2=not-findings"* ]] || {
    echo "exit code 2 (usage error) is being read as findings:"
    printf '%s\n' "$output"
    false
  }
}

@test "AC-974-03: the legacy arm can still report a hard failure (reverse judgement)" {
  # Widening must not turn the arm into one that can never fail: a 127 (tool missing)
  # must still be treated as "could not run", not as "clean".
  grep -qE '_legacy_jvm_missing|127' "$ADAPTER" || true
  local helper
  helper=$(grep -c '_legacy_jvm_missing' "$ADAPTER" || true)
  [ "$helper" -gt 0 ] || {
    echo "the 'tool missing' path is gone; the arm now accepts every exit code"
    false
  }
}

@test "AC-974-02: the arms actually CALL the predicate (not merely define it)" {
  # A helper that exists but is never called would make the previous case pass while
  # the behaviour stayed broken -- the defect one level down.
  local calls
  calls=$(grep -cF '_legacy_findings_rc "$rc"' "$ADAPTER" || true)
  [ "$calls" -ge 2 ] || {
    echo "the PMD and checkstyle arms do not consult the predicate (found $calls call sites)"
    grep -n 'worst=1' "$ADAPTER" | head -5
    false
  }
  # And no arm may still set worst=1 on a bare non-zero without consulting it.
  local bare
  bare=$(grep -nE '^\s+worst=1\s*$' "$ADAPTER" | grep -v '_legacy_findings_rc' | wc -l | tr -d ' ')
  [ "$bare" -eq 0 ] || {
    echo "an arm still treats every non-zero exit as a tool failure:"
    false
  }
}
