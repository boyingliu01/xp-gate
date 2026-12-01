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
@test "#686 AC-722-04: the config-missing hint no longer recommends top-level layers:" {
  [ -f "$PRE_COMMIT" ]

  # Isolate the config-missing block: from "ARCHITECTURE CONFIG MISSING" to the
  # closing "exit 1". Any `layers:` echo inside it teaches an invalid format.
  _block="$(sed -n '/ARCHITECTURE CONFIG MISSING/,/^      exit 1$/p' "$PRE_COMMIT")"
  [ -n "$_block" ]

  _code="$(printf '%s\n' "$_block" | grep -vE '^[[:space:]]*#')"

  # The defect shape: an echo line that PRINTS `layers:` as a YAML mapping key,
  # i.e. the whole echo body is whitespace + `layers:` and nothing else. A line
  # that merely MENTIONS the word while warning against it (the corrective note
  # this fix adds) must not trip the assertion — that note is the point.
  if printf '%s\n' "$_code" | grep -qE '^[[:space:]]*echo[[:space:]]+"?[[:space:]]*layers:[[:space:]]*"?[[:space:]]*$'; then
    echo "the config-missing hint still prints a top-level 'layers:' mapping"
    echo "--- offending block ---"
    printf '%s\n' "$_code"
    return 1
  fi

  # And it must not print the nested form that only exists to fill that key:
  # `- name: api` / `paths: [...]` / `allowed_imports: [...]` are layer entries,
  # and their presence means the hint is still teaching the invalid schema even
  # if the `layers:` line itself were reworded.
  if printf '%s\n' "$_code" | grep -qE '^[[:space:]]*echo[[:space:]]+.*allowed_imports:'; then
    echo "the config-missing hint still prints layer entries (allowed_imports:)"
    return 1
  fi

  # It must still say something actionable, and must warn that layers are not
  # enforced. A hint that merely deletes the example leaves the user with no path.
  printf '%s\n' "$_code" | grep -qE '\.archlint\.yaml'
  printf '%s\n' "$_code" | grep -qiE 'not enforced|NOT enforced|未被校验|不校验|not checked'
}

# ---------------------------------------------------------------------------
# AC-722-01 / AC-722-02: 终端输出必须自身无法被误读
#
# 用户通常只看终端，看不到 quality report 里的 reason。仅加一行 WARN 然后
# 照常打印 "Architecture validation passed"，读者仍会以为分层已被管。
#
# 用机器可读标记而不是散文（评审意见 A-2/T-02）：措辞微调或本地化都不会
# 让守卫失效，而守卫失效会让这个 bug 静默复活。
# ---------------------------------------------------------------------------
# AC-722-01 was originally "a declaring repo prints [WARN:LAYERS_UNCHECKED]",
# because the honest message then was "nothing looks at this config". #691/#728
# changed the fact, not the requirement: the config IS read now, by
# gate-6-layers.sh, so printing "layers are unchecked" became the misleading
# statement. Asserting the old marker would have pinned a defect in place.
#
# What must still hold is the property the marker existed to protect: a repo that
# declares layer boundaries must never be told the dimension was measured when it
# was not. That now means the gate actually runs the checker rather than merely
# noticing the file.
@test "#686 AC-722-01: layers-declared runs the checker, and does not claim it was unmeasured" {
  # The config-form probe still gates the whole block.
  run grep -nE 'architecture\.yaml' "$PRE_COMMIT"
  [ "$status" -eq 0 ]

  # The block must invoke gate-6-layers.sh, which is what makes the dimension
  # measured. A presence check alone is the original bug.
  run grep -F 'gate-6-layers.sh' "$PRE_COMMIT"
  [ "$status" -eq 0 ]

  # And the stale wording must be gone: "unchecked" is now false, and a reader
  # who sees it would distrust a gate that is in fact doing the work.
  run grep -F '[WARN:LAYERS_UNCHECKED]' "$PRE_COMMIT"
  [ "$status" -ne 0 ]
}

@test "#686 AC-722-02: a non-covered reason is recorded for the gate" {
  run grep -F 'layers_config_not_enforced' "$PRE_COMMIT"
  [ "$status" -eq 0 ]

  # It must be written into the per-language reason map, which is what makes
  # classify_coverage_reason() treat the dimension as unmeasured.
  run grep -E 'GATE_6_REASON_BY_LANG\[.*\]=.layers_config_not_enforced' "$PRE_COMMIT"
  [ "$status" -eq 0 ]
}

# ---------------------------------------------------------------------------
# AC-722-03: covered 的语义
#
# `classify_coverage_reason` 的 "*)" 分支返回 unknown，所以任何未识别的 reason
# 自动非 covered。这使"断言非 covered"成为恒真 —— 单看这一条没有判别力。
#
# 真正的判别力来自与 AC-722-02 配对：AC-02 证明 reason 确实被写入，
# 本条证明该 reason 的语义是"未测量"而不是"已覆盖"。
#
# 断言精确返回值而不是"非 covered"：若有人把这个 reason 加进 covered 白名单
# （理由可能是"我们已经报告它了"），本条必须变红 —— 报告缺口不等于测量通过。
# ---------------------------------------------------------------------------
@test "#686 AC-722-03: layers_config_not_enforced classifies as unknown, not covered" {
  # Source the function without running the hook: extract it verbatim.
  _fn="$(sed -n '/^classify_coverage_reason()/,/^}/p' "$PRE_COMMIT")"
  [ -n "$_fn" ]

  eval "$_fn"

  run classify_coverage_reason 'layers_config_not_enforced' 'PASS'
  [ "$status" -eq 0 ]
  [ "$output" = "unknown" ]

  # Guard the guard: if the function were replaced by a stub that always returns
  # unknown, the assertion above would pass vacuously. Pin one real covered case
  # and one real mapped case so the function must actually be doing its job.
  run classify_coverage_reason '' 'PASS'
  [ "$output" = "covered" ]

  run classify_coverage_reason 'architecture_not_configured' 'SKIP'
  [ "$output" = "tool_missing" ]
}

# ---------------------------------------------------------------------------
# AC-722-06: 版本护栏
#
# 整个设计依赖「archlint 0.16.0 的 layer_violation 不产出结果」这一实测事实。
# 若上游修复，本设计输出的 WARN 会变成错误的警告。
#
# 这不是防御性代码，而是把一个会过期的假设变成一个会主动报错的假设。
# ---------------------------------------------------------------------------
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
  local checker="$REPO_ROOT/githooks/gate-6-layers.sh"
  [ -f "$checker" ] || { echo "gate-6-layers.sh is missing"; return 1; }

  local invocations
  invocations=$(grep -vE '^[[:space:]]*#' "$checker" \
    | grep -cE '(^|[[:space:]])(npx[[:space:]]+)?archlint([[:space:]]|$)' || true)
  [ "$invocations" -eq 0 ] || {
    echo "gate-6-layers.sh now invokes archlint $invocations time(s)."
    echo "This checker exists BECAUSE archlint's layer_violation detector returned"
    echo "zero findings under every configuration (#728). If that is no longer true,"
    echo "re-read docs/plans/2026-11-07-gate-6-layer-enforcement-design.md and decide"
    echo "whether this file should delegate -- do not leave both paths live."
    return 1
  }
}
