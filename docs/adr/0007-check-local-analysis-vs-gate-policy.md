# ADR-0007: Check-local analysis owns tool ratchets; gate policy owns blocking

- 日期：2026-12-30
- 状态：已采纳（Sprint `sprint-20261230-27`）
- 相关设计：`docs/plans/2026-12-30-gate-refactor-completion-design.md`
- 相关需求：`.sprint-state/requirements-statement.md`

## 背景

2026-12-23 的门禁体系重构建立了单清单、G-* 身份、orchestrator 场景和
检查/门禁两层模型，但收尾时发现两个未解问题：

1. `check --all` 只在编排层跳过 `gate-policy`，检查实现内部仍执行
   baseline/阈值判定，baseline 掩盖的既有发现不会出现在全量盘点中。
2. lint Boy Scout baseline 同时在 gate-1 shell 与 gate-policy 中实现，
   coverage floor 同时在 gate-5 与 manifest/gate-policy 中实现；同一
   分析策略存在两份实现/真源。

## 决策

采用“检查分析策略 + 门禁阻断策略”两层所有者划分：

- **check-local analysis** 拥有工具原生的检测阈值与基线（lint baseline、
  coverage floor/diff coverage、CCN ratchet、architecture/layer baseline、
  compiler baseline、mock density 阈值），每个策略只有一个实现，位于对应
  检查模块/脚本。
- **gate policy** 拥有最终 `blocking: block|warn|report` 判定（以及显式声明的
  通用 `thresholds`/`boyScout` 配置）；默认 manifest 只保留 blocking，删除
  lint baseline 与 coverage floor 的重复声明。
- 检查返回规范化 CheckResult（findings/status/metrics），check-local 只做
  分析分类，不设置 gate 的 PASS/FAIL/WARN/BLOCK，不读取 `policy.blocking`；
  gate-policy 对检查结果应用 blocking。
- `xp-gate check --all` 使用 raw（policy-off）模式：关闭 baseline 抑制与
  gate 分类，保留检测参数，输出所有检测到的 findings/metrics，exit 0；
  顶层 `complete`/`incompleteChecks` 标识盘点完整性。
- 直接执行 shell gate entry 保持内部诊断行为，不应用 gate-policy，不是公开
  门禁接口；hooks 只通过 orchestrator。
- tsc 保持独立 check（归属 G-LINT），raw 执行一次；gated pre-push 由
  build-integrity/compiler-strictness 通过 consumes 共享结果，spawn=1，
  既有 verdict 语义不变。

## 被否决的备选方案

### 方案 A：把检查内部所有 baseline/阈值迁入 gate-policy

理论分离最彻底，但需要重写 archlint diff 的增量语义、compiler 逐文件
baseline、gate-5 多语言 coverage 判定，并迁移数百个直接调用 shell entry
的测试；直接调用行为变化大，风险超出收尾 sprint，且会延迟 G-* 修复。

### 方案 C：只加 raw 标志，不清理重复策略

改动最小，但 lint/coverage 策略仍在两处，正是历史上导致漏检/假通过和
反复修补的根因，不满足用户“消除重复实现”的目标。

## 影响

- 正向：每个分析策略单一所有者、单一实现；`check --all` 成为真正的
  policy-free 全量盘点；gate-policy 只负责 blocking，避免两处判定漂移。
- 代价：check-local analysis 的分类（error/warning）仍由检查模块产生；
  “门禁规则全部集中在 gate-policy”这一更激进的模型延期到未来版本。
- 迁移：G-* 作为用户可见主身份，旧数字/字母只作输入 alias（0.41.x 兼容，
  最早 0.42.0 移除）；报告使用 G_* 规范键并提供 legacy 回退读取。
