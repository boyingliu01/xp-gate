#!/usr/bin/env bats
# @test REQ-507-02
# @intent G3 CCN 阈值三级覆盖：.xp-gate/ccn-threshold > XP_GATE_CCN_THRESHOLD > 默认 5；
#         非法值 WARN + 回退默认；生效阈值进入 gate-3 审计输出（#507 S2）。
# @covers AC-507-02-01 AC-507-02-02 AC-507-02-03 AC-507-02-04 AC-507-02-05

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export TMPDIR=/tmp
  FIXTURE_REPO="$(mktemp -d)"
  # The resolver reads .xp-gate/ccn-threshold relative to the repo root (the
  # hook's cwd at runtime); tests run it with cwd = fixture repo.
  (
    cd "$FIXTURE_REPO" || exit 1
    mkdir -p .xp-gate
  )
}

teardown() {
  rm -rf "$FIXTURE_REPO" 2>/dev/null || true
}

# The real resolver, extracted from the live gate at run time. An empty or
# moved extraction fails loudly instead of testing nothing. The function is
# defined inside gate-3.sh's else-branch, so extraction tolerates indentation.
resolver_block() {
  awk '/^[[:space:]]*resolve_ccn_threshold\(\) \{/,/^[[:space:]]*\}/ {print}' "$REPO_ROOT/githooks/gate-3.sh"
}

run_resolver() {
  (
    set -u
    cd "$FIXTURE_REPO" || exit 90
    block=$(resolver_block)
    [ -n "$block" ] || { echo "EXTRACTION-EMPTY" >&2; exit 91; }
    export XP_GATE_CCN_THRESHOLD="${XP_GATE_CCN_THRESHOLD:-}"
    eval "$block"
    # WARN diagnostics go to a log file (bats `run` would otherwise merge
    # stderr into $output and blur the resolved-value assertion).
    resolve_ccn_threshold 2>"$FIXTURE_REPO/resolve-warn.log"
  )
}

resolver_warn_log() {
  cat "$FIXTURE_REPO/resolve-warn.log" 2>/dev/null
}

# --- AC-507-02-01: project file wins ---
@test "AC-507-02-01: .xp-gate/ccn-threshold=10 resolves to 10" {
  printf '10\n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "10" ]
}

# --- AC-507-02-02: env var applies; file takes precedence ---
@test "AC-507-02-02: env var 8 applies when no file" {
  unset XP_GATE_CCN_THRESHOLD
  export XP_GATE_CCN_THRESHOLD=8
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "8" ]
}

@test "AC-507-02-02: file 12 beats env 8" {
  printf '12\n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  export XP_GATE_CCN_THRESHOLD=8
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "12" ]
}

# --- AC-507-02-03: invalid values WARN + fall back to 5 ---
@test "AC-507-02-03: non-numeric file value warns and falls back to 5" {
  printf 'abc\n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "5" ]
  resolver_warn_log | grep -q "WARN.*ccn-threshold"
}

@test "AC-507-02-03: zero and negative file values fall back to 5" {
  printf '0\n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  run run_resolver
  [ "$output" = "5" ]
  printf -- '-5\n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  run run_resolver
  [ "$output" = "5" ]
  printf '   \n' > "$FIXTURE_REPO/.xp-gate/ccn-threshold"
  run run_resolver
  [ "$output" = "5" ]
}

@test "AC-507-02-03: invalid env var warns and falls back to 5" {
  export XP_GATE_CCN_THRESHOLD="not-a-number"
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "5" ]
  resolver_warn_log | grep -q "WARN.*XP_GATE_CCN_THRESHOLD"
}

# --- AC-507-02-05: no config = legacy default 5 ---
@test "AC-507-02-05: no file and no env var resolves to default 5" {
  unset XP_GATE_CCN_THRESHOLD
  run run_resolver
  [ "$status" -eq 0 ]
  [ "$output" = "5" ]
}

# --- AC-507-02-04: effective threshold reaches the gate-3 audit output ---
@test "AC-507-02-04: gate-3 audit record carries the effective threshold" {
  # The resolved threshold is first folded into _g3_audit_detail, and that
  # complete detail string is what the final audit call forwards. Assert both
  # links so the value can neither be hardcoded nor dropped before journaling.
  local detail_line audit_line
  detail_line=$(grep -F '_g3_audit_detail="ccn_threshold=${CCN_THRESHOLD:-5}"' "$REPO_ROOT/githooks/gate-3.sh")
  [ -n "$detail_line" ] || {
    echo "gate-3.sh does not seed _g3_audit_detail from the resolved CCN_THRESHOLD"
    return 1
  }

  audit_line=$(grep -E '^record_gate_audit "gate-3" "complexity"' "$REPO_ROOT/githooks/gate-3.sh")
  [ -n "$audit_line" ] || {
    echo "gate-3.sh no longer writes a record_gate_audit line for gate-3/complexity"
    return 1
  }
  # The detail was later EXTRACTED into `_g3_audit_detail` -- built a dozen lines
  # above, because the same string is now also reused elsewhere -- so the audit
  # line names a variable instead of spelling the threshold inline. Both forms
  # satisfy the requirement, which is that the RECORD carries the effective
  # threshold; the assertion looks for it in the line and, failing that, in the
  # assignment that line refers to.
  #
  # `$line` was never assigned in this test -- the case block below read a
  # variable left over from an earlier test (or empty), so it always fell to the
  # outer `*)` arm and printed "does not carry the effective threshold" no matter
  # what the gate did. Measured 2026-12-09: gate-3.sh carries the threshold
  # correctly at both links. `audit_line` is the value this test actually read.
  line="$audit_line"
  case "$line" in
    *'ccn_threshold='*) : ;;
    *_g3_audit_detail*)
      local detail
      detail=$(grep -E '^_g3_audit_detail=' "$REPO_ROOT/githooks/gate-3.sh" | head -1)
      case "$detail" in
        *'ccn_threshold='*) : ;;
        *)
          echo "the gate-3 audit detail variable does not carry the effective threshold"
          echo "$detail"
          return 1
          ;;
      esac
      ;;
    *)
      echo "the gate-3 audit detail does not carry the effective threshold"
      echo "$line"
      return 1
      ;;
  esac
  # The value must come from the RESOLVED variable, not a hardcoded literal. When
  # the detail is built in its own assignment, that assignment is where the
  # reference lives -- checking `$line` alone would report a hardcoded threshold
  # for a line that simply names the variable.
  local source_of_value="$line"
  case "$line" in
    *_g3_audit_detail*) source_of_value=$(grep -E '^_g3_audit_detail=' "$REPO_ROOT/githooks/gate-3.sh" | head -1) ;;
  esac
  case "$source_of_value" in
    *'CCN_THRESHOLD'*) : ;;
    *)
      echo "the audit detail does not reference CCN_THRESHOLD (hardcoded threshold?)"
      echo "$source_of_value"
      return 1
      ;;
  esac
}

@test "AC-507-02-04: record_gate_audit forwards an optional detail argument" {
  grep -q 'detail' "$REPO_ROOT/githooks/pre-commit" || return 1
  # The audit CLI accepts --detail (additive, optional field).
  grep -q "opts\['detail'\]" "$REPO_ROOT/src/npm-package/lib/gate-audit.ts"
}

@test "AC-507-02-04 anti-vacuity: the extraction is the real resolver" {
  block=$(resolver_block)
  [ "$(printf '%s\n' "$block" | wc -l)" -ge 10 ]
  printf '%s\n' "$block" | grep -q 'ccn-threshold'
  printf '%s\n' "$block" | grep -q 'XP_GATE_CCN_THRESHOLD'
}
