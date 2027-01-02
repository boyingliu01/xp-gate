#!/usr/bin/env bats
# @test REQ-606
# @intent 指南 §10.2 风险分级：高风险目录（如支付/鉴权）的变更行覆盖率门槛应高于
#         普通目录。复用 G-MUTATION 已有的 `.mutation-critical-paths` glob 清单作为风险
#         来源，避免第二份真相源。命中高风险的文件用更高阈值判定，未命中的文件不受
#         影响；无配置时行为与 #600 完全一致（反向判据+不回归）。
# @covers AC-606-01, AC-606-02, AC-606-03

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  LIB="$REPO_ROOT/githooks/lib/diff-coverage.sh"
  TMP="$BATS_TEST_TMPDIR"
  . "$LIB"
}

# 10 statements, first N covered; one branch on line 1 fully covered.
mk_cov() {
  local path="$1" covered="$2"
  node -e '
    const [p, covered] = process.argv.slice(1);
    const statements = {}, s = {};
    for (let i = 0; i < 10; i++) {
      statements[String(i)] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
      s[String(i)] = i < Number(covered) ? 1 : 0;
    }
    const branchMap = { "0": { type: "branch", line: 1, loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } } };
    const b = { "0": [1, 1] };
    console.log(JSON.stringify({ [p]: { path: p, statementMap: statements, s, branchMap, b, fnMap: {}, f: {} } }));
  ' "$path" "$covered"
}

# AC-606-01: with no critical-path config, 90% passes the normal 90% threshold.
@test "AC-606-01: no critical config → 90% passes normal threshold (no regression)" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" crit="$TMP/critical"
  mk_cov "/abs/repo/src/a.ts" 9 > "$cov"
  printf 'src/a.ts 1 10\n' > "$chg"
  : > "$crit"
  run compute_diff_coverage "$cov" "$chg" 90 85 95 90 "$crit"
  [ "$status" -eq 0 ]
  printf '%s\n' "$output" | grep -q 'RESULT 9 10 90'
}

# AC-606-02: a critical-path file at 90% is BLOCKED by the higher 95% threshold.
@test "AC-606-02: critical-path file below high threshold is BLOCKED" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" crit="$TMP/critical"
  mk_cov "/abs/repo/src/payment/checkout.ts" 9 > "$cov"
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  printf '# critical paths\nsrc/payment/**\n' > "$crit"
  run compute_diff_coverage "$cov" "$chg" 90 85 95 90 "$crit"
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" | grep -q 'CRITICAL src/payment/checkout.ts'
  printf '%s\n' "$output" | grep -q 'THRESHOLD src/payment/checkout.ts 95 90'
}

# AC-606-03: a non-critical file is unaffected by critical config.
@test "AC-606-03: non-critical file uses normal threshold even with critical config" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" crit="$TMP/critical"
  mk_cov "/abs/repo/src/plain.ts" 9 > "$cov"
  printf 'src/plain.ts 1 10\n' > "$chg"
  printf 'src/payment/**\n' > "$crit"
  run compute_diff_coverage "$cov" "$chg" 90 85 95 90 "$crit"
  [ "$status" -eq 0 ]
  printf '%s\n' "$output" | grep -q 'RESULT 9 10 90'
}

# AR-03: the #600 aggregate verdict still applies to non-critical files; a
# critical file's high coverage must not mask a non-critical file's failure.
@test "AC-606-04: non-critical file below normal threshold still BLOCKS despite a covered critical file" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" crit="$TMP/critical"
  node -e '
    const mk = (p, cov) => {
      const statements = {}, s = {};
      for (let i = 0; i < 10; i++) {
        statements[String(i)] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
        s[String(i)] = i < cov ? 1 : 0;
      }
      return { path: p, statementMap: statements, s, branchMap: {}, b: {}, fnMap: {}, f: {} };
    };
    const out = {};
    out["/abs/repo/src/payment/checkout.ts"] = mk("/abs/repo/src/payment/checkout.ts", 10);
    out["/abs/repo/src/plain.ts"] = mk("/abs/repo/src/plain.ts", 5);
    console.log(JSON.stringify(out));
  ' > "$cov"
  printf 'src/payment/checkout.ts 1 10\nsrc/plain.ts 1 10\n' > "$chg"
  printf 'src/payment/**\n' > "$crit"
  run compute_diff_coverage "$cov" "$chg" 90 85 95 90 "$crit"
  [ "$status" -eq 1 ]
  # Aggregate (5+10)/20 = 75% < 90 → #600 verdict blocks.
  printf '%s\n' "$output" | grep -q 'RESULT 15 20 75'
}

# A high-risk file with 90% cannot be averaged above 95 by a 100% neighbour.
@test "AC-606-05: critical file cannot hide behind a well-covered neighbour" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" crit="$TMP/critical"
  node -e '
    const mk = (p, cov) => {
      const statements = {}, s = {};
      for (let i = 0; i < 10; i++) {
        statements[String(i)] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
        s[String(i)] = i < cov ? 1 : 0;
      }
      return { path: p, statementMap: statements, s, branchMap: {}, b: {}, fnMap: {}, f: {} };
    };
    const out = {};
    out["/abs/repo/src/payment/checkout.ts"] = mk("/abs/repo/src/payment/checkout.ts", 9);
    out["/abs/repo/src/plain.ts"] = mk("/abs/repo/src/plain.ts", 10);
    console.log(JSON.stringify(out));
  ' > "$cov"
  printf 'src/payment/checkout.ts 1 10\nsrc/plain.ts 1 10\n' > "$chg"
  printf 'src/payment/**\n' > "$crit"
  run compute_diff_coverage "$cov" "$chg" 90 85 95 90 "$crit"
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" | grep -q 'BELOW_THRESHOLD src/payment/checkout.ts'
}

# ============================================================
# #606 §10.2 part 3: module coverage must not DECLINE.
# Low-risk files may use a lower threshold, but the module's overall coverage
# must not go DOWN versus a frozen baseline. A missing baseline or no changed
# file in a baselined module is a no-op (backward compatible with #600/#606-01).
# ============================================================
mk_cov_module() {
  local out="$1" p="$2" covered="$3"
  node -e '
    const [p, covered] = process.argv.slice(1);
    const statements = {}, s = {};
    for (let i = 0; i < 10; i++) {
      statements[String(i)] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
      s[String(i)] = i < Number(covered) ? 1 : 0;
    }
    console.log(JSON.stringify({ [p]: { path: p, statementMap: statements, s, branchMap: {}, b: {}, fnMap: {}, f: {} } }));
  ' "$p" "$covered" >> "$out"
}

@test "AC-606-07: module coverage below frozen baseline is BLOCKED" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" base="$TMP/baseline.json"
  rm -f "$cov"
  mk_cov_module "$cov" "/abs/repo/src/payment/checkout.ts" 9
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  printf '{"modules":{"src/payment":95}}\n' > "$base"
  run compute_module_coverage_decline "$cov" "$chg" "$base"
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" | grep -q 'DECLINE src/payment'
}

@test "AC-606-07: module coverage at/above baseline passes" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" base="$TMP/baseline.json"
  rm -f "$cov"
  mk_cov_module "$cov" "/abs/repo/src/payment/checkout.ts" 10
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  printf '{"modules":{"src/payment":95}}\n' > "$base"
  run compute_module_coverage_decline "$cov" "$chg" "$base"
  [ "$status" -eq 0 ]
}

@test "AC-606-07: missing baseline is a no-op (backward compatible)" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt"
  rm -f "$cov"
  mk_cov_module "$cov" "/abs/repo/src/payment/checkout.ts" 9
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  run compute_module_coverage_decline "$cov" "$chg" "$TMP/no-such-baseline.json"
  [ "$status" -eq 0 ]
}

@test "AC-606-07: changed file outside baselined module is a no-op" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" base="$TMP/baseline.json"
  rm -f "$cov"
  mk_cov_module "$cov" "/abs/repo/src/plain.ts" 9
  printf 'src/plain.ts 1 10\n' > "$chg"
  printf '{"modules":{"src/payment":95}}\n' > "$base"
  run compute_module_coverage_decline "$cov" "$chg" "$base"
  [ "$status" -eq 0 ]
}

@test "AC-606-07: unreadable coverage fails closed (exit 2)" {
  local chg="$TMP/chg.txt" base="$TMP/baseline.json"
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  printf '{"modules":{"src/payment":95}}\n' > "$base"
  run compute_module_coverage_decline "$TMP/nope.json" "$chg" "$base"
  [ "$status" -eq 2 ]
}

@test "AC-606-07: touched baselined module with no coverage data fails closed" {
  local cov="$TMP/cov.json" chg="$TMP/chg.txt" base="$TMP/baseline.json"
  rm -f "$cov"
  # Coverage has only an unrelated file; the changed file's module has no entries.
  mk_cov_module "$cov" "/abs/repo/src/plain.ts" 10
  printf 'src/payment/checkout.ts 1 10\n' > "$chg"
  printf '{"modules":{"src/payment":95}}\n' > "$base"
  run compute_module_coverage_decline "$cov" "$chg" "$base"
  [ "$status" -eq 2 ]
  printf '%s\n' "$output" | grep -q 'ERROR unmeasurable_module'
}

# AC-606-07: the gate-5 caller must fail CLOSED on ANY nonzero checker status,
# not just 1 (decline) and 2 (unmeasurable). A checker that cannot start (node
# missing => 127) or crashes must block, never silently pass.
@test "AC-606-07: gate-5 blocks on any nonzero module-coverage checker status" {
  local g5="$REPO_ROOT/githooks/gate-entries/gate-5-entry.sh"
  # The MOD_COV_RC decision chain must include a catch-all nonzero branch.
  run grep -n 'MOD_COV_RC.*-ne 0' "$g5"
  [ "$status" -eq 0 ]
  # There must be no narrow '-eq 2'-only branch left that would let 127/126 pass.
  run grep -n 'MOD_COV_RC.*-eq 2' "$g5"
  [ "$status" -ne 0 ]
}
