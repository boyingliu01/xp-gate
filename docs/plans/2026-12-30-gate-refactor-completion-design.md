# xp-gate 质量门禁体系重构收尾设计（2026-12-30）

- 状态：已完成（S1–S4 已实现；2026-12-30 设计评审通过，2027-01-02 补齐 S4 的 report-sanitizer、单一 baseline 清单与文档状态更新）
- 依据：`docs/plans/2026-12-23-gate-system-refactor-design.md`、`docs/plans/2026-12-16-check-gate-orchestrator-design-v3.md`、`.sprint-state/requirements-statement.md`
- 范围：完成 G-* 迁移、raw 全量检查、检查分析策略去重、验证与发布；不重写全部 shell gate 为 TypeScript。

## 1. 需求摘要

用户要求彻底完成质量门禁重构，消除重复实现，避免同类缺陷反复发生。审计发现四项剩余缺口：

1. `check --all` 只在编排层跳过 gate-policy；检查内部 baseline/阈值仍过滤发现，全量盘点不完整。
2. lint baseline、coverage floor 在检查实现与 manifest/gate-policy 两处重复；CCN/architecture/layer/compiler 阈值与基线在检查与 `gate-rules` 间存在多份展示。
3. 用户可见身份仍以旧数字/字母为主（gate-list、scenario verdict、报告键、CLI 示例）。
4. 设计/交接文档状态与本机安装的 hooks 滞后（0.41.160，仍含 main 分支跳过逻辑）。

## 2. 候选方案

### 方案 A：把检查内部所有 baseline/阈值迁入 gate-policy

- 优点：理论上“检查只产出结果、策略层唯一判定”。
- 缺点：gate-1/gate-5/arch/layer/compiler 的内部实现与数百个直接调用测试依赖现有行为；archlint diff 的增量语义、compiler 的逐文件 baseline 语义需要重写；直接调用 shell entry 的行为会改变，需要大规模测试迁移；风险超出一次收尾 sprint。
- 结论：**不选完整迁移**。

### 方案 B：统一为 check-local analysis + gate-policy 只做 blocking，同时清理重复声明（推荐）

- 每个现有分析策略只有一个所有者：
  - gate-policy：`blocking: block|warn|report`（及未来 manifest 声明的通用 policy 字段）；
  - check-local analysis：lint baseline、coverage floor/diff coverage、CCN ratchet、architecture/layer baseline、compiler baseline、mock density 阈值。
- 检查返回规范化 CheckResult（findings/status/metrics）；check-local 只分类发现，不写 gate PASS/FAIL/BLOCK；gate-policy 对 check 结果应用 blocking。
- 删除 manifest 中重复声明的 lint `boyScout/baseline` 与 coverage `thresholds`。
- 删除重复实现：gate-1 的 baseline 与 gate-5 的 floor 不在检查内重算 manifest 策略；tsc 保持 shared result 单次执行；`gate-rules` 从所有者模块/脚本派生展示并用测试钉住。
- 直接调用 shell gate entry 保持现有分析行为（内部接口），不应用 gate-policy；公开接口仍为 `xp-gate check`/hooks。

### 方案 C：为检查增加 raw 标志但不清理重复策略

- 优点：改动最小。
- 缺点：不满足“消除重复实现”的核心目标，lint/coverage 策略仍在两处，未来缺陷风险保留。
- 结论：不选。

**推荐：方案 B。**

## 3. 目标设计

### 3.1 规范化 CheckResult 与 gate-policy 映射

CheckResult 字段：`check, mode, status, errors, warnings, findings[{file,line,column,severity,rule,message}], metrics, detail, duration_ms`。

- 检查可以因 findings 返回非零退出码；adapter 映射为 CheckResult。检查不得设置 gate 的 PASS/FAIL/WARN/BLOCK，也不得读取 `policy.blocking`。
- gate-policy 映射：`status=error|tool_missing` 或 `errors>0` → 按 blocking 判 FAIL/WARN/REPORT；仅有 warning 默认 advisory（manifest 显式 boyScout/thresholds 时按配置）；全部 not_applicable → SKIP；其余 PASS。
- check-local analysis 在 gated 模式可抑制 baseline 覆盖的 findings、把新违规分类为 error/warning；raw 模式关闭 baseline 抑制与 gate 分类，但保留检测参数（如 CCN warn 阈值、mock density 阈值），输出所有检测到的 findings/metrics。
- `gate-policy` 不读 check-local 阈值/基线；检查不读 manifest blocking。

### 3.2 模式矩阵与数据流

| 模式 | 场景 | gate-policy | check-local | 输出 |
|---|---|---|---|---|
| raw | `check --all` | off | baseline 抑制/gate 分类关闭，检测参数保留 | 全部 check × full；原始 findings/metrics；exit 0；`complete`/`incompleteChecks` |
| gated | pre-commit/pre-push | on | 启用（单实现） | 检查结果交 gate-policy；blocking 裁决 |

- `check --all` 退出 0（完成盘点即 0），状态 `findings/error/tool_missing/not_applicable` 保留；只有调用错误（参数非法、目标缺失/不可读、catalog/manifest 不可加载）非 0。
- raw 只要求 manifest/catalog 与可读目标目录，不读取 baseline/config；malformed baseline 不影响 raw。gated 模式加载/校验 baseline，缺失/非法 fail-closed。
- raw JSON 加入 `complete`（所有 catalog check 均执行且无 error/tool_missing/missingResults）与 `incompleteChecks`，消费方不得把 complete=false 当完整扫描。
- 直接在 shell 调用 gate entry 是内部诊断路径，不应用 gate-policy；hooks 必须经 orchestrator（测试断言）；不得作为 gate evidence。
- raw/gated 共用同一检查模块与检测器；模式通过 orchestrator/runner 传递的显式 env/option 控制，不由检查自行猜测。

### 3.3 策略所有者与去重

- gate-policy 默认只含 `blocking`；移除 manifest 的 G-LINT `boyScout`/`baseline`、G-COVERAGE `thresholds` 重复字段（gate-policy 仍支持这些通用字段供显式配置使用，但默认不重复检查自有分析策略）。
- Check-local analysis 单实现：
  - lint baseline/coverage floor：保留在 gate-1/gate-5，删除 manifest/gate-policy 重复；gate-1 的失败结果必须至少产生一个 error finding（若导出的 findings 只有 warning，adapter 补充 synthetic error），保证 gate-policy blocking 仍生效。
  - CCN ratchet：`ccn-ratchet`/gate-3 唯一实现；raw 跳过 baseline，仅用检测阈值输出。
  - architecture/layer：archlint diff/Scan 与 gate-6-layers 唯一实现；raw 跳过 `.architecture-baseline.json`/`.layer-baseline.json` 过滤；raw 的 archlint 使用 scan/零基线输出既有 high/critical 发现。
  - compiler baseline：gate-13 脚本唯一实现；raw 跳过 baseline 比较但仍输出编译器发现。
  - mock density：check-local 阈值产生 advisory warning；硬 mock-layering 违规为 error；检查不硬编码 gate block/warn。
- tsc：独立 check（归属 G-LINT）；raw 执行一次；gated pre-push 由 build-integrity/compiler-strictness 通过 consumes 共享，spawn=1；语义/verdict 不变（身份标签改 G-*）；pre-commit 不调度。
- `gate-rules` 从所有者模块/脚本派生或测试钉住一致；不得独立维护第二份阈值。
- 单一 baseline 清单（`gate-baselines.js` 或等价常量）登记 CCN/architecture/layer/lint/compiler 路径；loader/gate-rules/测试引用；drift 测试断言代码引用路径均在清单。

### 3.4 G-* 身份与报告

- 规范来源：`gate-manifest.json` G-* ids + aliases。旧数字/字母 alias 在 0.41.x 接受，最早 0.42.0 移除；manifest 验证拒绝重复/冲突 alias，确保每个 alias 唯一解析到 G-*。
- 用户可见输出：`gate-list` Gate 列 G-*；scenario verdict `gate G-* = STATUS`；`check`/`--gates` 输出 G-*；CLI help/示例 G-*；`gate-coverage`/`gate-capability`/`gate-rules` 显示 G-* 主身份（旧 alias 可列出）。
- 报告：
  - `check-all` JSON：`schemaVersion:2`；`checks[].gate` 为 G-*；`complete`/`incompleteChecks`；保留 `metrics`；读取端兼容 v1 legacy gate id（映射到 G-*）。
  - quality-status：新写 `reportVersion:"3.0"`，`gates` 使用规范化 G_* 键（如 `G_VERSION`、`G_LINT`、`G_ARCH`）；读取端同时接受 v2.0 legacy `gateN_*`/override keys 作为 fallback；旧报告无需迁移。实现可先写 G_* 键并保留 legacy keys 一段兼容窗口（若采用双写需在实装后注明，测试两者）。
- 内部 shell entry 文件名/env 变量保留旧名，但由 manifest/映射层单一派生；用户可见主身份为 G-*。

### 3.5 安全与完整性

- `report-sanitizer` 应用于报告/JSON 所有嵌套字符串字段（含 message/detail、metrics 字符串、reason 等）：脱敏 secret-scanning 命中值、常见凭据模式（云 key、GitHub token、私钥块、password/token/secret 赋值）和 PII 模式（邮箱、电话号码）；替换为 `[REDACTED]`；sanitizer 异常时字段替换为 `[redacted: sanitizer error]` 并将该 check 标为 error（raw exit 0 + complete=false；gated 按 blocking）。同时对 CLI stdout/stderr/hook 输出应用同一 sanitizer（至少对 findings/messages 输出；实现需覆盖测试）。
- 报告落盘 `.xp-gate/`（本地、gitignored/忽略），CI artifact 访问由 CI 控制；不新增明文 secret/凭据/环境变量值。
- manifest/baseline schema 校验 fail-closed：未知字段/未知 check/负或非有限阈值/重复冲突 alias/非法 baseline 内容在 gated 加载期报错；raw 不解析 baseline。baseline 输入是 policy-adjacent，baseline 变更需测试/评审记录；git 历史为校验链。
- 升级握手：hook 读取 installed registry 的 `GATE_MANIFEST_SHA256` 并传 `--manifest-hash` 给 CLI；缺失/不匹配/旧 CLI 不支持 → fail-closed、非 0、重装提示。升级顺序：发新 package → 安装 → `xp-gate doctor --sync-hooks`；回滚同理重新同步。新增 stale hook/hash mismatch/missing hash/旧 CLI/rollback 测试。
- 本地 hooks 为快速反馈；CI + 分支保护是强制边界，CI 运行同一仓库测试/meta-gate 检查，不依赖本地 hook。

### 3.6 验证与交付

- TDD：每个 slice 先写 failing 测试并保存 RED 输出到 `.sprint-state/phase-outputs/`，再实现。
- 命令：`npx vitest run`、generated registry/deploy-manifest `--check`、`bash scripts/check-hook-mirror.sh`、`CI=true node tests/meta-gate/run.mjs`、`node tests/meta-gate/run.mjs --verify-fixtures`、以及修改/影响的 BATS 套件（gate-6-layers、changed-file-matcher、issue-555、issue-554c、issue-570、issue-903、tsc-shared-spawn-count、typecheck-shared-result、gate-13-shared-tsc-result、scenario-pre-push-default-path、gate-registry、gate-registry-phantom、pre-commit-scenario-hook、hook-orchestrator-startup 等）。
- 三席 Delphi code-walkthrough（3/3 APPROVED）证据绑定最终提交；合并 main 后发布 npm 包并验证版本/标签；同步设计/交接文档状态；记录本机 hooks 同步运维步骤。

## 4. 实施切片

1. **S1 raw 契约与检查行为**：orchestrator/runner 传递 policy mode；`check --all` 进入 raw；为 gate-1（lint）、gate-3（CCN）、gate-5（coverage）、gate-6（arch/layer）、gate-13（compiler）、gate-ML（mock density）加 raw/policy-off 行为；补充 raw/ gated 测试、complete/incomplete、状态保留。
2. **S2 策略去重与契约**：移除 manifest 中 lint/coverage 重复 policy；gate-1/gate-5 单实现边界与失败 finding 契约；gate-policy 规范化映射与 blocking-only 默认；tsc spawn/verdict 回归；baseline schema/清单校验；gate-rules 与所有者一致性测试。
3. **S3 G-* 身份与报告**：manifest alias 冲突校验；gate-list/check/scenario/help 输出 G-*；check-all schemaVersion 2 + metrics/complete；quality-status reportVersion 3.0 + G_* 键与 v2 回退；旧 alias 输入逐项测试；docs 更新。
4. **S4 安全/升级/收尾**：sanitizer 及测试；stdout/stderr 脱敏；升级/回滚握手测试；CI 工作流检查；同步 generated mirrors/deploy manifest；全量测试、Delphi walkthrough、合并 main、发版、文档/hook 同步记录。

## 5. 风险与缓解

- 直接 shell gate entry 测试面广：保持其现有行为，不在本 sprint 改为 gate verdict 入口；只通过 orchestrator 传递 raw 模式；新增测试从公开接口断言。
- 报告键迁移影响 `gate-coverage`/meta-gate：读取端保持 v2 legacy fallback 与 v1/v2 schema 测试；先绿后改，旧报告 fixture 保留。
- G-* 输出迁移影响大量 BATS 断言：集中映射函数/生成器，批量更新测试并保留旧 alias 输入测试；用 meta-gate/corpus 验证。
- baseline 校验/raw 模式互相影响：raw 不解析 baseline，gated 才校验；分别测试 malformed baseline 在 raw 成功、gated fail-closed。
- 本机 hooks/安装版本滞后：作为运维步骤记录并验证，不阻塞代码合并；发版后执行同步并记录版本/命令输出。

## 6. S4 实现记录（2027-01-02）

- `src/npm-package/lib/report-sanitizer.js` + `report-sanitizer.test.js`：递归脱敏报告中的凭据/PII（GitHub/AWS/Stripe/Google/Slack token、PEM 私钥块、password/token/secret 赋值、邮箱、电话 → `[REDACTED]`；单字段异常 → `[redacted: sanitizer error]`）；接入 `check-all-report.js` 的 JSON 报告以及 `check.js` 的 pre-push 报告与 scenario 裁决详情。
- `src/npm-package/lib/gate-baselines.js` + `gate-baselines.test.js`：单一 baseline 路径清单（lint/CCN/architecture/layer/layerContract/warnings/cognitive/coverage/compiler/compilerRawDisabled）；`arch.js`、`baseline.js`、`gate-6-layers.js`、`language-capability-surfaces.js`、`gate-coverage.js`、`init.js` 统一引用；测试断言 JS owner 与 shell 门禁中的路径都在清单内。
- 完成设计文档状态从“待 R2 评审 / 待用户批准”更新为“已完成”。
