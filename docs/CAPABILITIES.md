# XP-Gate Capability Matrix

**XP-Gate** 是一套 AI 驱动的开发工作流工具集，提供 13 道质量门禁 (Gate 0–12) + 5 道 pre-push 门禁 (M/MD/ML/MW/MS) + Delphi 多专家评审机制，确保代码提交前的自动化验证和设计决策的共识达成。

---

## 1. Overview

XP-Gate 整合质量门禁、AI 多专家评审和 Sprint 流程编排三大核心模块。质量门禁在每次 `git commit` 时自动运行 13 项检查 (Gate 0-12，按脚本数字编号；旧文档以 "6 道门禁" 作概念分组)，每次 `git push` 自动运行 Gate M / MD / ML / MW / MS + 代码走查校验。任何失败都会阻止提交或推送。Delphi Review 采用多轮匿名评审机制，直到所有专家达成共识（≥90%）。Sprint Flow 提供一键式 6 阶段 (Phase 1-6) 完整开发流程编排，从需求探索到发布部署全程自动化。

---

## 2. Capability Matrix

| 维度 | 能力 | 状态 | 详情 |
|------|------|------|------|
| **质量门禁** | 静态分析 | ✅ 完全支持 | Gate 1: tsc/ESLint/Ruff/golangci-lint 等 |
| | Lint 检查 | ✅ 完全支持 | 支持 TypeScript/Python/Go/Shell 等 9 种语言 |
| | 重复代码检测 | ✅ 完全支持 | Gate 2: jscpd/pylint 集成，阈值 ≤5% |
| | 圈复杂度 | ✅ 完全支持 | Gate 3: lizard，CCN >5 警告，>10 阻断 |
| | Clean Code | ✅ 完全支持 | Gate 4: 9 条 Clean Code 规则检查 |
| | SOLID 原则 | ✅ 完全支持 | Gate 4: 5 条 SOLID 原则验证 |
| | 单元测试 | ✅ 完全支持 | Gate 5: 自动检测并运行测试套件 |
| | 代码覆盖率 | ✅ 完全支持 | Gate 5: ≥80% 阈值强制检查 |
| | 架构验证 | ✅ 完全支持 | Gate 6: archlint/import-linter/arch-go 层边界检查 |
| | 童子军规则 | ✅ 完全支持 | Gate 6: 差异化警告管理，新文件零容忍 |
| **AI 评审** | Delphi 设计评审 | ✅ 完全支持 | 多轮匿名评审，共识阈值 ≥90% |
| | Code Walkthrough | ✅ 完全支持 | git push 前代码走查验证 |
| | 测试规范对齐 | ✅ 完全支持 | 两阶段验证，Phase 2 freeze 保护 |
| **Sprint Flow** | Phase 0 Think | ✅ 完全支持 | grill-with-docs 需求探索 |
| | Phase 1 Plan | ✅ 完全支持 | batch-grill-me + delphi-review 生成 specification.yaml |
| | Phase 2 Build | ✅ 完全支持 | TDD + freeze/unfreeze + requesting-code-review |
| | Phase 3 Review | ✅ 完全支持 | code-walkthrough + test-spec-alignment + browse |
| | Phase 4 Accept | ✅ 完全支持 | 人工验收环节（必须人工确认） |
| | Phase 5 Feedback | ✅ 完全支持 | learn + retro + systematic-debugging |
| | Phase 6 Ship | ✅ 完全支持 | finishing-a-development-branch + ship + land-and-deploy + canary |
| **Web 支持** | QA 测试 | ✅ 完全支持 | browse 浏览器自动化测试 |
| | 设计评审 | ✅ 完全支持 | design-review 视觉一致性检查 |
| | 性能基准 | ✅ 完全支持 | benchmark Core Web Vitals 追踪 |
| | 浏览器自动化 | ✅ 完全支持 | browse headless 浏览器操作 |
| **安全审计** | 密钥考古 | ✅ 完全支持 | CSO 扫描敏感信息泄露 |
| | 依赖供应链 | ✅ 完全支持 | 第三方依赖安全分析 |
| | CI/CD 安全 | ✅ 完全支持 | 流水线配置安全检查 |
| | LLM/AI 安全 | ✅ 完全支持 | AI 相关代码安全扫描 |
| | OWASP Top 10 | ✅ 完全支持 | Web 安全漏洞检测 |
| | STRIDE 威胁建模 | ✅ 完全支持 | 系统性威胁分析 |
| **并行执行** | 任务分发 | ✅ 完全支持 | dispatching-parallel-agents 并行子任务 |
| | 独立执行 | ✅ 完全支持 | 无共享状态的任务并行化 |
| **工程回顾** | 周回顾 | ✅ 完全支持 | `xp-gate retro` 命令：提交历史和工作模式分析，生成回顾报告（活动摘要、返工率趋势、证据跳过暴露、质量趋势） |
| | 返工率追踪 | ✅ 完全支持 | `xp-gate sprint-status --rework-check`：统计 sprint 完成后的 fix commits 计算返工率（30% 阈值告警） |
| | 系统调试 | ✅ 完全支持 | systematic-debugging 根因分析四阶段 |
| **发布决策** | Merge | ✅ 完全支持 | finishing-a-development-branch 4 选项之一 |
| | PR | ✅ 完全支持 | ship 自动创建 PR |
| | Discard | ✅ 完全支持 | 废弃分支清理 |
| | Keep | ✅ 完全支持 | 保留分支待后续处理 |

---

## 3. Language Support Matrix

XP-Gate 支持 12 种编程语言的质量门禁和静态分析：

| 语言 | 静态分析 | Lint | 测试 | 覆盖率 | 架构验证 | 适配器 |
|------|---------|------|------|--------|---------|--------|
| **TypeScript** | tsc | ESLint | Jest/Vitest | ✅ ≥80% | archlint | typescript.sh |
| **Python** | mypy | Ruff | pytest | ✅ ≥80% | import-linter | python.sh |
| **Go** | go vet | golangci-lint | go test | ✅ ≥80% | arch-go | go.sh |
| **Shell** | bash -n | shellcheck | — | N/A | — | shell.sh |
| **Dart** | dart analyze | dart analyze | — | N/A | — | dart.sh |
| **Flutter** | flutter analyze | flutter analyze | flutter test | ✅ ≥80% | — | flutter.sh |
| **Java** | javac | CheckStyle/PMD/SpotBugs | JUnit | ✅ ≥80% | ArchUnit | java.sh |
| **Kotlin** | kotlinc | detekt/ktlint | — | — | — | kotlin.sh |
| **C++** | clang-tidy | cppcheck | — | — | — | cpp.sh |
| **Swift** | swiftlint | swiftlint | — | — | — | swift.sh |
| **Objective-C** | scan-build | oclint | — | — | — | objectivec.sh |
| **PowerShell** | — | PSScriptAnalyzer | Pester | — | — | powershell.sh |

**语言适配器位置**: `githooks/adapters/*.sh`

**零容错策略**: 工具不可用时 SKIP 而非阻断（工具可用时必须通过）；例外：Gate 8 密钥扫描 fail-closed（#499），gitleaks 缺失即阻断

---

## 4. Sprint Flow Capabilities Map

Sprint Flow 提供 6 个阶段 (Phase 1-6) 的完整开发流程编排：

```
Phase 1: PREP ────────┐
  └─ worktree + sizing│
                      │
Phase 2: DESIGN ──────┤
  ├─ grill-with-docs  │
  ├─ R1 requirements  │
  ├─ batch-grill-me   │
  └─ R2 delphi-review │ ← HARD-GATE (R1 requirements-reviewed.json + R2 delphi-reviewed.json ≥90% 共识才能进入 Phase 3)
                      │
Phase 3: BUILD ───────┤
  ├─ ralph-loop (默认)│
  ├─ TDD (RED/GREEN)  │
  └─ verification     │
                      │
Phase 4: VERIFY ──────┤
  ├─ code-walkthrough │
  ├─ QA + benchmark   │
  └─ retro + learn    │
                      │
Phase 5: SHIP ────────┤
  ├─ finishing-branch │
  ├─ PR + merge       │
  └─ deploy + canary  │
                      │
Phase 6: CLOSE ───────┘
  └─ UAT + cleanup
```

**暂停点设计**:

| 阶段 | 暂停条件 | 用户操作 |
|------|---------|---------|
| Phase 2 | R1 需求评审未通过 | 修复需求文档 |
| Phase 2 | 设计未 APPROVED | 修改设计文档 |
| Phase 2 | batch-grill-me 决策 | 确认设计决策 |
| Phase 2 | R2 delphi-review 未通过 | 修复并重新评审 |
| Phase 3 | 验证失败超过 max 3 | 修复或放弃 |
| Phase 3 | 成本超阈值 | 继续或暂停 |
| Phase 5 | **必须人工验收** | 实际使用确认 |
| Phase 6 | finishing-branch | 选择 merge/PR/discard/keep |

---

## 5. Quality Gates Coverage

### 门禁成熟度（L0–L4）

成熟度描述的是**这道门能拦住什么**，不是它「存在」。分级沿用指南 §17：

| 级别 | 含义 |
|------|------|
| **L0** 人工 | 靠人看，没有任何自动执行 |
| **L1** 可见 | 自动执行并给出报告，但**不阻断**（警告/报告） |
| **L2** 阻断 | 违规时**阻断**提交/推送 |
| **L3** 闭环 | L2 + 违规存量被记账（基线/棘轮），可量化、只能收紧 |
| **L4** 优化 | L3 + 有度量反馈驱动阈值调整（而非人工拍板） |

**「配置模板」不等于「已阻断」**：一道门的等级写在这里，就必须有下表「证据」列指向的实现或测试。
XP-Gate 历史上三次把没生效的东西当成生效了——#561（覆盖率阈值形状错，声明 80% 实际不生效）、
#570（覆盖率 fail-open）、#585（Gate 5c 静默通过）。这份表的用处就是让下一次同类错误在
「等级」这一列上看得出来。

### Pre-commit（12 道编号门 + Gate 12 文件卫生）

| Gate | 名称 | 覆盖内容 | 工具 | 成熟度 | 证据 |
|------|------|---------|------|--------|------|
| 0 | Version Consistency | VERSION ↔ 各 package.json | version-parser.ts | **L2** | `githooks/pre-commit` Gate 0 段 |
| 1 | Code Quality | 静态分析 + Lint | tsc/ESLint/Ruff/shellcheck | **L2** | 语言适配器 `lint()` |
| 2 | Duplicate Code | 重复代码检测 | jscpd/pylint | **L2** | `jscpd.conf.json` + 适配器 |
| 3 | Cyclomatic Complexity | 圈复杂度（>5 警告，>10 阻断） | lizard / ccn-report | **L3** | `.ccn-baseline.json` 棘轮 `--check` |
| 4 | Principles | Clean Code + SOLID（21 条规则 × 16 种语言） | 规则引擎 | **L2** | `.principlesrc` + `src/principles/` |
| 5 | Tests & Coverage | 单元测试 + 覆盖率 | vitest/pytest/go test | **L3** | `vitest.config.ts` thresholds（78/78/84/81）+ pre-commit `COVERAGE_THRESHOLD` |
| 6 | Architecture + Boy Scout | 架构验证 + 童子军规则 | archlint + boy-scout.ts | **L3** | `.architecture-baseline.json` + `.warnings-baseline.json` |
| 7 | IaC Security | checkov/hadolint/kube-score/tflint | 同上 | **L2** | 工具缺失 → SKIP（非阻断） |
| 8 | Secret Scanning | gitleaks | gitleaks | **L2（fail-closed）** | `githooks/adapters/gate-8.sh:26`——工具缺失即 BLOCK（#499） |
| 9 | Build Integrity | tsc + import 检查 | tsc | **L2** | 适配器 build 段 |
| 10 | SAST Security | semgrep | semgrep | **L2** | 判定取自 JSON severity，非 exit code（#518）；解析失败 fail-closed 到 SKIP |
| 11 | Sprint Flow | 规格/阶段合规 | sprint-gate.sh | **L2** | `specification.yaml` + `.sprint-state/` |
| 12 | File Hygiene | 冲突标记、YAML/JSON 语法 | gate-12-file-hygiene.sh | **L2（限冲突/语法）** | `gate-12-file-hygiene.sh:248-254`——冲突标记与 YAML/JSON 语法错误 `exit 1`，其余卫生问题只警告 |

> **读这张表要注意的两件事**
>
> 1. **L2 不等于「装了工具就一定拦」**：Gate 7 和多数语言适配器在工具缺失时降级为 SKIP，
>    这是有意设计（混合语言仓库不能被没装的分析器卡死）。**唯有 Gate 8 是 fail-closed**——
>    一个跑不起来的密钥扫描不能报告成功。
> 2. **L3 的门才是能自己收紧的**：Gate 3/5/6 有基线或棘轮，违规存量被记账，
>    所以它们能回答「比上次更差了吗」，L2 的门只能回答「现在有没有违规」。

### Pre-push（8 道门）

| Gate | 名称 | 成熟度 | 证据 |
|------|------|--------|------|
| 10 | Build Integrity | **L2** | tsc + npm pack |
| M | Incremental Mutation (TS) | **L2** | `stryker.prepush.conf.json` |
| M-Python/Go/Java/Kotlin | 多语言变异 | **L2** | 内联于 `pre-push` |
| M2 | Mock Density | **L1（仅警告）** | `>30%` 且无 `@mock-justified` 时只警告 |
| ML | Mock Layering Policy | **L2** | `src/mock-policy/gate-m3.ts` |
| UI | UI Sprint Quality Gates | **L2** | 内联于 `pre-push` |
| MW | Code Walkthrough | **L2** | 校验 `.code-walkthrough-result.json` 与 HEAD 是否一致 |
| S | Sprint Flow Enforcement | **L2** | sprint-gate.sh |

> 重构后 **不再按分支名跳过任何门禁**：main/master 的 push 同样执行 ML / UI / MW 等门禁。
> 未执行的检查仍以 SKIP 并附原因显示，绝不会计为绿。

### Clean Code 规则 (9 条)

1. 函数长度 ≤50 行
2. 类方法数 ≤15 个（God Class 检测）
3. 嵌套深度 ≤4 层
4. 参数数量 ≤4 个
5. 返回值数量 ≤1 个
6. 布尔参数禁止
7. 无副作用
8. 单一职责
9. 错误处理完整

### SOLID 原则 (5 条)

1. SRP: 单一职责原则
2. OCP: 开放封闭原则
3. LSP: 里氏替换原则
4. ISP: 接口隔离原则
5. DIP: 依赖倒置原则

### Boy Scout Rule

- **新文件**: 零容忍（任何警告阻断提交）
- **修改文件**: 警告数不能增加
- **≤5 警告文件**: 必须清零

---

## 6. AI Skills Integration Map

XP-Gate 集成的 AI Skills 体系：

### 核心 AI Skills

| Skill | 用途 | 触发条件 |
|-------|------|---------|
| **delphi-review** | 多专家共识评审 | `/delphi-review` |
| **test-specification-alignment** | 测试规范对齐 | `/test-specification-alignment` |
| **sprint-flow** | Sprint 流程编排 | `/sprint-flow "需求"` |
| **grill-with-docs** | 需求访谈探索（brainstorming 替代） | Phase 2 THINK 自动调用 |
| **batch-grill-me** | 批量决策生成（autoplan 替代） | Phase 2 自动调用 |
| **grilling** | 持续追问引擎（grill-with-docs 依赖） | grill 系列触发词 |
| **domain-modeling** | CONTEXT.md/ADR 维护 | Phase 2 CONTEXT.md 预检 |
| **requesting-code-review** | 代码评审请求 | Phase 2 freeze 后 |
| **verification-before-completion** | 完成前验证 | Phase 2 末尾 |
| **finishing-a-development-branch** | 分支完成处理 | Phase 6 |
| **ship** | 发布流程 | Phase 6 |
| **land-and-deploy** | 部署上线 | Phase 6 |
| **canary** | 金丝雀监控 | Phase 6 发布后 |
| **learn** | 模式学习 | Phase 5 |
| **retro** | 工程回顾 | Phase 5 |
| **systematic-debugging** | 系统调试 | Phase 5 |
| **browse** | 浏览器测试 | Phase 3 |
| **benchmark** | 性能基准 | Phase 3 |
| **design-review** | 设计评审 | Phase 3 |
| **cso** | 安全审计 | Phase 1-6 |
| **freeze/unfreeze** | 目录锁定 | Phase 2 |

### Delphi Review 专家配置

**三种评审模式** (v0.18.0+)：

| 模式 | 调用 | 用途 | 输出 |
|------|------|------|------|
| **design** (默认) | `/delphi-review` | 设计方案评审 | delphi-reviewed.json + specification.yaml |
| **code-walkthrough** | `--mode code-walkthrough` | git push 前代码走查 | .code-walkthrough-result.json |
| **requirements** | `--mode requirements` | R1 三专家独立评审，验证 distinct model IDs 后聚合 ≥90% 共识 | requirements-reviewed.json |

**Qoder 平台（Custom Agent — 同模型三角色，不满足三模型契约）**：

| Expert | 角色 | 绑定的 modelId | 实际执行模型 |
|--------|------|---------------|-------------|
| Architecture | 架构 | Qwen3.8-Flash (`qfmodel`) | 会话模型 |
| Technical | 技术 | GLM-5.3-Flash (`gfmodel`) | 会话模型 |
| Feasibility | 可行性 | DeepSeek-Flash (`dfmodel`) | 会话模型 |

`xp-gate init` 自动检测 Qoder 平台并部署 3 个 Custom Agent 到 `.qoder/agents/`（`init --global` 部署到 `~/.qoder/agents/`），无需外部 API key。Agent 的 `model` 字段必须写成 `"[DisplayName](modelId)"`，裸名字或已下线 ID 会被平台静默忽略。新建 agent 后需重开会话才会被加载。

**2026-09-23 隔离复测边界**：即使三份文件的绑定格式与 modelId 都正确，并且文件修复后**新开**会话（新 CLI 进程，注册表已加载正确绑定）再派发，三个专家 subagent 仍全部跑在当前会话模型上——`turn.started` / `model.request.started` / `model.response.completed` 三处记录的 `model` 全为同一 modelId，而三个 `is_subagent:true` 的独立 turn 与各自命中的角色视角证明派发路径确实采纳了 Custom Agent 的提示词、只丢弃了 `model` 绑定。验证时要让被检角色绑一个**不等于会话模型**的 modelId（架构角通常与会话模型同为 `qfmodel`，没有判别力，有判别力的是技术角与可行性角）。所以这条路径只能作同模型、三角色的自查，其共识比例不满足"三个不同可执行模型 ID"契约，也不能当作 Gate MW 的三模型凭据；契约合规的 Delphi 需配置外部 provider（`.delphi-config.json`）。客观验证请读 `~/.qoder/logs/sessions/<project>/<sessionId>/segments/*.jsonl` 中 `model.request.started` 的 `model` 字段——`~/.qoder/logs/runs/*/manifest.json` 的 argv `--model` 是会话模型，对 subagent 无判别力。

部署语义是"已存在不覆盖"，因此每次 `init` 都会审计已部署的 `delphi-*.md`：绑定缺失/格式非法或 modelId 与本版本模板不一致时点名文件并提示"删除 → 重跑 init → 重启会话"。这些 agent 是用户文件，`xp-gate uninstall` 只提示不删除。

**OpenCode 平台（外部 API）**：

| Expert | 角色 | 推荐模型 | 备选模型 |
|--------|------|---------|----------|
| Expert A | 架构 | deepseek-v4-pro | qwen3.6-plus, glm-5.1 |
| Expert B | 技术 | kimi-k2.6 | deepseek-v4-pro, minimax-m2.7 |
| Expert C | 可行性 | qwen3.6-plus | kimi-k2.6, glm-5.1 |

**强制要求**（两平台通用）：
- 三个专家必须成功执行，且 `requested_model` trimmed 后 distinct
- Provider、vendor、gateway 和模型国籍均不受限制，一个 provider 和 token plan 可以共享
- 共识阈值 ≥90%

---

## 7. Known Gaps / Roadmap

### 当前局限（诚实披露）

| 局限 | 说明 | 计划 |
|------|------|------|
| **CI/CD 集成** | 仅本地 git hooks，无 Jenkins/GitHub Actions 等 CI 集成 | 未来版本提供 CI 插件 |
| **API/REST 测试** | 无专门的 REST API 自动化测试框架 | 考虑集成 REST Assured/Postman CLI |
| **负载测试** | 无负载/压力测试能力 | 考虑集成 k6/Artillery |
| **RN TDD 集成** | React Native TDD 未完全集成到 Phase 2 | 需要完善 vercel-react-native-skills 与 TDD 流程 |

### 技术债务

| 项目 | 状态 | 优先级 |
|------|------|--------|
| 文档项目特殊处理 | 纯文档项目跳过代码检查 | 已支持 |

---

## 8. Comparison: XP-Gate vs Standard CI/CD

| 维度 | XP-Gate | 标准 CI/CD |
|------|-------|-----------|
| **集成层级** | 本地 git hooks + AI Skills | 远程 CI 服务器 |
| **反馈延迟** | 提交前即时反馈（<30s） | 推送到 CI 后（分钟级） |
| **AI 评审** | Delphi 多专家共识评审 | 通常无 |
| **设计对齐** | specification.yaml 驱动 | 通常无 |
| **童子军规则** | 差异化警告管理 | 通常无 |
| **覆盖率阈值** | 提交前强制 ≥80% | 合并前检查 |
| **架构验证** | 层边界检查（archlint） | 通常无 |
| **测试冻结** | Phase 2 freeze 机制 | 通常无 |
| **Sprint 编排** | 6 阶段完整流程 (Phase 1-6) | 通常无 |
| **并行执行** | dispatching-parallel-agents | 通常无 |
| **安全审计** | CSO 15 阶段深度扫描 | 基础安全扫描 |
| **成本** | 本地运行，AI 调用按需 | CI 服务器持续运行 |
| **适用场景** | 个人/小团队质量门禁 | 大规模团队 CI/CD |

### 组合建议

XP-Gate 专注于**提交前质量门禁**和**AI 辅助评审**，可与标准 CI/CD **互补使用**:

```
本地开发 ──→ git commit ──→ XP-Gate Gate 0-11 + Gate 12 ──→ ✅ 通过
                                            └──→ ❌ 阻断修复
                                                  │
                                                  ▼
git push ──→ CI/CD Pipeline ──→ Build/Test/Deploy
```

**最佳实践**: XP-Gate 保证提交质量，CI/CD 处理构建和部署。

---

## 附录

### 配置文件

| 文件 | 用途 |
|------|------|
| `.principlesrc` | 自定义检查阈值 |
| `architecture.yaml` | 架构层边界规则（⚠️ **当前不被执行**，仅 Gate 6 检查其存在性；`layers:`/`rules:` 无消费方，见 #687） |
| `specification.yaml` | 需求规范（自动生成） |
| `.delphi-config.json` | Delphi 专家配置（OpenCode 平台） |
| `.qoder/agents/delphi-*.md` | Delphi 专家配置（Qoder 平台，`xp-gate init` 自动部署） |
| `.warnings-baseline.json` | 童子军规则基线 |

### 输出格式

| 输出 | 格式 | 用途 |
|------|------|------|
| Quality Report | JSON | commit 质量报告 |
| SARIF | 2.1.0 | IDE/CI 集成 |
| Delphi Consensus | JSON | 评审结果 |
| Alignment Report | JSON | 测试规范对齐 |

---

*Generated: 2026-05-05 | Version: 1.0.0*

---

## Python Mutation Testing (Gate M - Python)

**新增于 v0.9.6** — 为 Python 项目提供增量变异测试支持。

### 功能特性

| 特性 | 说明 |
|------|------|
| **工具** | mutmut (pytest-native, CLI 友好，增量支持) |
| **阈值** | 默认 60%，关键路径 80% |
| **超时** | 120 秒（超时允许推送但警告） |
| **文件过滤** | 自动排除 `test_*.py`、`/tests/`、`__pycache__` |
| **基线管理** | 扩展 `.mutation-baseline.json` 支持 Python 分数 |
| **配置检测** | 支持 `.mutmut.conf` 和 `mutmut_config.py` |
| **集成位置** | Pre-push 钩子，位于 TypeScript Gate M 之后 |

### 使用方法

```bash
# 1. 安装 mutmut（每个 Python 项目一次）
pip install mutmut

# 2. 初始化 mutmut 配置
mutmut init

# 3. 配置 .mutmut.conf 或 mutmut_config.py
# 示例：command = "pytest tests/"

# 4. 推送代码 - Gate M (Python) 自动运行
git push

# 5. 如果超时，手动运行完整报告
python -m mutmut run
```

### 配置示例

**.mutmut.conf**
```ini
[mutmut]
command = pytest tests/
```

**mutmut_config.py**
```python
import mutmut

def get_config():
    return {
        'command': 'pytest tests/',
        'source_dirs': ['src/'],
        'test_dirs': ['tests/']
    }
```

**.mutation-critical-paths**
```
src/core/**
src/auth/**
```

### 文件过滤规则

| 模式 | 排除 |
|------|------|
| `test_*.py` | 测试文件 |
| `/tests/` | 测试目录 |
| `__pycache__/` | Python 缓存目录 |
| `*.pyc` | 编译文件 |

### 阈值策略

| 路径类型 | 阈值 | 说明 |
|---------|------|------|
| 普通路径 | 60% | 默认阈值 |
| 关键路径 | 80% | `.mutation-critical-paths` 中定义 |
| 基线回归 | 禁止 | 不允许低于基线分数 |

### 超时行为

| 情况 | 行为 | 建议 |
|------|------|------|
| 120 秒内完成 | 正常评估 | - |
| 超时 (124) | 允许推送但警告 | 手动运行 `python -m mutmut run` |
| 其他错误 | 允许推送但警告 | 检查 mutmut 配置 |

### 基线格式

**.mutation-baseline.json** (扩展后)
```json
{
  "version": "0.9.6",
  "generatedAt": "2026-06-21T00:00:00.000Z",
  "source": "local",
  "languages": {
    "typescript": {
      "scores": {
        "src/foo.ts": { "score": 85, "mutants": 20, "killed": 17, "survived": 3 }
      }
    },
    "python": {
      "scores": {
        "src/foo.py": { "score": 75, "mutants": 15, "killed": 11, "survived": 4 }
      }
    }
  }
}
```

### 集成到 Pre-push

```bash
# Pre-push 执行顺序
1. Gate MS (Sprint Flow)
2. Gate M (TypeScript Mutation)
3. Gate M (Python Mutation) ← 新增
4. Gate MD (Mock Density)
5. Gate ML (Mock Layering)
6. Gate MW (Code Walkthrough)
```

### 已知限制

1. **仅支持 pytest** — mutmut 依赖 pytest 运行测试
2. **首次运行慢** — 全量变异测试需 2-10 分钟
3. **增量依赖配置** — 需要正确配置 `.mutmut.conf`
4. **Windows 兼容性** — 需通过 Git Bash 运行

### 参考文档

- [设计文档](docs/plans/2026-06-21-python-mutation-testing-integration.md)
- [mutmut 官方文档](https://mutmut.readthedocs.io/)
- [Gate M TypeScript 实现](src/mutation/gate-m.ts)
- [Python Gate M 实现](src/mutation/gate-m-python.ts)

## 11. OpenCode 插件诊断能力

`xp-gate doctor` 提供 9 项安装健康检查（Check 0-9），其中 Check 8 检查插件版本一致性，Check 9（新增于 v0.10.13）检查 TUI 面板注册状态。

### Check 9: TUI 面板注册

OpenCode 右侧面板在 Sprint Flow 运行时显示迭代阶段的进度条、当前 REQ 完成数和跳过的阶段。面板由 TUI 插件提供（`@boyingliu01/opencode-plugin/tui`），需要注册到 `~/.config/opencode/tui.json`。

- **自动注册**：`xp-gate init` 自动创建 `tui.json` 并注册
- **故障修复**：`xp-gate doctor --fix` 自动检测并修复缺失/损坏的 TUI 注册
- **损坏 JSON 保护**：后退到 `.corrupt-{timestamp}.bak` 备份，原子写入（`tmp + renameSync`）

### 升级通知

`@boyingliu01/opencode-plugin` 在用户发送第一条消息时自动检查版本更新。如果发现新版本，自动执行 `npm install -g`，并在 TUI 面板顶部展示升级通知横幅。

## 12. test-layers 阻断模式（`--gate --block`，最小 opt-in 切片）

`xp-gate test-layers --gate` 默认仍是 P1 测量报告（schema 1.0，verdict INFO，exit 0）。 `xp-gate test-layers --json`（可配 `--cwd`）输出同一份稳定 JSON 报告（layers/pairing/legacy/scope/e2e）。Sprint Flow Phase 2/4 的 specification 校验会复用该报告（见 phase-2-design / phase-4-verify）。
显式追加 `--block` 才启用阻断模式：

```bash
xp-gate test-layers --gate --block [--cwd <dir>]
```

- 仅评估当前工作区变更文件（`git diff --name-only --no-renames HEAD` + 未跟踪文件），
  只对与变更文件相交的既有 P1 finding 做阻断：`unpaired_source`、`reflection_only`、
  `layer_threshold`（被触达层无覆盖率数据时 fail-closed 为 BLOCK `coverage not measured`）、
  `scope_mismatch`（声明的层路径未被 `coverage.include` 覆盖）。
- `--e2e`：按 `.xp-gate/test-strategy.yml` 的 `e2e.command` 执行发布前 E2E，报告
  `e2e` 证据字段（command/executed/exit_code/duration_ms/output_tail）；缺少命令或命令失败
  fail-closed 为 BLOCK（`e2e_missing` / `e2e_failed`）。base/worktree 模式均支持。
- 退出码：0 PASS、1 BLOCK、2 ERROR（git/变更集/报告写入/参数/config 错误）。
- 报告写入独立文件 `.xp-gate/test-layers-block-report.json`（schema 2.0），不写/不覆盖
  `.xp-gate/test-layers-report.json`。
- **已知限制（本切片刻意推迟）**：不含 waiver、mutation 抽样联动、策略 schema/coverage 语义变更、
  base-revision 策略/实现权威（已由 ADR 0007 部分落地）、外置 artifact 信任链、CODEOWNERS/分支保护、CI/hook 调用点。
  阻断模式只对未提交的工作区变更生效（已 commit 的变更不可见，`evaluated_scope` 会显示
  `no changed files`）；它在显式调用时运行，不是自动门禁，也不提供防篡改保证。
- **Waiver（`.xp-gate/test-strategy.yml`）**：`waivers:` 条目
  `{id, kind, path|layer, reason, approver?, expires?}`。`unpaired_source` /
  `reflection_only` / `mutation_shared_helper` / `e2e_missing` / `e2e_failed` 用 `path`，
  `layer_threshold` / `scope_mismatch` 用 `layer`。
  命中且未过期的 waiver 抑制对应 finding，并在报告 `waiver_count`、`waivers_hit`
  记录 id/kind/target/reason/approver/expires；过期条目进入 `waivers_not_applied`
  （`not_applied_reason: "expired"`）且不抑制；策略文件自身在 change set 中时，
  waivers 记入 `waivers_deferred` 且本次不生效；waiver 结构非法 -> exit 2。
- **Mutation 抽样联动**：策略 `mutation: { shared_helpers: [glob...], min_killed: N }`
  （默认 1）；变更文件匹配 `shared_helpers` 时读取 `.xp-gate/mutation-evidence.json`
  （`{ "files": { "<repo-relative path>": { "killed": N } } }`）。缺失/非法证据或
  `killed < min_killed` -> `mutation_shared_helper` BLOCK（可按 path waiver 豁免）；
  未配置 mutation 或没有匹配的变更文件时不检查，不强制所有仓库运行 mutation。
- **权威边界（`--base` / `--artifacts`）**：工作区模式从 HEAD 读取策略与 baseline；
  `--base <ref> --artifacts <abs-out-of-repo-dir>` 模式从 merge-base 读取策略/baseline，
  changed-files 取 `merge-base..HEAD` 已提交差异，并强制校验
  `<artifacts>/artifacts.json`（`version:1`、`head_commit==HEAD`、`generated_at` 在 24h 内
  且非未来）；覆盖率与 mutation 证据分别读取 `<artifacts>/coverage/lcov.info` 与
  `<artifacts>/mutation-evidence.json`。同变更集修改策略/baseline 不会在本次生效；
  策略文件变更时 waivers 仍记入 `waivers_deferred`。报告新增 `policy_source`、
  `baseline_source`、`base_commit`、`artifacts_dir`、`artifacts_manifest_sha256`。
