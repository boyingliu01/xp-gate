#!/usr/bin/env bats
# @test REQ-722
# @intent Gate 6 对 architecture.yaml 只做存在性检查，archlint 从不消费它。
#         项目写了层边界配置，Gate 6 完全不校验分层，却报告全绿 ——
#         **门禁为从未测量过的维度背书**。
#
#         本 issue 最严重的部分不是"漏检"，而是 Gate 6 在配置缺失时
#         **主动教用户写一份无效配置**（顶层 `layers:`，archlint 0.16.0
#         静默忽略），形成完整链路：
#           阻断提交 → 教写无效配置 → 用户照做 → 提交通过 → 以为分层已校验
#
#         修复只做一件事：让 Gate 6 如实报告"分层未校验"，
#         不实现分层检测本身（那属 ARCH-03/05/15）。
# @covers AC-722-01, AC-722-02, AC-722-03, AC-722-04, AC-722-05, AC-722-06
#
# AC-722-05 (no regression in the existing Gate 6 tests) is covered by this file
# plus the pre-existing issue-602 / issue-630 suites: they assert the Java and Go
# arms still judge by PIPESTATUS and still report a skip reason. It is listed
# here because a requirement with no claiming test is the same drift this issue
# is about — a promise nobody verifies.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # #798: the code these cases extract/scan lives in gate-entries/, so
  # PRE_COMMIT holds the CONCATENATED chain in one temp file. Anchored to
  # pre-commit alone the slices are empty and the cases fail on an
  # anti-vacuity guard rather than on real behaviour.
  PRE_COMMIT="$(mktemp)"
  cat "$REPO_ROOT/githooks/pre-commit"       "$REPO_ROOT/githooks/gate-driver.sh"       "$REPO_ROOT"/githooks/gate-entries/*.sh 2>/dev/null > "$PRE_COMMIT"
  TEST_DIR="$(mktemp -d)"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$TEST_DIR"
}

# ---------------------------------------------------------------------------
# AC-722-04: Gate 6 不再教用户写无效配置
#
# 这是本 issue 的入口缺陷。Gate 6 在配置缺失时打印的推荐示例是顶层 `layers:`，
# 而 archlint 0.16.0 对该键静默忽略（见设计文档 §2.2 的 7 组实测）。
#
# 断言用 CODE 而非注释：旧的示例若只出现在解释"为什么删掉它"的注释里，
# 那不是缺陷复发。所以先剥掉注释行再匹配 —— 与 #602 的做法一致。
# ---------------------------------------------------------------------------
@test "#686 AC-722-scenario: the scenario gate 6 runs the JS layer checker (no shell twin)" {
  # S6: gate-6-entry.sh and gate-6-layers.sh are gone; the scenario path's
  # gate 6 (gate-runner.js) must reference the JS checker so declared layers
  # stay enforced. A presence check alone was the original bug; here the
  # checker file must exist and gate-runner must call it.
  [ -f "$REPO_ROOT/src/npm-package/lib/gate-6-layers.js" ]
  run grep -F "gate-6-layers.js" "$REPO_ROOT/src/npm-package/lib/gate-runner.js"
  [ "$status" -eq 0 ]
}

@test "#686 AC-722-06: the layer checker still does not delegate to archlint" {
  # This guard used to assert that archlint was still 0.16.x, because the design
  # leaned on a measured fact about THAT version: 0.16.0's `layer_violation`
  # detector returns zero findings under every configuration (#728). If upstream
  # ever fixed it, the reasoning would be stale and someone had to look.
  #
  # They did look, and the answer changed the design rather than the version:
  # `gate-6-layers.sh` now implements the check itself and never invokes
  # archlint at all -- measured, `grep` for an invocation in that file returns
  # nothing, and its header states why (`#728 is not a configuration bug we can
  # wait out`). The version pin was therefore guarding an assumption the code no
  # longer makes, and it has been red since archlint 0.17.1 landed.
  #
  # The assumption that MATTERS now is the one that made the rewrite necessary:
  # the checker must not quietly go back to depending on the detector. That is
  # what this asserts, and it fails for the same reason the old one did -- the
  # design underneath has changed and nobody has re-read it.
  local checker="$REPO_ROOT/src/npm-package/lib/gate-6-layers.js"
  [ -f "$checker" ] || { echo "gate-6-layers.js is missing"; return 1; }

  local invocations
  invocations=$(grep -vE '^[[:space:]]*#' "$checker" \
    | grep -cE '(^|[[:space:]])(npx[[:space:]]+)?archlint([[:space:]]|$)' || true)
  [ "$invocations" -eq 0 ] || {
    echo "gate-6-layers.js now invokes archlint $invocations time(s)."
    echo "This checker exists BECAUSE archlint's layer_violation detector returned"
    echo "zero findings under every configuration (#728). If that is no longer true,"
    echo "re-read docs/plans/2026-11-07-gate-6-layer-enforcement-design.md and decide"
    echo "whether this file should delegate -- do not leave both paths live."
    return 1
  }
}
