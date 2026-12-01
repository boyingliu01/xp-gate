# Delphi 评审：finding 台账 —— 从二值表决到条目化跟踪

**日期**：2026-12-01
**Sprint**：`sprint-20261201-56` / `sprint/2026-12-01-01`
**状态**：**APPROVED** — R2 delphi-review 3 轮达成 3/3 共识（100%）
**基线**：`main @ 68ea2587`（VERSION 0.41.51.0）

> 评审记录：第一稿 5 轮 0/3 全否决（3 critical / 4 major），
> 第二稿逐条修订后 3 轮 3/3 通过（A 9 分、B 9 分、C 9 分）。

---

## 0. 前置事实核对（2026-12-01，动手前重测）

上一稿写于 2026-11-26。此后主干大幅变更，**必须先确认旧结论是否仍然成立**。

### F1. 只读工具能力已上线（commit `5a38938a`）

`scripts/delphi-repo-tools.cjs` 提供 `read_file` / `grep` / `list_files`，
`converseWithTools` 最多 8 轮工具调用，路径锁定在仓库根内（`resolveInRepo`）。
已在 `delphi-external-review.cjs:750` 实际接线（`withRepoTools`）。

**它解决了什么**：commit 信息记录，29 批 246 文件重构中 feasibility 席位
**0 通过**，几乎每次拒绝都是"代码消失了"，而代码只是移到了批次外的文件。
工具让席位**能查证**而不是推断。

**它没有解决什么**（本 sprint 仍然成立的依据）：

| 原问题类 | 描述 | 工具能力能否解决 |
|---|---|---|
| A 类 | 问题已修，席位仍投 REQUEST_CHANGES | ❌ 能查证已修，但结果仍以"反对票"回流，不进入结构 |
| B 类 | 被证伪的条目反复出现 | ❌ 本次能查证，但结论不落盘，下批从头再来 |
| C 类 | 席位无法验证只能推断 | ✅ **已解决** |

### F2. ADR-0005：B 类问题的真实证据

`docs/adr/0005-delphi-review-findings-that-do-not-reproduce.md`（2026-11-26 Accepted）
记录**16 条**"推理合理、实测不成立"的发现，并明确写着：

> 在下一次评审中会被**重新提出**——因为评审每次看到的都是同一份代码。

其 Consequences 要求"每批走查结束时，把驳回条目追加到本表"——**这是纯手工的证伪冻结**。
本 sprint 要做的，正是把这个手工流程变成机制。该表同时是本设计 §4 的**校准标注集**。

### F3. 共识算法与门禁未变

- `plugins/dsh/src/delphi.ts`：`approvals / validCount`，阈值 90%，`REQUIRED_EXPERTS = 3`
- `githooks/lib/validate-code-walkthrough.cjs:596`：`ratio < 0.90` → BLOCK

用户决策（2026-11-27）：**工具与门禁同为 3/3，不提供阈值开关。**

### F4. 席位 prompt 不认识工具

`delphi-prompts.cjs` 的 `SYSTEM_PROMPTS` 三个角色**从未提及** `read_file`/`grep`/`list_files`；
`buildSystemPrompt` 只拼接角色 prompt + mode focus。工具靠模型自发调用。

> 这是本设计的机会点（S2）：既然要改 prompt，应同时告知席位工具的存在与使用时机。

---

## 1. 问题陈述

**多轮迭代的成本来自"某个席位投了反对票"这个二值信号。**

`parseVerdict` 只认 `APPROVED` / `REQUEST_CHANGES`。一个席位在 Round 1 指出的 5 个真问题
即使全部修复，它下一轮仍然只会说 `REQUEST_CHANGES`——系统无法区分：

- "还有**新**问题"
- "还是那批**旧**问题，只是没给重测材料"

**不采用同视角 2:1**：缺陷存在**相关性**，三个模型同视角会一起漏掉同一个盲区；
多数投票压随机误差，压不了系统性盲区。ADR-0004 实测的两处数据丢失均由**单席位、单轮次**
命中——单点发现，不需要多数同意。三视角正交是这套机制唯一不可替代之处。

---

## 2. 方案

### 2.1 一条 finding

```jsonc
{
  "id": "TC-01",                  // 由匹配器分配，模型自报的 id 一律忽略
  "seat": "technical",            // 第二个席位重报时变 "multi"
  "severity": "critical",         // critical | major | minor
  "title": "prepare 阶段 catch 硬编码 restorePyproject(path, false)",
  "location": "src/mutation/runners/mutmut-runner.ts",  // 归一化路径，剔除行号
  "keywords": ["restorepyproject", "pyproject", "catch"],
  "fix": "写入失败时不得删除用户备份",
  "status": "open",               // open | resolved | disproved
  "evidence": { "kind": "file", "path": "src/x.ts", "lineRange": [10, 20], "expectPattern": "..." },
  "statusChangedAtRound": 1,
  "candidateOf": "TC-01"          // 可选：落在阈值附近时的疑似归属，供人工判断
}
```

### 2.2 ID 稳定性：确定性匹配器 + 标注集校准

**标题是自然语言**，中文措辞、标点、代码引用的任何微调都会改变哈希；哈希一变，
冻结**静默失效**——没有报错，只是轮次悄悄变多。

| 步骤 | 规则 |
|---|---|
| 1 | 路径相同 **且** 关键词 Jaccard ≥ 0.5 → 同一条目，沿用原 ID |
| 2 | 路径相同、关键词无交集、Dice ≥ 0.75 → 重新表述，沿用原 ID 并累加关键词 |
| 3 | 落在阈值附近（Jaccard 0.4–0.5 或 Dice 0.65–0.75）→ **新建条目**，记录 `candidateOf` 指向疑似原条目，**不强制沿用** |
| 4 | 都不满足 → 新条目，分配该席位下一序号 |
| 5 | 模型自报 id 忽略 |

**关键词**：反引号片段 + ASCII 标识符（长度 ≥ 4，去停用词），小写化。
**中文正文不参与匹配**——中文分词本身不稳定，正是漂移源。主键是路径（ASCII）。

**两个硬约束**：

- 关键词 < 2 个时不得按 Jaccard 判同（单关键词的 Jaccard 只有 0 或 1）。
- 已 `disproved` 的条目换路径时若 Dice ≥ 0.9，`MatchOutcome.matchingDisproved`
  浮出原条目，调用方必须显式决策。

**阈值校准**（评审要求）：

- 标注集：ADR-0005 的 16 条（负样本，"应判同一缺陷"）+ ADR-0004 的 8 条真缺陷（正样本，"应判不同缺陷"）
- 0.5 / 0.75 / 0.9 标记为**待校准基线**，不是已验证值
- 实现前先跑标注集，报告 precision / recall 与误合并、漏合并清单
- 边界测试：Jaccard 0.49 / 0.51、Dice 0.74 / 0.76

### 2.3 状态转换

| 从 | 事件 | 到 | 约束 |
|---|---|---|---|
| `open` | commit 证据 | `resolved` | commit 必须是 HEAD 祖先 |
| `open` | command 证据且退出码符合 | `disproved` | 命令由系统执行 |
| `open` | file 证据且系统校验通过 | `disproved` | 系统匹配正则 |
| `resolved` | 下轮同路径同关键词再现 | `open` | **允许 reopen**：修复可能被回退 |
| `disproved` | 再现 | 保持 `disproved` | 仅记 `reopenedDisproved` 候选供显式复核——**记录但不放行，不阻断** |
| 同轮两席位报同一条 | — | 合并 | 保留先出现 ID，`seat = "multi"` |
| 严重度被改高 | — | 采纳高值 | **只升不降** |

### 2.4 证伪：三种结构化证据，全部由系统校验

**反模式**：`disprove(id, evidence: "我测过了")`——审的人给自己放行。

证据形态白名单（自由文本直接拒绝）：

**1. `command`**
```
{ kind:"command", command, expectExit, cwd }
```
- 系统**执行**命令，输出由系统捕获（不采信编排者转述）
- 退出码必须等于 `expectExit`，否则证伪不成立，条目保持 `open`
- 超时 30s → 视为**未执行**，不是证伪成立（"没测" ≠ "证伪"）
- `cwd` 必须在仓库根内，越界拒绝

**2. `file`**
```
{ kind:"file", path, lineRange:[a,b], expectPattern }
```
- 系统读取该文件该行范围并匹配正则
- 不匹配 → 证伪不成立
- 路径必须在仓库根内

**3. `commit`**
```
{ kind:"commit", commit, path, symbol }
```
- 校验 commit 存在且是 HEAD 祖先
- 校验该 path 在该 commit 中确实包含该 symbol
- 任一不满足 → 证伪不成立

**ADR-0005 映射示例**（证明三种形态是必要的，不是冗余）：

| ADR-0005 条目 | 形态 |
|---|---|
| C# 引号配对 | `command`（跑解析验证花括号清除） |
| PHP heredoc 保留 | `command`（跑既有测试） |
| `parseArgs` 死循环 | `command`（有限迭代） |
| `\|\| 0` 键永不为 undefined | `file`（`analyzeWarningsForFiles` 预置逻辑） |
| `DEFAULT_PROMPT_BUDGET_BYTES` 有 TDZ | `file`（模块求值位置） |
| `lizard` 应 BLOCK | `file`（引用 AGENTS.md 约定行） |
| `findDuplicateModel` 大小写 | `file` + `command`（既有测试） |

**审计**：每次 disprove 追加到 `.sprint-state/delphi-disprovals.log`，
含时间、findingId、证据类型、校验命令/路径、实际校验结果。

**已知残余风险（诚实承认）**：`command` 仍可构造 `true` 这类恒返回 0 的假命令；
`file` 可指向看似相关但无关的代码。完全消除需独立复核者，用户已决定不引入额外人工。
缓解是**三种形态都必须经系统校验 + 审计留痕**。

### 2.5 收敛判据：3/3 且无阻断条目

```
新共识 = 全部席位 APPROVED（3/3，与门禁一致） AND 无 open 的 critical/major 条目
```

`consensus_ratio` **计算方式一字不改**（`approvals / validCount`），门禁 `≥0.90` **不改**。
条目化**只影响"何时可以停止询问"**，不影响"什么叫通过"。
`findings[]` 是诊断信息，**不参与门禁判定**。

### 2.6 席位释放与召回

已 APPROVED 且其条目全清的席位，下一轮**不重问**（`released: true`）。

**召回触发**：

- 任意一轮出现**新的 open critical** → 召回全部被释放席位
- **major 升级为 critical** 同样触发召回
- multi-seat 条目只要其中任一席位被释放且该条目为 open critical，召回该席位

**安全约束**：释放只影响"是否重问"，不影响共识计数；被释放席位沿用上轮 APPROVED 票。
必须钉住：**释放不能把原本 REQUEST_CHANGES 的席位变成 APPROVED**。

### 2.7 最小落盘

评审结束时写出 `findings[]` 到证据文件。**只写，不改门禁校验逻辑。**

目的：让匹配器可以用真实评审数据验证，并让 §2.2 的校准可持续进行。
**没有这一步，本 sprint 产出的是"不可观测的系统"。**

---

## 3. 分期

| 阶段 | 文件 | 内容 |
|---|---|---|
| S0 | **新增** `plugins/dsh/src/delphi-finding.ts` + `.test.ts` | 匹配器、状态机、三种证据类型、类型定义 |
| S1 | `plugins/dsh/src/delphi-run.ts`、`delphi.ts` | 台账 prompt、接入匹配器、释放/召回、端到端测试 |
| S2 | `scripts/delphi-prompts.cjs` | 告知席位工具存在与调用时机（F4） |
| S3-min | 证据文件写出 | 最小落盘，只写不校验 |

**拆到独立 sprint**：门禁侧 `findings[]` 一致性校验（ratio 与 open critical 不得同时为 1.0）。

---

## 4. 验收判据与钉住测试

TDD 先行，实现前必须变红。

| # | 测试 | 钉住 |
|---|---|---|
| T1 | 措辞微调（换标点、加行号、改中文）后 ID 不变 | 匹配器 |
| T1b | 关键词 < 2 时不按 Jaccard 判同 | 防误合并 |
| T1c | 已 disproved 条目换路径重报 → `matchingDisproved` 浮出 | 防绕过冻结 |
| T1d | 边界：Jaccard 0.49 判不同 / 0.51 判同；Dice 0.74 判不同 / 0.76 判同 | 阈值稳定性 |
| T1e | 阈值附近（Jaccard 0.4–0.5）→ 新建条目且记 `candidateOf`，不强制沿用 | 不确定时保守 |
| T2 | `resolved` 条目下轮不进 open 列表 | 冻结生效 |
| T3 | 自由文本 evidence 被拒绝；退出码不符时证伪不成立 | 证伪严谨性 |
| T3b | 命令超时 → 条目保持 open | "没测≠证伪" |
| T3c | `file` 形态 expectPattern 不匹配 → 证伪不成立 | 系统校验 |
| T3d | `commit` 形态 symbol 不存在 → 证伪不成立 | 系统校验 |
| T4 | 已 APPROVED 且条目全清的席位被释放 | 释放 |
| T5 | **REQUEST_CHANGES 席位不会因释放变成 APPROVED** | 释放安全性 |
| T6 | 黄金测试：默认路径行为与今天一致 | 回归底线 |
| T9 | 新 open critical → 已释放席位被召回 | 召回 |
| T9b | major 升级为 critical 也触发召回 | 召回归属 |
| T10 | disprove 的 cwd 越界被拒绝 | 沙箱 |
| T11 | 端到端：已修 finding 不再重复阻断 | A 类解决 |
| T12 | 端到端：驳回条目可冻结，跨轮不再阻断 | B 类解决 |
| T13 | 端到端：释放/召回不改变 3/3 门禁语义 | 门禁不变量 |
| T14 | disproved 条目再现 → 记 `reopenedDisproved`，状态仍 disproved，不阻断 | 状态语义 |
| T15 | 标注集校准：ADR-0005 16 条 + ADR-0004 8 条，输出 precision/recall 与误合并漏合并清单 | 阈值可验证 |

**T6 说明**：不用"逐字节一致"（模型非确定性使其不可达），用**快照/黄金测试**
钉住"默认路径下我们的代码行为"。

---

## 5. 非目标

- ❌ 三席位改同视角 2:1（§1 已论证）
- ❌ 改共识阈值（工具与门禁同为 3/3）
- ❌ 自动修复代码
- ❌ 跨 sprint 条目持久化（ADR-0005 那张表是人工知识库，本机制**不替代**它）
- ❌ 改只读工具的能力边界（`delphi-repo-tools.cjs` 沙箱已由既有测试覆盖）

---

## 6. 成功判据

| 判据 | 测量 |
|---|---|
| 同类评审平均轮次下降 | ADR-0004 那类"已修但席位不改票"场景前后对比 |
| 证伪条目不再反复占用轮次 | 同一 ID 不得跨 2 轮重复作为阻断理由 |
| 默认行为零回归 | T6 黄金测试绿 + 现有 delphi 测试全绿 |
| 门禁未放宽 | `consensus_ratio` 门槛仍 0.90 |
| 匹配器可观测 | 标注集 precision/recall 有数字；工具调用次数可从 findings 元数据读出 |

---

## 7. 已知局限

| 局限 | 缓解 |
|---|---|
| `command` 可被 `true` 类假命令绕过；`file` 可指向无关代码 | 三形态均经系统校验 + 审计留痕；列入文档 |
| 端到端输出无法逐字节回归 | T6 钉代码行为，不钉模型输出 |
| 关键词匹配对纯中文标题效果差 | 主键是路径（ASCII） |
| 工具能力已解决 C 类，A/B 类仍需本机制 | §F1 已逐类论证 |

---

## 8. 参考

- `docs/adr/0004-walkthrough-at-one-third-consensus.md` — 六轮票型，1/3 共识
- `docs/adr/0005-delphi-review-findings-that-do-not-reproduce.md` — 16 条证伪条目，B 类真实证据，也是本次**校准标注集**
- `scripts/delphi-repo-tools.cjs` — 只读工具能力（commit `5a38938a`）
- `plugins/dsh/src/delphi.ts:280-315` — 当前共识计算
- `githooks/lib/validate-code-walkthrough.cjs:596` — 门禁 0.90
