#!/usr/bin/env bats
# @test REQ-851
# @intent Gate 12 is WARN and the REPORT says nothing about why.
#
#         Measured on 40 archived reports in this repository: 23 of them carry
#         `gate12_file_hygiene: {status: "WARN"}` with no `reason` on the gate
#         and `"warnings": []` at the top level. An operator reading the report
#         sees a non-passing gate with no explanation anywhere in the document,
#         which is the exact failure the repository's own rule names:
#
#           "a green gate-coverage row with no reason attached is a bug, not a
#            pass. SKIP must always carry why."
#
#         The audit journal was fixed first -- 652 gate-12 WARN rows now all
#         carry a detail, and it is the list of rules that fired. The report
#         therefore HAD the information and dropped it: gate-13-entry.sh built
#         the gate-12 object with `status` and `tool` only, and the top-level
#         `warnings` array was a literal `[]`.
#
#         These cases assert the REPORT, not the journal, because the journal was
#         already correct -- the defect lived in the reader's document.
# @covers AC-851-01, AC-851-02

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  REPORT_GEN="$REPO_ROOT/githooks/gate-entries/gate-13-entry.sh"
}

# The gate-12 object the report template emits. Extracted from the HEREDOC rather
# than by running generate_quality_report: the generator reads ~40 gate-status
# variables and two clocks through `set -u`, so driving it needs a whole commit.
# The template is what decides the report's SHAPE, which is what this suite is
# about -- and the shape is where the information was being lost.
_gate12_template() {
  awk '/"gate12_file_hygiene": *\{/,/\},/' "$REPORT_GEN"
}

@test "AC-851-01: the report's gate-12 object carries a reason field" {
  local block
  block=$(_gate12_template)
  [ -n "$block" ] || { echo "the report template has no gate12_file_hygiene object"; return 1; }

  [[ "$block" == *'"reason"'* ]] || {
    echo "the gate-12 report object has no reason field; it was:"
    printf '%s\n' "$block"
    return 1
  }
  [[ "$block" == *'GATE_12_DETAIL'* ]] || {
    echo "the reason field is not fed by GATE_12_DETAIL, so it cannot say why; block:"
    printf '%s\n' "$block"
    return 1
  }
}

@test "AC-851-01: the reason it reports is the rule list the gate computed" {
  # The gate records WHICH hygiene rules fired (trailing whitespace, missing EOF
  # newline, ...), and the journal proves those values exist. If the report field
  # were fed by anything else -- a constant, an issue count -- it would satisfy a
  # presence check while telling the reader nothing.
  grep -q 'GATE_12_DETAIL="${_g12_kinds' "$REPO_ROOT/githooks/gate-12-file-hygiene.sh" || {
    echo "gate-12 no longer builds GATE_12_DETAIL from the rules that fired"
    return 1
  }
}

@test "AC-851-02 anti-vacuity: the status field is still the gate's own status" {
  # A template that hardcoded WARN would pass the cases above and report hygiene
  # warnings on a clean commit.
  local block
  block=$(_gate12_template)
  [[ "$block" == *'GATE_12_STATUS'* ]] || {
    echo "the gate-12 report object no longer reflects GATE_12_STATUS; block:"
    printf '%s\n' "$block"
    return 1
  }
}
