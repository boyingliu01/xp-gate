# xp-gate 质量门禁体系重构设计（单清单 + orchestrator 唯一路径）

- 日期：2026-12-23
- Sprint：sprint-20261223-55（branch: dsh-bffa0b9e-9abe）
- 状态：已实施（S1–S5 主体 + S2 默认 orchestrator 路径上线；S6 主体完成：legacy BATS 套件全部迁 scenario、pre-commit legacy 链删除、pre-push 六个内联门禁块删除并迁入 gate-entries、scene 场景质量报告带真实裁决；**剩余**：shell/TS 双实现清理、pre-push 893 行不可达 legacy body 薄化、Delphi 走查共识）
- **2026-12-30 续作**：上述剩余项的收尾设计与执行记录见 `docs/plans/2026-12-30-gate-refactor-completion-design.md` 与 `docs/adr/0007-check-local-analysis-vs-gate-policy.md`。
- Delphi 评审记录：设计评审 3 轮 3 席位 REQUEST_CHANGES（AR/TC/XX 清单已落地信任锚、NOT_CHECKED fail-closed 策略、G-* 别名债守卫）；代码走查（commit `de1dabbc`）3 席位 100% APPROVED，证据经 Gate MW 校验通过并推送 `feat/gate-system-refactor`。
- 实施差异说明：§3.2 的「默认 legacy」已切换为默认 orchestrator 场景路径，`XP_GATE_SCENARIO_HOOK=0` 已失效（S6 删除了 legacy 链，场景路径是唯一路径，该开关在所有会话被忽略；meta-gate 缺陷语料在隔离本地 fixture 上下文中清除 CI/agent 变量、固定 XP_GATE_SCENARIO_HOOK=1 与 XP_GATE_CLI=本仓库 CLI（2026-12-25 迁移）并断言 orchestrator 场景裁决行（legacy gate-body 审计行由 hook 契约 BATS 覆盖））；legacy 链与 pre-push 内联门禁物理删除留待 S6 收尾。
- 依据：本轮需求回顾、现状对标与用户确认的 7 条决定 + 4 项确认

## 1. 背景与目标

xp-gate 需要把质量门禁从「多份清单 + legacy hook 链 + 新 orchestrator 双轨」收敛为可靠、可维护的单一路径。

效果目标（用户确认）：

1. pre-commit 与 pre-push 构成完整质量门禁，覆盖该仓库技术栈所有可行检查，不漏检（第一优先级）；两者互补，不靠重复执行同一检查来防漏检。
2. pre-commit 针对变更代码做增量检查，速度最快，给开发人员快速反馈。
3. pre-push 做增量/全量检查（如覆盖率要求全量），与 pre-commit 互补；main/master 不跳过任何门禁。
4. 提供新仓库/存量仓库的全面质量检查能力（`check --all`），高频用于建立基线、复核内部质量提升、逐个清理遗留技术债。
5. 门禁名称简单清晰；G-* 是唯一身份 ID（不只是显示名）。

实现要求（用户确认）：

1. 尽可能消除重复：相同或同类门禁不能有多个实现；当前漏检的主因是 registry/实现/清单多处并存。
2. 模块化、松耦合：每种检查是模块化实现，声明并支持可行的全量/增量模式；上层门禁通过组装 checks 完成检查；检查与门禁规则分离。
3. 所有代码实现符合 xp-gate 自身门禁质量要求。

## 2. 用户已确认的决策

1. **G-* 是唯一 ID**：manifest、CLI、配置、报告、日志、环境变量、文件名、文档统一使用 G-*；旧数字/字母 ID 仅作为过渡 alias。
2. **pre-commit / pre-push 互补不重跑**：每个 check 分配到 commit 增量或 push 全量（或按模式分别声明），不漏检由 meta-gate/清单完整性等机制保证；main/master 不做任何跳过，均执行全部门禁。
3. **状态语义统一且明确区分**：代码无变更/不适用为 SKIP；工具缺失为 NOT_CHECKED（必须带缺失工具理由并向用户明确提示，绝不算 PASS）；执行失败为 ERROR。参见 #800、#928、#921。
4. **拆分 G-TEST 与 G-COVERAGE**：pre-commit 执行增量 G-TEST（不收集覆盖率）；pre-push 执行全量 G-COVERAGE（全量测试 + 覆盖率门槛）。
5. **check --all 的定位**：执行全部检查的全量模式并展示全貌，不计算门禁规则、不套基线/阈值/阻断策略；门禁只由 git 事件（pre-commit/pre-push）触发。全量检测→逐个消除遗留债务时使用它。
6. **orchestrator 唯一路径**：废弃 legacy hook 链，消除重复实现/多清单/镜像副本漂移，让逻辑清晰、技术债下降。
7. **pre-commit 全部增量、pre-push 可全量**：pre-commit 只跑具备可靠增量实现的检查；无法安全增量的检查显式标记并分配到 pre-push full。

## 3. 现状问题（对标摘要）

### 3.1 多份清单互不一致

- `githooks/gate-registry.sh`：26 行（16 pre-commit + 7 pre-push + 3 CLI），含 `T/full-regression`。
- `src/npm-package/lib/gate-runner.js`：25 个门禁条目，缺 `T`。
- `src/npm-package/lib/check-catalog.js`：24 个 check，缺 `T` 与 3 个 CLI 门禁；把所有 check 声明为同时支持 incremental/full。
- `check-config.js` 默认场景：pre-commit 11 项、pre-push 17 项，与当前 hook 实际执行集合不同。
- `GATE_SCOPES`、`gate-rules.js`、`gate-coverage.js`、`check.js` 内映射表、`pre-push` 报告等各自维护门禁元数据。

### 3.2 两套执行体系并存

- pre-commit 默认走 legacy `gate-driver.sh` + `gate-entries/`；新 orchestrator 路径需 `XP_GATE_SCENARIO_HOOK=1` 且查找仓库内 CLI 路径，普通用户不可用。
- pre-push 默认是 2011 行内联旧逻辑，只跑 push-only 门禁 + build-integrity + T；新 `check --scenario pre-push` 未接入默认 push。

### 3.3 重复实现与副本

- `githooks/gate-*.sh` 与 `githooks/adapters/gate-*.sh` 存在 8 对字节相同副本（gate-3/4/6/7/8/10/12/13）；另有 `src/npm-package` 镜像与全局安装副本的 3-tier 解析，陈旧副本可覆盖新实现。
- 同一门禁 shell 与 TS/JS 双实现：gate 3/7/8、SAST（shell gate-10.sh vs `src/gates/gate-9.ts`）、gate 2（entry shell vs gate-runner JS handler）；build-integrity 有 pre-push 内联 + gate-9 entry + `src/build-integrity/gate-10.ts` 多入口；公共 helper（gate_enabled/record_gate_audit 等）在 pre-commit 与 gate-entry-runner 各一份。
- 门禁的 `blocks` 元数据与实际不符：file-hygiene/mirror-parity/probe-discipline 标 NO 但实现会 return 1 / exit 1；duplicate-code 正常发现返回 0（仅工具失败 return 1）。

### 3.4 名实错位与状态混淆

- pre-push 的 `GATE 10: BUILD INTEGRITY` 实际是 registry 的 gate 9（build-integrity）；registry 的 gate 10 是 SAST；pre-push 报告写 `id=10, name=Build Integrity`，与 commit 报告 `gate10_sast` 冲突。
- gate-12b/12c 的 SKIP 文案分别写 Vendor exclusion / Worktree hygiene，与真实语义 mirror-parity / probe-discipline 不符。
- `check <单门禁>` 对 commit-only 门禁返回 NOT_RUN 但被映射为 exit 0；`gate-N` 映射为 2，行为不一致。
- `xp-gate language-capability` 自身因 `classifierExtensionAlternations` 未展开 `${XP_GATE_JS_TS_EXTS}` 误报 typescript Gate 3/4 NOT WIRED（实际 `file-classifier.sh` 已含 ts/tsx），诊断工具不可信。

### 3.5 DSH sprint write guard 现状（本次停下来的直接原因与优先修复项）

- 当前工作树唯一活跃状态为 `sprint-20261223-55`（`.sprint-state/sprint-state.json`）；仓库内没有其他活跃 sprint 的 `.sprint-state`，也不存在多个 sprint 互相阻断的情况。
- 停止原因：`.sprint-state` 存在但无 `.sprint-state/delphi-reviewed.json`（APPROVED），DSH xp-gate 插件的 `delphiGuardDecision` 拒绝所有可写文件工具（包括 Phase 1 summary 与设计文档），而不是另一个 sprint 造成的冲突。
- 工作树级隔离已实现：`guardRoot` 按目标文件所属 worktree 选择 `.sprint-state`，`plugins/dsh/src/hooks.test.ts` 的 REQ-DSH-016 测试覆盖 A/B worktree 互不阻断。但仍确认存在以下缺陷，需优先修复：
  1. **守卫自锁**：DSH 侧没有任何工具写 `.sprint-state/delphi-reviewed.json`（`delphi-review` 工具只写 `.code-walkthrough-result.json`，且仅 `writeEvidence` 时；`sprint`/`phase-transition` 不写）。守卫在缺少 verdict 时阻断所有写（含 `.sprint-state/phase-outputs` 与设计文档），与 sprint-flow 的 Phase 1/2 产物要求冲突，形成死锁。修复：`delphi-review` 工具在 APPROVED 后按 skill 契约写入对应 worktree 的 `.sprint-state/delphi-reviewed.json`（requirements 模式另写 `requirements-reviewed.json`），并让守卫至少放行 `.sprint-state/**` 等流程状态文件/设计文档（或明确仅拦截源码/构建配置修改）；保留 `delphi-review`/`sprint` 为不设门禁的逃生工具。
  2. **祖先状态泄漏**：`findWorktreeRoot` 从目标目录向上无边界搜索 `.sprint-state`，会越过 worktree/仓库根命中祖先目录（例如 main checkout 或 `$HOME/.sprint-state`），使没有自己 state 的 worktree 被祖先 sprint 判定/授权。修复：在 `.git`（file 或 dir）边界停止；补充祖先状态不泄漏、兄弟 worktree 不互锁的测试。
  3. **契约/文档不一致**：spec AC-DSH-015-02 写「只拦 write/edit/str_replace_editor」，实现已改为全工具白名单（含 bash/未来工具），需要同步 spec/注释/测试，避免下一轮误读。

## 4. 目标架构

### 4.1 两层对象 + 单清单

- **Check（检查模块）**：工具级操作，声明 `modes`（`incremental`, `full`；无法安全增量的检查显式标 unsupported/仅在 full 提供）、实现结构化结果（clean/findings/tool_missing/error/not_applicable），不自带门禁策略。
- **Gate（G-* 门禁）**：策略层，负责阻断/告警、阈值、基线（Boy Scout 等）；只绑定 pre-commit / pre-push 两个 git 事件；由 checks 组装。
- **Single Manifest**：唯一数据源，声明 check、gate、别名、模式、事件、策略、实现模块、报告键兼容映射；生成/校验 registry、`gate-list`、`gate-capability`、`gate-coverage`、`gate-rules`、`check-catalog`、默认场景计划、文档。禁止在其他文件手写第二份清单/映射。
- **Orchestrator 唯一路径**：pre-commit/pre-push/`check --all` 全部调用同一个 orchestrator；hooks 为薄启动器；删除 legacy hook 链、pre-push 内联门禁、shell/TS 双实现、`githooks/adapters/gate-*.sh` 副本与多级 adapter 解析。启动时校验版本/清单哈希，缺失或不一致 fail-closed。

### 4.2 统一状态词表（单一实现，对应 #928）

| 状态 | 含义 | 退出/判定 |
|---|---|---|
| PASS / clean | 已执行且无发现 | pass |
| WARN / findings(warnings) | 已执行，非阻断发现 | 不阻断但不等于干净 |
| BLOCK / findings(errors) | 已执行，阻断发现 | fail |
| SKIP / not_applicable | 不适用/无变更/语言不存在 | 非失败，但绝不显示成 PASS |
| NOT_CHECKED / tool_missing | 应检查但工具缺失/超时 | 非 PASS；明确提示缺失工具与安装方法；是否阻断由 gate policy 配置（安全类默认阻断） |
| ERROR | 工具运行失败/崩溃/输出不可解析 | 非 PASS；fail-closed 处理 |

- 代码无变更、项目无该语言属 SKIP；工具缺失不是 N/A/SKIP，而是 NOT_CHECKED（带 `tool_missing` 与工具名）；三态（PASS/SKIP/NOT_CHECKED）独立计数（#928）。

### 4.3 G-* 命名（唯一身份）

| 旧 | 新 | 说明 |
|---|---|---|
| 0 | G-VERSION | version consistency |
| 1 | G-LINT | lint 类（ESLint/Biome/Ruff 等，增量） |
| 2 | G-DUPLICATE | 重复代码 |
| 3 | G-CCN | 圈复杂度 |
| 4 | G-PRINCIPLES | Clean Code + SOLID |
| 5 | G-TEST + G-COVERAGE | 拆分为两个门禁 |
| 6 | G-ARCH | 架构 + Boy Scout |
| 7 | G-IAC | IaC 安全 |
| 8 | G-SECRET | 密钥扫描 |
| 9 | G-BUILD | 构建完整度（tsc/pack/import 校验） |
| 10 | G-SAST | SAST |
| 11 | G-SPRINT | commit 侧 sprint |
| 12 | G-HYGIENE | 文件卫生 |
| 12b | G-MIRROR | 镜像一致性 |
| 12c | G-PROBE | 探测纪律 |
| 13 | G-COMPILER | 编译器严格性 |
| M | G-MUTATION | 变异测试 |
| ML | G-MOCK | mock 分层 |
| UI | G-UI | UI sprint |
| MW | G-WALKTHROUGH | code walkthrough |
| S | G-PREPUSH-SPRINT | push 侧 sprint |
| MP | G-MIRROR-HOOK | push 侧镜像 |
| T | 并入 G-COVERAGE(full) | 不再独立 |
| python-health/test-layers/pbt | 不再是门禁 | 改为 CLI 诊断/check，不绑定 git 事件；可进 check --all |

- 旧 ID / 语义名 / `gate-N` 子命令作为 manifest aliases 兼容一个版本周期；报告键双读/迁移；`XP_GATE_ONLY_GATE`、env、文件名、tests、docs 同步迁移。

### 4.4 场景与模式分配（红线：互补不重跑、main/master 不跳过）

| 事件 | 门禁/检查 | 模式 |
|---|---|---|
| pre-commit | G-VERSION、G-SPRINT、G-HYGIENE、G-MIRROR、G-PROBE、G-SECRET、G-LINT、G-DUPLICATE、G-CCN、G-PRINCIPLES、G-ARCH、G-SAST、G-IAC、G-TEST | incremental（仅变更范围；全部速度优先） |
| pre-push | G-BUILD（tsc/构建/打包）、G-COMPILER、G-COVERAGE、G-MUTATION、G-WALKTHROUGH、G-MOCK、G-UI、G-PREPUSH-SPRINT、G-MIRROR-HOOK | full（G-MUTATION 可配置增量/全量） |

- 每个 check 只在一个场景以声明模式执行；G-COVERAGE(full) 内部消费 `tests(full, coverage:true)` 结果，测试只跑一遍，不重复执行 G-TEST full。
- 非增量安全实现（tsc/typecheck、build、compiler strictness、coverage 等）显式标记并只在 pre-push full，不在 commit 跑全量。
- 不实现任何 `main/master` 跳过判断；meta-gate 在 main 分支 fixture 上断言缺陷仍被拦截。
- `check --all`：执行全部 checks 的 full 模式（包括 tests/build/coverage/mutation），展示原始全貌；不计算 gate policy、不应用 baseline/阈值；默认退出 0（报告语义），不把“有发现”当退出码失败；缺工具→NOT_CHECKED，缺语言/不适用→SKIP；不静默跳过；支持 `--json` 输出用于遗留债务盘点（稳定 finding id/文件/行/规则/消息），支持显式 `--exclude` 但排除项必须显示原因。
- `check --all` 与 pre-commit/pre-push 使用同一 orchestrator/checks，但不共享门禁判定；门禁只在 git hook 触发时计算。

### 4.5 防漏检（meta-gate 体系）

现有 `tests/meta-gate`（#867/#897/#898）作为基础，扩展为五层：

1. **清单/场景完整性（快速、每次提交/发布）**：单清单生成场景计划、报告、CLI 等派生面；测试断言每个 check 声明模式且至少绑定一个 git 事件；两个场景并集覆盖所有 check；无未注册/不可达门禁；无 `main/master` 跳过；无第二份 registry/第二套实现。
2. **Meta-gate 缺陷语料（产品验证，CI/nightly，用户仓库不跑）**：fixture 声明 `hook`(pre-commit/pre-push)、`gate`、`mode`(incremental/full)、`mustBlock`、`regressionCommit`；覆盖两个 hook、增量与全量、缺工具/未检查/无变更状态；每个 gate 至少一个“禁用该 gate 则 fixture 变红”的反例；修复 fail-open 必须同提交加 fixture（#897）；历史趋势按 fixture 记录（#898）；`--self-test` 先验证判定逻辑；在修改 check/gate/orchestrator/清单的 PR（路径过滤）与 nightly 运行。
3. **运行时完整性断言**：orchestrator 计划中每个 check 必须有结果；缺失结果/未知状态直接 ERROR/NOT_CHECKED，绝不 PASS；审计 schema 强制 `executed⇒verdict`、`未执行⇒reason`、`PASS⇒非 skip/not_checked`；状态词表唯一实现（#928）。
4. **真实使用审计**：hook 审计日志记录每个 check 状态与原因；`gate-coverage`/`audit` 对无原因 SKIP/NOT_CHECKED、未知原因/长时间只 SKIP 的门禁告警；修复 `language-capability` 变量展开误报并用测试锁定。
5. **安装/生效链 fail-closed**：单一源码、单一安装、hook 薄启动器版本/清单哈希校验；不一致/缺失阻断并提示重装；消除 3-tier 陈旧副本。

### 4.6 优先前置修复：DSH sprint guard（见 3.5）

作为本次 sprint 的 S0 切片，先修复：

- `delphi-review` 工具在 APPROVED 后写入目标 worktree 的 `.sprint-state/delphi-reviewed.json`（按 mode 契约，含 verdict/consensus/timestamp/specification_path 或 commit；requirements 模式同时写 `requirements-reviewed.json`）；
- `findWorktreeRoot` 在 `.git` worktree/repo 边界停止，禁止祖先状态泄漏；
- 守卫放行流程产物/设计文档（或明确仅拦源码与构建配置修改），不再阻断 `.sprint-state/phase-outputs` 等状态写入；
- spec/注释/测试对齐 AC-DSH-015-02（守卫工具范围）。

## 5. 迁移切片

- S0：修复 DSH sprint guard（上述 3 项），补测试；确保并行 worktree sprint 与设计阶段不被阻断。
- S1：建立 Single Manifest 与 G-* 身份；生成/校验 registry、CLI、check-catalog、config、gate-coverage/rules，删除手写重复映射。
- S2：orchestrator 唯一执行路径；pre-commit/pre-push 接 orchestrator；废弃 legacy 链、pre-push 内联门禁、shell/TS 双实现与 adapter 副本；hooks 改薄启动器 + fail-closed 启动。
- S3：状态词表统一（PASS/WARN/BLOCK/SKIP/NOT_CHECKED/ERROR），#928 单一实现 + 计数/渲染 + tool_missing 用户提示；修复 `check <gate>` 退出码与 `blocks` 元数据。
- S4：拆分 G-TEST/G-COVERAGE、吸收 T、检查与门禁规则分离、`check --all` 全量检查与 JSON 盘点；完成 pre-commit 增量 / pre-push 全量场景与 main/master 无跳过。
- S5：扩展 meta-gate 语料与完整性守卫；修复 language-capability 误报；增加两个 hook 的 meta-gate 与 status/缺工具 fixture；运行 gate 变更路径触发 CI。
- S6：G-* 迁移收尾（别名/报告键/env/文件/文档/测试），清理大文件与自身门禁债务，更新 AGENTS/README/spec 契约。

## 6. 验收判据

1. 单清单生成所有门禁表面；仓库内不存在第二份 registry/默认场景/手写映射；新增门禁只需改清单+实现+测试。
2. 两个 hook 由同一 orchestrator 执行；sibling worktree 的 `.sprint-state` 互不影响；main/master 不跳过任何门禁。
3. 每个 check 有显式模式声明与实现，模式不支持的检查不会被假增量执行；G-TEST 增量在 commit、G-COVERAGE 全量在 push，全量测试只跑一次。
4. 状态词表单一实现：SKIP/NOT_CHECKED/ERROR 独立计数且不读作 PASS；工具缺失时用户看到缺失工具与安装提示。
5. `check --all` 全量执行所有 checks（含 tests/build/coverage/mutation）并展示原始发现或 NOT_CHECKED/SKIP 原因，不套门禁策略，默认退出 0，支持 JSON 盘点。
6. meta-gate 覆盖所有 gate 的缺陷类（至少每 gate 1 个 + fail-open 历史语料），两个 hook/模式均覆盖；CI/nightly 趋势可追踪；修复 fail-open 同提交加 fixture 的审计通过。
7. 自身门禁通过：无新增大文件超限、无 CCN 回归、principles 0 error；legacy 删除后无 orphan 代码/模块。

## 7. 风险与待确认

- DSH 守卫修复需要同步更新 `plugins/dsh` 构建产物与用户已安装插件（当前运行中的插件为 0.41.149，需要重建/重装才生效；本 sprint 先修源码与测试）。
- G-* 迁移影响 408 文件/4805 处引用、报告键、env、CLI 子命令和文档；需一个版本兼容期和双读测试。
- tsc/build/compiler/coverage 等非增量检查迁到 pre-push 后，commit 阶段不再拦类型/构建错误；这是用户确认的速度取舍，需在 CHANGELOG/文档明确。
- 现有工作树无 node_modules，测试执行需先准备依赖（或使用主检出/CI）；legacy 删除前需黄金行为指纹对比。
