#!/usr/bin/env bats
# @test REQ-609 delphi-reviewed.json audit fields (指南 §13)
# @intent The verifier used to accept any JSON with the four base keys, so a
#         malformed model id / negative cost / bad attempts passed as a valid
#         audit trail. Optional fields must be well-formed when present, while
#         older reports without them still validate (issue #609 §13).
# @covers AC-609-01

setup() {
  TEST_DIR="$(mktemp -d)"
  VERIFY="$BATS_TEST_DIRNAME/../../skills/delphi-review/scripts/verify-consensus.sh"
}

teardown() {
  rm -rf "$TEST_DIR"
}

write_report() {
  printf '%s' "$1" > "$TEST_DIR/delphi-reviewed.json"
}

base() {
  printf '{"mode":"design","timestamp":"2026-12-19T00:00:00Z","verdict":"APPROVED","consensus_ratio":1}'
}

@test "AC-609-01: base report without audit fields still validates" {
  write_report "$(base)"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 0 ]
}

@test "AC-609-01: well-formed audit fields validate" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"model":"gpt-6","prompt_version":"v1","attempts":2,"cost":0.5,"context_sources":["spec.yaml"]}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 0 ]
}

@test "AC-609-01: malformed model id is rejected" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"model":""}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"model must be a non-empty string"* ]]
}

@test "AC-609-01: negative cost is rejected" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"cost":-1}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"cost must be a non-negative"* ]]
}

@test "AC-609-01: zero attempts is rejected" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"attempts":0}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"attempts must be a positive integer"* ]]
}

@test "AC-609-01: non-array context_sources is rejected" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"context_sources":"spec.yaml"}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"context_sources must be an array"* ]]
}

@test "AC-609-01: Infinity cost is rejected (finite subcondition)" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"cost":1e999}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"cost must be a non-negative"* ]]
}

@test "AC-609-01: non-integer attempts is rejected (integer subcondition)" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"attempts":1.5}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"attempts must be a positive integer"* ]]
}

@test "AC-609-01: non-string element in context_sources is rejected" {
  write_report "$(printf '%s' "$(base)" | sed 's/}$/,"context_sources":["ok",123]}/')"
  run bash "$VERIFY" "$TEST_DIR"
  [ "$status" -eq 1 ]
  [[ "$output" == *"context_sources must be an array"* ]]
}
