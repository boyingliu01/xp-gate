#!/usr/bin/env bats
# @test REQ-606
# @intent 指南 §10.2 风险分级：高风险目录（如支付/鉴权）的变更行覆盖率门槛应高于
#         普通目录。复用 Gate M 已有的 `.mutation-critical-paths` glob 清单作为风险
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
