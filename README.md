# XP-Gate

**AI 写的代码，谁来验？**

> AI 写 100 行代码只需 5 秒，但判断这 100 行对不对仍然要人工花 30 分钟。
> XP-Gate 在每次提交、每次推送、每次设计评审上放一道机器门禁，把这 30 分钟压回秒级。

[![npm](https://img.shields.io/npm/v/@boyingliu01/xp-gate?logo=npm&color=cb3837)](https://www.npmjs.com/package/@boyingliu01/xp-gate)
[![npm downloads](https://img.shields.io/npm/dm/@boyingliu01/xp-gate?color=brightgreen)](https://www.npmjs.com/package/@boyingliu01/xp-gate)
[![GitHub stars](https://img.shields.io/github/stars/boyingliu01/xp-gate?style=flat&color=yellow)](https://github.com/boyingliu01/xp-gate/stargazers)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![platform](https://img.shields.io/badge/platform-Linux%20%7C%20WSL%20%7C%20Windows%20%7C%20macOS-lightgrey)]()

[Delphi 评审](./skills/delphi-review) · [Sprint Flow](./skills/sprint-flow) · [变更日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md)

---

## 60 秒看效果（不需要安装）

在一个现有的 Git 仓库里直接跑，**只看不拦**：

```bash
npx @boyingliu01/xp-gate check .
```

你会立刻拿到一份代码体检报告 —— 21 条 Clean Code / SOLID 规则。
**不写任何配置、不装 hook、不碰你的提交。**

```text
━━━ Gate 4: Principles ━━━
✓ No violations found
Files checked: 1    Rules run: 21    Execution time: 4ms
```

默认只跑 `principles`（Gate 4）。想把架构层、复杂度、重复代码也一起体检：

```bash
npx @boyingliu01/xp-gate check . --all
```

觉得有用，再决定要不要把它接到提交上 👇

---

## 装上之后，它替你挡什么

本仓库共 **15 道数字门禁（Gate 0–13，含 12b / 12c）** 挂在 `git commit` / `git push` 上，另有 4 道按需门禁（`python-health` / `test-layers` / `pbt` 等）由 `xp-gate check` 单独调用。

`xp-gate test-layers --gate` 默认只输出 INFO 测量报告（exit 0）。运行 `xp-gate test-layers --gate --block [--cwd <dir>]` 进入阻断模式：仅按当前工作区变更文件归因（exit 0 PASS / 1 BLOCK / 2 ERROR），写独立报告 `.xp-gate/test-layers-block-report.json`，不写/不覆盖测量报告；策略/waiver/mutation 规则与限制见 `docs/CAPABILITIES.md`。

阻断模式支持 `.xp-gate/test-strategy.yml` 的 waiver（`waivers:`，报告中记录 `waiver_count`/`waivers_hit`/`waivers_not_applied`/`waivers_deferred`）以及 `mutation.shared_helpers` + `.xp-gate/mutation-evidence.json` 抽样校验；详见 `docs/CAPABILITIES.md`。

阻断模式还支持 `--e2e`：按 `.xp-gate/test-strategy.yml` 的 `e2e.command` 执行发布前 E2E，记录命令/退出码/耗时/输出摘要，缺命令或执行失败 fail-closed；scope 审计声明（`scope_mismatch`）同样会阻断。

CI/受保护仓库应使用 `xp-gate test-layers --gate --block --base <ref> --artifacts <仓库外绝对目录>`：策略/baseline 从 base 版本读取，覆盖率与 mutation 证据从 `<artifacts>/coverage/lcov.info`、`<artifacts>/mutation-evidence.json` 读取并校验 `artifacts.json`（`head_commit`/`generated_at`）；`--base` 必须配 `--artifacts`。

下面每一条都来自本仓库自己的审计记录（`docs/gate-quality-matrix-2026-11-19.md` §10.4），
不是设想出来的场景：

| 门禁 | 真实拦下的一次提交 | 是不是真问题 |
|---|---|---|
| **Gate 0** | 改了生产源码却忘记升级版本号 | ✅ 是 |
| **Gate 1** | shellcheck 告警数超过空基线 | ✅ 是 |
| **Gate 3** | 一个函数复杂度从 3 涨到 4（加了三元表达式） | ✅ 是 |
| **Gate 12b** | 只改了 canonical 源码，没有同步镜像文件 | ✅ 是 |

> **门禁在拦我，说明它们在工作。**

反过来，这个项目也被自己的门禁坑过：三个门禁看起来一直是绿的，
实际上一次都没真正执行过（[#636](https://github.com/boyingliu01/xp-gate/issues)，详见 CHANGELOG 0.38.126）。
从那以后，每个门禁都必须输出 **PASS / DEBT / SKIP / FAIL 四态**，
**没跑过永远不会被报告成"绿"**。这是 XP-Gate 和"看起来能跑"的工具之间最大的区别。

---

## 安装（三行）

```bash
npm install -g @boyingliu01/xp-gate   # 需要 Node ≥18、Git ≥2.38
cd your-project
xp-gate init                          # 装 Git Hooks + 适配器，即刻生效
```

确认装好了：

```bash
xp-gate doctor        # 诊断安装状态，出问题会告诉你修哪一行
xp-gate check .       # 手动跑一次门禁
```

**装错了怎么办？** `xp-gate uninstall` 会完整回滚，不给你留残留配置。

### 已经装了但被门禁挡得难受？

先别卸载。你可能遇到了最常见的适配问题：

```bash
xp-gate doctor --fix          # 自动修复安装状态
xp-gate baseline create       # 把存量告警记为基线，只拦"新变差的部分"
xp-gate gate-coverage --debt  # 看清哪些门禁没生效、为什么、还欠多少
```

XP-Gate 的设计立场是**不因为存量欠债惩罚你**：基线 + 童子军规则（只能持平或下降），
所以一个 5 万行的老项目也能从今天开始接入，而不是先还一整个月的技术债。

---

## 想参与进来？

这个项目目前是**一个人在写**，但跑得很快 —— 一年 2,188 次提交、121 个已合并 PR。
它需要的不只是代码，下面任何一件都算数：

| 你可以做的 | 从哪开始 |
|---|---|
| 报告门禁的**误报**，这是最有价值的贡献 | [开 issue](https://github.com/boyingliu01/xp-gate/issues/new)（请带复现命令和期望输出） |
| 给一门**新语言**写适配器（Rust / Go / Kotlin / Swift 都还没有） | [CONTRIBUTING.md](./CONTRIBUTING.md) |
| 补文档里说不清的地方 | `docs/` 下任何一个你觉得卡住了的段落 |
| 只是想聊聊"AI 代码质量该怎么管" | [Discussions](https://github.com/boyingliu01/xp-gate/discussions) |

**门禁相关的真实痛点，比漂亮的功能更受欢迎。** 提 issue 前不用读完全部源码。

---

## 这个项目由什么驱动

XP-Gate 由三个反馈环组成：**代码层**（秒级）、**需求层**（分钟级）、**迭代层**（每个 Sprint）。
它的理论源头是 Kent Beck 的极限编程，只是把反馈的驱动力从"人"换成了"机器"。

<details>
<summary><b>展开阅读：三个反馈环的完整设计</b></summary>


</details>

---

## 目录

1. [为什么是极限编程](#为什么是极限编程)
2. [三个反馈环](#三个反馈环)
3. [快速开始](#快速开始)
4. [Sprint Flow 全流程](#sprint-flow-全流程)（反馈环 1–3 的工作流实现）
5. [质量门禁详解](#质量门禁详解)（反馈环 1）
6. [Delphi 多专家评审](#delphi-多专家评审)（反馈环 2·第一步）
7. [语言支持](#语言支持)
8. [AI 技能集成](#ai-技能集成)
9. [配置说明](#配置说明)
10. [贡献指南](#贡献指南)

---

## 为什么是极限编程

1999 年，Kent Beck 在《Extreme Programming Explained》中描述了 12 个极限编程实践。这本书的核心洞见不是"结对编程"或"持续集成"这些具体做法，而是一个更根本的观察：

> **软件开发中最大的成本不是写代码，而是返工。返工的根本原因不是程序员不够聪明，而是反馈太慢。**

传统的反馈周期以**天**为单位（写完代码 → Code Review → QA 测试 → 返工）。极限编程试图把反馈压缩到**分钟**级 — 每次改动都有单元测试告知对错，每轮迭代都有客户验证方向。

AI 辅助编程把这个问题彻底改变了。AI 写完一段代码的速度是**秒级**，但反馈速度仍然以人审阅代码的速度运行 — **分钟级甚至小时级**。反馈循环的瓶颈从"写代码"转移到了"判断代码对不对"。

**XP-Gate 解决的就是这个问题：在 AI 生成代码的速度和人类验证代码的速度之间，构建三个机器驱动的反馈环。**

---

## 三个反馈环

极限编程认为反馈是质量的根本来源。XP-Gate 用三个层层递进的反馈环把这个理念自动化：

```
┌──────────────────────────────────────────────────────────────────┐
│                        三个反馈环                                  │
├──────────────┬──────────────────────┬────────────────────────────┤
│   环 1        │   环 2               │   环 3                      │
│   代码层      │   需求层              │   迭代层                    │
├──────────────┼──────────────────────┼────────────────────────────┤
│ 代码          │ 需求 ↔ 测试           │ 规划 ↔ 复盘                  │
│ ↔ 测试        │                      │                            │
│ ↔ 静态检查    │                      │                            │
├──────────────┼──────────────────────┼────────────────────────────┤
│ 确定性        │ 确定性 + Delphi 评审  │ 数据驱动的                    │
│ 秒级反馈      │ 分钟级反馈 (2 次提交)  │ 迭代级反馈 (每 Sprint)        │
│ 约 90% 闭合   │ 约 80% 闭合           │ 约 55% 闭合                  │
└──────────────┴──────────────────────┴────────────────────────────┘
```

### 环 1：代码层 — "这行代码写得对吗？"

提交代码时自动触发，秒级反馈。**纯确定性规则，零 AI 参与。**

- **Gate 1**: Lint — 代码风格一致
- **Gate 2**: 重复代码 — 不重复造轮子
- **Gate 3**: 圈复杂度 — 逻辑不过度复杂
- **Gate 4**: Clean Code + SOLID — 14 条确定性规则
- **Gate 5**: 单元测试 + 覆盖率 + 文件配对 — 测试写了且写对了
- **Gate 6**: 架构合规 — 不破坏分层
- **Gate 7**: IaC 安全扫描 — 基础设施即代码的漏洞
- **Gate 8**: 密钥扫描 — 不泄露密钥
- **Gate 9**: 构建完整性 — TypeScript 编译、打包、import 检查
- **Gate 10**: SAST 安全扫描 — 代码层安全漏洞
- **Gate 11**: Sprint Flow — 流程合规
- **Gate 12**: 文件卫生 — 冲突标记、语法检查（警告级）
- **Gate 13**: 编译器严格检查 — C/C++/Java 开启更严格的编译告警（仅改动文件）

这个环闭合了约 90%。目标：100%。

### 环 2：需求层 — "这段代码做对了吗？"

需求写成测试，测试约束代码。分两步：

**第一步（AI 参与）：Delphi 多专家匿名评审**

3 位专家使用三个 distinct trimmed executable model IDs，匿名评审需求和设计，必须 ≥90% 一致才能通过。模型 provider、厂商、gateway 和国籍均不受限制，一个 provider 和 token plan 也可以服务三个角色。这一步在**写代码之前**完成，回答"需求是否合理"。基于 RAND 公司 1950 年代开发的 Delphi 方法论，消除锚定效应和单一视角盲区。

**第二步（确定性）：`test-alignment` 引擎**

提交时自动运行，纯 TypeScript 代码：parse `specification.yaml` → parse `@test REQ-XXX` 注解 → 交叉验证每个需求是否有对应的测试，每个验收条件是否有断言。回答"测试是否真的覆盖了需求"。

> **为什么必须有第二步？** Delphi 评审保证需求的质量，但无法保证代码真的实现了需求。AI 可能误读 spec，可能漏写断言，可能让测试通过但语义不对。`test-alignment` 引擎用确定性代码捕捉这个断层。

这个环闭合了约 80%。剩余 20% 缺口：`parseTestFiles()` 中 template literal 测试名称和 `.each()` 变体的正则匹配，见 `src/npm-package/lib/__tests__/test-alignment.test.ts`。

### 环 3：迭代层 — "我们是不是在越做越好？"

一个 Sprint 产生的数据驱动下一个 Sprint 的决策。

- **Boy Scout Rule**：每次修改，警告数不能增加。这是环 3 的微观实现 — 代码质量只进不退。
- **retro 数据**：每个 Sprint 结束时的复盘数据（rework rate, evidence skip 次数, 质量趋势）自动注入下一个 Sprint 的初始化参数。
- **evidence_schema_version=2**：新 Sprint 默认启用严格证据验证，让环 2 的输出真正约束环 3。

这个环闭合了约 55%。剩余缺口：环 3 的数据产量够了，但**自动驱动**下一个 Sprint 的机制还不完善。

> 以上就是三个反馈环的理念。下面来看这些理念如何在真实开发流程中落地实现。

---

## 快速开始

XP-Gate 由 **两个互补的发行渠道** 组成：

| 安装场景 | 你能得到 | 你会错过 |
|----------|---------|---------|
| 只装 npm 包 | Git Hooks + CLI 命令 | AI 对话内工具、技能自动发现 |
| 只装 IDE 插件 | AI 对话内工具 + 技能自动加载 | Git Hooks、提交门禁 |
| 两者都装 | 全部 — 提交门禁 + IDE 集成 | — |

### 第一步：安装 npm 包（必需 — Git Hooks + 全流程基础设施）

**前置条件**：Node.js ≥18.x、Git ≥2.38、bash。**Windows / macOS 同样支持**：hooks 与全部 gate 脚本照常安装；只有「适配器拷贝」这一步依赖 Linux 的 `/proc/self/fd` + Python 3（安全 dir_fd 安装器），在这些平台上会跳过并打印警告。

```bash
npm install -g @boyingliu01/xp-gate
cd your-project
xp-gate init
```

npm 包提供：
- **Git Hooks**（pre-commit 16 道门禁 + pre-push 5 道门禁）— 每次提交/推送自动执行
- **CLI 管理命令**（doctor, baseline, audit, check-alignment 等 20+ 子命令）
- **Skill 安装器**（`xp-gate install-skill` 从包内 `skills/<name>/` 全量复制，无需网络）

### 第二步：安装 IDE 插件（推荐 — AI 对话内质量工具 + 技能自动加载）

**Qoder 插件**：`xp-gate init` 自动检测并部署 Delphi 评审所需的 3 个 Custom Agent，直接消耗 Qoder Credits，无需外部 API。

**OpenCode 插件**：
```json
{ "plugin": ["@boyingliu01/opencode-plugin"] }
```

**Claude Code 插件**：
```bash
/plugin install boyingliu01/xp-gate
```

IDE 插件提供 AI 对话内的质量工具（`gate-check`、`gate-principles`、`gate-arch`）和技能自动加载。不提供 Git Hooks（AI 平台限制）。

> **npm 包 = git enforcement，IDE 插件 = IDE 集成。两者互补，缺一不可。**

### xp-gate CLI 命令速查

| 命令 | 说明 |
|------|------|
| `xp-gate init` | 初始化项目，安装 hooks + adapters |
| `xp-gate doctor [--fix]` | 诊断/自动修复安装状态 |
| `xp-gate bootstrap [--dry-run]` | 一键安装 jscpd, lizard, checkov, gitleaks, semgrep |
| `xp-gate baseline <create\|show\|reset\|diff>` | 管理 lint 基线 |
| `xp-gate check-alignment` | **环 2 核心命令** — 运行需求↔测试对齐检查 |
| `xp-gate check <path>` | 运行 Gate 4 + Gate 6 |
| `xp-gate principles <path>` | 运行 Clean Code + SOLID 检查 (Gate 4) |
| `xp-gate arch` | 运行架构合规检查 (Gate 6；内置规则 + baseline 棘轮，`--use-config` 可选旧配置路径) |
| `xp-gate sprint-status [--json] [--watch]` | 查看 Sprint Flow 进度 |
| `xp-gate sprint-init` | 初始化 Sprint 项目结构 |
| `xp-gate phase-transition <phase>` | 执行 Sprint 阶段转换（含证据验证） |
| `xp-gate retro [--days N] [--json]` | 生成工程复盘报告 |
| `xp-gate crap [--top N] [--threshold N]` | 按 CRAP 分数（复杂度 × 覆盖缺口）排序热点函数 — **仅建议，永不阻断** |
| `xp-gate gate-coverage [--json] [--debt] [--strict]` | 一条命令看清对所有门禁的符合度，输出**四种**状态 PASS / **DEBT** / **SKIP** / **FAIL**。SKIP 必带原因（`hook-only` / `not-applicable`），所以「没跑」永远不会被读成「绿的」；DEBT 给出可量化数字 + 证据路径。制品与 HEAD 不符时标注 **STALE**，绝不把旧提交的结果冒充当前状态 (#636) |
| `xp-gate rework [--top N] [--json]` | 从门禁 journal 汇总返工：首次通过率、返工轮次分布、按规则聚合的阻塞原因 top-N。journal 里没有失败记录时报告 **NOT MEASURABLE** 而非 100% (#651) |
| `xp-gate runtime-journal [--days N] [--json]` | 从 agent 会话日志实测 `AGENTS.md` 运行时纪律：阻塞式 `job_output` 等待（含显式 `wait:true`）、字面 `sleep`、CI 轮询循环、`timeout` 超标、以及 calls/step 批量率 — **仅建议，永不阻断**；找不到日志时报告 **NOT MEASURABLE** 而非 0% (#712) |
| `xp-gate sync-mirrors [--write] [--json]` | 检查并修复 canonical 目录与 npm 包内镜像之间的漂移（`githooks/adapters`、`githooks/lib`、`src/principles`、`src/build-integrity`、`skills`）(#713)。**默认 dry-run**，`--write` 才落盘；按 git **已跟踪**文件集比对，所以 `githooks/lib/__pycache__/` 这类未跟踪产物不会被误报成漂移 |
| `xp-gate audit [--tail \| --stats \| record]` | 查看/记录 gate 审计日志 |
| `xp-gate install-skill <name>` | 从 npm 包内技能目录安装（含 references/templates/scripts） |
| `xp-gate update-hooks` | 更新 Git Hooks 到最新版本 |
| `xp-gate uninstall [--dry-run]` | 完整卸载 xp-gate |
| `xp-gate migrate` | v0.4.x → 清理残留配置 |
| `xp-gate --version` | 查看版本 |

---

### 遗留安装路径（仓库直接克隆 — 适用于开发者或无法使用 npm 的环境）

```bash
git clone https://github.com/boyingliu01/xp-gate.git && cd xp-gate
bash githooks/install.sh
bash githooks/verify.sh
```

---

## Sprint Flow 全流程

极限编程的迭代周期映射到 AI 驱动的 6 阶段流水线：

```
Phase 1       Phase 2       Phase 3       Phase 4       Phase 5       Phase 6
PREP     →    DESIGN   →    BUILD    →    VERIFY   →    SHIP     →    CLOSE
   │             │             │             │             │             │
   ▼             ▼             ▼             ▼             ▼             ▼
worktree      grill-with    ralph-loop    code-walk     PR + merge     UAT +
+ sizing      -docs → R1    + TDD         + QA + retro  + deploy       cleanup
              → batch-      + test-align  + learn       + canary
              grill-me
              → R2 delphi
              (HARD-GATE)
```

> v0.18.0+：Phase 2 DESIGN 使用 grill-with-docs（需求梳理）→ batch-grill-me（批量决策）→ delphi-review 多轮评审。旧版文档中提及的 brainstorming/autoplan 是 v0.17.x 及之前的 Phase 2 流程。

| 阶段 | 名称 | 关键动作 | 对应反馈环 |
|------|------|---------|-----------|
| 1/6 | PREP | worktree 隔离 + 规模评估 | — |
| 2/6 | DESIGN | grill-with-docs → R1 requirements → batch-grill-me → R2 delphi-review (HARD-GATE ≥90% 共识) | 环 2（需求评审） |
| 3/6 | BUILD | ralph-loop (默认) + TDD + test-alignment | 环 1（代码质量） + 环 2（测试对齐） |
| 4/6 | VERIFY | code-walkthrough + QA + benchmark + retro + learn | 环 1（质量验证） + 环 3（复盘数据） |
| 5/6 | SHIP | PR + merge + deploy + canary | — |
| 6/6 | CLOSE | 人工验收 + emergent issues + 清理 | 环 3（Iteration 闭环） |

### 使用方式

```bash
# 启动完整 Sprint
/sprint-flow "开发用户登录功能，支持 OAuth2"

# 指定技术栈
/sprint-flow "开发用户登录" --type web-nextjs --lang typescript

# 查看当前 Sprint 进度
xp-gate sprint-status --watch
```

---

## 质量门禁详解

每次 `git commit` 自动执行 16 道门禁（Gate 0-13，含 12b/12c），每次 `git push` 自动执行 5 道门禁：

> 数字以 `xp-gate gate-list` / `xp-gate gate-capability` 为准，它们是生成的；本文手写，仅作概览。

### 单一清单与 G-* 身份（重构契约）

- **唯一数据源**：`src/npm-package/lib/gate-manifest.json` 声明 gate、check、模式、别名、场景与策略；`githooks/gate-registry.sh`、`check-catalog`、默认 check 配置、`gate-coverage` 标签与 `gate-list` 元数据都由它生成或派生。改动 manifest 后运行 `node scripts/generate-gate-registry.cjs`，`--check` 在提交/CI 中阻断漂移。
- **G-* 身份 + 兼容别名**：manifest 的 `G-*` id 是唯一身份；旧编号/语义别名保持一个版本周期兼容，`xp-gate check <id-or-alias>`、`check --all --exclude`、`XP_GATE_ONLY_GATE`、`XP_GATE_PREPUSH_GATE` 都接受 G-* 形式（含小写）。
- **全量盘点**：`xp-gate check . --all` 跑全部 checks（含 tests/build/coverage），不套门禁策略、默认退出 0，`--json` 输出稳定 finding 的 JSON，`--exclude` 排除项及级联原因都列在报告里。
- **场景与启动校验**：`xp-gate check --scenario pre-commit|pre-push` 是统一总控入口，pre-commit / pre-push 默认都经共享 `githooks/lib/hook-orchestrator.sh` 走该路径；hook 从 `gate-registry.sh` 读取 `GATE_MANIFEST_SHA256` 并传给 CLI，CLI 同时校验生成的 `gate-manifest-hash.json` 信任锚与已安装 manifest 字节，缺失或不匹配时 fail-closed 并提示重装。hooks 只走 orchestrator（legacy 链已删除，S6）；`XP_GATE_SCENARIO_HOOK=0` 不再能降级到 legacy 链——在所有会话（含本地）都被忽略并打印提示。meta-gate 缺陷语料在隔离的本地 fixture 上下文中清除 CI/agent 变量，固定 `XP_GATE_SCENARIO_HOOK=1` 并把本仓库 CLI 传给 fixture（`XP_GATE_CLI`），断言 orchestrator 场景路径的每 gate 裁决行；legacy chain 由 hook 契约测试覆盖。
- **防漏检**：`tests/meta-gate/` 要求每个 G-* gate 至少一个缺陷 fixture（`scripts/__tests__/meta-gate-corpus-coverage.test.cjs` 守卫）；修复 fail-open 必须同提交加 fixture；任何分支（含 main/master）都不跳过门禁。

### Pre-commit（16 道门禁）

| 门禁 | 检查内容 | 失败行为 |
|------|---------|---------|
| Gate 0 | 版本一致性 (VERSION vs package.json) | 阻断 |
| Gate 1 | 代码质量 (ESLint/Ruff/gofmt 等) | 阻断 |
| Gate 2 | 重复代码 (jscpd, ≤5% 相似度) | 阻断 |
| Gate 3 | 圈复杂度 (lizard, ≤5 警告, ≤10 阻断) | 警告/阻断 |
| Gate 4 | Clean Code + SOLID (21 条规则 × 16 种语言) | 阻断 |
| Gate 5 | 单元测试 + 覆盖率 (阈值见 `vitest.config.ts`；当前 lines/statements 78%、functions 84%) + 文件配对 (新 .ts/.tsx 必须有测试) | 阻断 |
| Gate 6 | 架构合规 + 童子军规则 (修改文件警告数不能增加) | 阻断 |
| Gate 7 | IaC 安全扫描 (checkov/hadolint/kube-score/tflint) | 阻断 |
| Gate 8 | 密钥扫描 (gitleaks) | 阻断 |
| Gate 9 | 构建完整性 (tsc + npm pack + import check) | 阻断 |
| Gate 10 | SAST 安全扫描 (semgrep) | 阻断 |
| Gate 11 | Sprint Flow 执行 | 阻断 |
| Gate 12 | 文件卫生 (conflict markers, YAML/JSON 语法) — 前者阻断，其余仅警告（见下方说明） | 冲突/语法错误阻断 |
| Gate 13 | 编译器严格检查 (gcc/g++ -Wall -Wextra、javac -Xlint、Maven/Gradle) — 仅改动文件 | 阻断 |

> Gate 12 (File Hygiene) 仅对冲突标记和 YAML/JSON 语法错误阻断提交；其他问题（trailing whitespace, 缺少 EOF 换行）仅警告，不阻断。

### Pre-push（5 道门禁）

| 门禁 | 检查内容 | 失败行为 |
|------|---------|---------|
| Gate M | 增量变异测试（按项目语言选择引擎：Stryker / mutmut / go-mutesting / PIT） | 阻断 |
| Gate ML | Mock 分层策略 | 阻断 |
| Gate UI | UI Sprint 质量门禁（UI 相关变更时） | 阻断 |
| Gate MW | 代码走查（`.code-walkthrough-result.json` 必须存在、未过期且覆盖本次推送） | 阻断 |
| Gate S | Sprint Flow 执行 | 阻断 |

> Gate 10（构建完整性）在 **pre-commit** 中执行，不是 pre-push 的一部分。
> 本表曾出现一个不存在的 "Gate M2 (Mock Density)"：仓库里只有它的测试文件，没有实现，也不在 `githooks/gate-registry.sh` 中。已移除。

> **Pre-push 大小限制已移除**：AI 工作流产生大体积累积推送，文件数量不是质量信号。预推送门禁强制执行突变、模拟和代码走查，但不限制推送大小。

> **设计原则：工具不可用 = SKIP，不阻断。** 某语言的工具装不上，该语言的检查自动跳过，不影响其他语言。唯一例外：Gate 8 密钥扫描自 #499 起 fail-closed——gitleaks 缺失或异常退出直接阻断（安全门禁不能在无法运行时报成功）。
> **`--no-verify` 严格禁止。** 绕过门禁等于放弃反馈环。

---

## Delphi 多专家评审

作为**环 2 的第一步**，Delphi 评审在写代码之前就验证需求和设计。基于 RAND 公司 1950 年代开发的 Delphi 方法论：

### 为什么是 Delphi？

传统 AI 评审是 n=1 — 一个模型对一段信息做出判断。但单个模型有系统性盲区：DeepSeek 对某些领域偏保守，Kimi 可能过度乐观，Qwen 可能在特定场景误判。

Delphi 方法论解决这个问题的核心设计：

- **匿名性**：3 位专家互不知晓对方的判断，消除锚定效应
- **迭代性**：多轮评审直到共识，每轮能看到上一轮的统计结果但不知道谁说了什么
- **统计共识**：≥90% 一致才算通过，不靠多数票

### 三种模式

| 模式 | 触发时机 | 输入 | 输出 |
|------|---------|------|------|
| `requirements` | Phase 2 DESIGN 中、设计生成之前（R1） | 需求陈述 + `CONTEXT.md` | `requirements-reviewed.json` |
| `design` | 架构/方案设计 | 设计文档 | 评审报告 |
| `code-walkthrough` | Phase 4 VERIFY（pre-push 时） | 代码 diff | `.code-walkthrough-result.json` |

> `requirements` 模式通过 `delphi-review --mode requirements` 触发，输出 `requirements-reviewed.json`，并由 Phase 2→3 硬闸门验证。R2 `design` 评审在设计生成后独立执行，产生设计评审证据，不替代 R1 需求证据。

### 与 `test-alignment` 的关系

Delphi 评审回答**"需求写得好不好"**，`test-alignment` 引擎回答**"代码有没有按需求实现"**。两者是互补的，不是互相替代的：

```
specification.yaml
       │
       ├── Delphi Review ──► "需求质量、完整性、可行性"
       │
       └── test-alignment ──► "测试是否覆盖每个需求、每个验收条件"
```

### 模型选择（强制三个 distinct executable models）

模型配置通过 `.delphi-config.json` 管理。**architecture、technical、security 三个专家必须成功执行，且 requested_model trimmed 后互不相同**。Provider、vendor、gateway 和模型国籍均不受限制。`provider: local` fallback 不能计数，local hosted endpoint 可以作为普通 callable provider。具体模型名称以你的 provider API 文档为准，配置示例见下方[配置说明](#配置说明)。

---

## 语言支持

XP-Gate 支持 **12 种语言** + IaC，通过适配器自动检测和路由：

| 语言 | 适配器 | 静态分析 | 测试框架 | 复杂度 |
|------|--------|---------|---------|--------|
| TypeScript | `adapter-typescript.sh` | ESLint | Jest/Vitest | lizard |
| Python | `adapter-python.sh` | Ruff/Black | pytest | lizard |
| Go | `adapter-go.sh` | gofmt/govet | go test | lizard |
| Java | `adapter-java.sh` | Checkstyle | JUnit | lizard |
| Kotlin | `adapter-kotlin.sh` | ktlint | JUnit | lizard |
| C++ | `adapter-cpp.sh` | clang-tidy | GoogleTest | lizard |
| Swift | `adapter-swift.sh` | swiftlint | XCTest | lizard |
| Objective-C | `adapter-objc.sh` | oclint | XCTest | lizard |
| Shell | `adapter-shell.sh` | shellcheck | bats | lizard |
| Dart | `adapter-dart.sh` | dart analyze | dart test | lizard |
| Flutter | `adapter-flutter.sh` | flutter analyze | flutter test | lizard |
| PowerShell | `adapter-powershell.sh` | PSScriptAnalyzer | Pester | lizard |
| IaC | `adapter-iac.sh` | checkov/hadolint/kube-score/tflint | N/A | N/A |

> \* 所有编程语言统一使用 [lizard](https://github.com/terryyin/lizard) 进行圈复杂度分析。

---

## AI 技能集成

XP-Gate 内置 12 个专业 AI 技能，另在 Sprint Flow 中集成了多个外部技能。以下按 Sprint Flow 阶段排列：

| 技能 | 来源 | 用途 | 触发时机 |
|------|------|------|---------|
| delphi-review | 内置 | 多专家匿名共识评审 | Phase 2, 4 |
| sprint-flow | 内置 | 6 阶段全流程编排 | — |
| ralph-loop | 内置 | REQ 级迭代构建（默认模式） | Phase 3 |
| test-driven-development | 内置 | RED → GREEN → REFACTOR 循环 | Phase 3 |
| test-specification-alignment | 内置 | 测试对齐验证 | Phase 3, 4 |
| to-issues | 内置 | 垂直切片 Issue 拆分 | Phase 2 |
| improve-codebase-architecture | 内置 | 架构健康检查 | 定期 |
| grill-with-docs | 内置 | 基于文档的需求梳理（v0.18.0+） | Phase 2 |
| batch-grill-me | 内置 | 批量设计决策（v0.18.0+） | Phase 2 |
| domain-modeling | 内置 | CONTEXT.md / ADR 维护（v0.18.0+） | Phase 2 |
| admin-template-guidelines | 内置 | 管理界面代码规范（Fastify + Nunjucks） | 定期 |
| grilling | 内置 | Grill 引擎（grill-with-docs 的依赖） | Phase 2 |
| qa | 外部 (gstack) | Web QA 测试 | Phase 4 |
| design-review | 外部 (gstack) | 视觉审计 | Phase 4 |
| benchmark | 外部 (gstack) | 性能基准 | Phase 4 |
| retro | 外部 (gstack) | 工程复盘 | Phase 4 |
| learn | 外部 (gstack) | 经验教训总结 | Phase 4 |
| cso | 外部 (gstack) | 安全审计 | 定期/发布前 |

> 内置技能通过 `xp-gate install-skill <name>` 安装。外部技能由 Sprint Flow 工作流自动调用，无需单独安装。

---

## 配置说明

### .principlesrc（原则检查配置）

在项目根目录创建，Gate 4 读取此文件：

```json
{
  "long-function-threshold": 50,
  "god-class-threshold": 15,
  "deep-nesting-threshold": 4,
  "max-parameters": 4,
  "complexity-threshold": 10,
  "magic-numbers-whitelist": [0, 1, -1, 2, 10, 100, 1000, 60, 24, 7, 30, 365, 256, 1024],
  "coverage-threshold": 80,
  "max-exports": 10
}
```

### 架构检查的规则源（#447 起的口径）

`xp-gate arch`（Gate 6 独立运行）与 pre-commit 的 Gate 6 使用**同一套规则源**：本地钉住的
`@archlinter/cli`（xp-gate 依赖中的 `^0.16.0`）**内置检测器**，不再读取 `architecture.yaml`：

- 判定语义：项目根存在 `.architecture-baseline.json` 时走 **baseline 棘轮**（只拦相对基线新增的
  high/critical 级发现，与 Gate 6 pre-commit 的 `archlint diff .architecture-baseline.json --fail-on high`
  完全一致）；不存在时走**零容忍**（任何 high/critical 级发现即拦）。
- 版本纪律：解析顺序为「xp-gate 自身依赖 → 项目本地 node_modules → PATH → `npx --no-install`」，
  **绝不 `npx -y`**（拉最新版会造成「本机能跑、别人不能跑」的漂移，见 #447 REQ-4）。
- 反空转：测试套件用真实 archlint 植入一个 high 级违规（大段重复代码）→ 断言非零退出；
  干净树 → 0。「返回 0」被证明是真实扫描的结果，而非硬编码通过。

#### architecture.yaml 与 .archlint.yaml 的分叉

| 文件 | 状态 | 谁在读 |
|------|------|--------|
| `architecture.yaml` | **遗留存在性标记**（pre-0.16 schema，14 条 ARCH 规则的 `rules:` 块） | Gate 6 仅检查其**是否存在**以决定启用架构门禁；archlint 0.16 的 `--config` 校验器会拒绝该 schema |
| `.archlint.yaml` | 现行 archlint 配置（`archlint init` 生成的新 schema，如 `ignore:` 列表） | archlint 自动发现 |

即：`architecture.yaml` 的规则内容**不会**传给 archlint——两条路径的规则源分叉就此固定。
如确需自带配置，用 opt-in 的 `xp-gate arch --use-config <file>`（`--config` 为 deprecated 别名）：
文件将原样传给 archlint `--config`，**schema 版本责任由用户自行承担**（archlint 会拒绝 pre-0.16 结构）。

历史规则清单（ARCH-001 至 ARCH-014 的语义说明）保留在仓库根目录 `architecture.yaml` 的
`rules:` 块（**不是**注释）中，仅作**规划参考**——这 14 条编号当前**无实现**，
全仓 `grep -rn "ARCH-0" src/` 除一组无关测试标签外零命中。详见 #685 / #687。

### .delphi-config.json（Delphi 评审配置）

在项目根目录创建，定义评审专家和共识参数。模型名称以你的服务商 API 文档为准：

```json
{
  "active_profile": "default",
  "profiles": {
    "default": {
      "providers": {
        "bailian-tp": {
          "base_url": "https://coding.dashscope.aliyuncs.com/v1",
          "api_key": "${BAILIAN_API_KEY}"
        }
      },
      "experts": {
        "architecture": { "provider": "bailian-tp", "model": "qwen3-coder-plus" },
        "technical": { "provider": "bailian-tp", "model": "deepseek-v3.2" },
        "security": { "provider": "bailian-tp", "model": "kimi-k2.5" }
      }
    }
  },
  "consensus": {
    "threshold_percent": 90,
    "max_review_rounds": 5
  }
}
```

> 配置示例使用一个 provider 和 token plan，但三个 distinct 模型 ID。将 `BAILIAN_API_KEY` 设置为你的 API key；不要把密钥写入配置文件或提交到版本控制。

### .xp-gate-mypy-scope（Python mypy 类型检查面声明，可选）

Python 项目的默认 mypy 范围是存在且含 `.py` 文件的 `src/` 与 `scripts/`；两者皆无时 Gate 1 的类型检查会 SKIP（不会假 BLOCK）。如果仓库的类型检查面是其他布局（如 `engine/`、`lib/`），在项目根目录创建 `.xp-gate-mypy-scope`，每行一个目录：

```
engine
tools/generate
# 以 # 开头的行为注释；行内注释也支持
```

声明的目录同样要求存在且含 `.py` 文件（缺失或为空会被 WARN 并跳过，不会硬 BLOCK）。

---

## 贡献指南

### 开发设置

```bash
npm install
bash githooks/install.sh --force
bash githooks/verify.sh
```

### 提交规范

- 所有提交必须通过 pre-commit 门禁
- 禁止 `--no-verify`
- 禁止 `as any`、`@ts-ignore`、空 catch 块
- 修改文件的警告数持平或下降（童子军规则）
- Pre-push 大小限制已移除 — AI 工作流产生大体积累积推送，数量不是质量信号

### 测试规范

```typescript
/**
 * @test REQ-XXX 功能名称
 * @intent 验证特定行为
 * @covers AC-XXX-01, AC-XXX-02
 */
describe('Feature', () => {
  it('should do X when Y', () => { ... });
});
```

---

## 许可证

MIT License. Copyright (c) 2024-2026 XP-Gate Contributors.

---

## 相关链接

- [三个反馈环设计文档](./docs/plans/2026-07-28-feedback-loop-2-redesign.md) — 反馈环 2 重构的完整设计
- [Sprint Flow 详细文档](./skills/sprint-flow/SKILL.md)
- [Delphi 评审规范](./skills/delphi-review/SKILL.md)
- [测试对齐验证](./skills/test-specification-alignment/SKILL.md)
- [质量门禁守则](./githooks/QUALITY-GATES-CODE-OF-CONDUCT.md)
