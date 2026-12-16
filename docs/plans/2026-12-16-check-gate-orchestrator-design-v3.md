# 检查 / 门禁设置 / 总控 —— 门禁模型重构设计

> 日期：2026-12-16 ｜ Sprint：`sprint-20261216-88` ｜ 分支：`sprint/2026-12-16-01`
> 状态：**待用户确认**
> v3：按 delphi 第 2 轮评审（对 v2，5 轮 3/3 REQUEST_CHANGES，0% 同意）的阻塞项再修订。
> 取代：`2026-12-16-gate-mode-variant-refactor-design.md`、`2026-12-16-check-gate-orchestrator-design.md`（v1）、`...design-v2.md`。

---

## 1. 需求（用户最终确认版）

1. **检查类型（工具级）**：每个检查类型都区分两种模式
   - **增量检查（incremental）**：只检查变更影响范围，追求尽快反馈；
   - **全量检查（full）**：全面完整，不要漏项。
   - 检查类型是工具级的（eslint / tsc / jscpd / 测试 / 覆盖率 / 变异 / 密钥 / 架构…），一个门禁可组合多个检查。
2. **检查与门禁设置分离**：
   - 检查只产出结果（告警/错误的明细与计数）；
   - 门禁设置负责判定（阈值、阻断/告警、基线、童子军规则等），**可配置、方便调整**。
3. **总控（编排）**：决定什么场景跑哪些检查、各自什么模式、套什么门禁逻辑。
   - `xp-gate check --all`：所有检查类型的**全量检查**，**不套门禁控制**（完整列出结果、不阻断、退出码 0）。
   - `pre-commit`：触发一部分能快速返回的检查（增量为主），遵循**童子军规则**：变动文件上的告警数不得高于基线（必须下降或持平）。
   - `pre-push`：触发另一部分检查，增量与全量混合（如自动化测试在 pre-commit 只跑增量、不查覆盖率；在 pre-push 跑全量并取得完整覆盖率；变异测试只在 pre-push 触发、且只做增量）。
   - 场景分配结合实际运行效率设计，并写进同一份配置，之后可随时调整。
4. **配置载体**：仓库内跟踪的配置文件（如 `.xp-gate/checks.json`），全局默认 + 仓库覆盖；改配置不需要改门禁代码。
5. **保留的底层能力**：审计 schema 不变量、同一次运行内检查结果复用（同一检查只真正执行一次）、单一解析来源。
6. **要解决的问题**：反复发生的“检查结果不准确、不可信、漏检”，以及重复实现与重复执行。

---

## 2. 现状问题（实测证据）

- 21 个门禁把“检查 + 判定 + 调度”混在各自的 shell/TS 脚本里，无法独立调整；场景（commit/push/full）只能靠 `GATE_SCOPES` 的广度格（diff/all/n/a/none），表达不了“同一检查在不同场景用增量还是全量”。
- 同一次 pre-commit 里全量 `tsc --noEmit` 跑 **3 遍**：
  - gate-13 的适配器声明检查；
  - gate-9 的 `src/build-integrity/gate-10.ts:23`；
  - gate-1 的 `run_typescript_typecheck`。
  审计中位：gate-1 8.3s、gate-13 4.1s、gate-9 2.0s，占含 TS 提交门禁总时 63%。
- `GATE_SCOPES` 在 shell 侧零消费者，`preCommitOnly` 仍是 commit 场景的实际判据——两份事实。
- 审计 schema 允许“执行了却记成 SKIP”：gate-6 在 505/505 次 commit 记录为 SKIP，但中位 2.8s（archlint + boy-scout 真的运行了）。
- 同一检查多处实现（typecheck 在 gate-1 lib / gate-9 gate-10.ts / gate-13 适配器；门禁清单在 registry 与 gate-runner.js 各有一份）。
- 无全局“变体/模式”概念：6 份历史设计文档里 `变体/variant` 零命中；`diff/all/n/a/none` 只描述广度。

---

## 3. 目标架构：三层解耦

### 3.1 检查层（Check）

- 一个**检查类型**是一个可独立运行的单元，id 如 `eslint`、`tsc`、`jscpd`、`tests`、`coverage`、`mutation`、`secret-scanning`、`architecture`、`principles`、`complexity`、`build-integrity`、`compiler-strictness`、`file-hygiene`、`mirror-parity`、`probe-discipline`、`version-consistency`、`sprint-flow`、`code-walkthrough`、`mock-layering`、`ui-sprint`、`prepush-sprint` 等（具体id以检查目录为准）。
- **每个已注册的检查都必须实现两种模式**：`incremental` 与 `full`。缺少任一模式的检查**不得注册**（注册期报错，fail-closed）；因此 `check --all` 永远能执行“全部已注册检查 × full”，不存在“模式可选”的检查。
  - `incremental`：基于变更集（changed files / 受影响测试 / 增量编译缓存），目标是快反馈；
  - 正确性优先：对需要全图才能判断的检查（如 tsc 类型检查），增量模式允许仍使用全项目图 + 增量编译缓存（`tsc --incremental`），而不是只编译变更文件（会漏跨文件错误）；
  - `full`：全项目全量检查。
  - **增量回退**：若增量模式无法给出可信结果（无历史/缓存缺失或损坏/工具不支持增量），该检查在**同一次执行内回退为 full 实现**，并在结果 `detail` 记录 `fallback=full` 与原因；**绝不静默缩小范围、绝不当作通过**。
  - **`consumes` 依赖（按 `(check, mode)` 级）**：检查声明 `consumes: [{ "check": "tsc", "mode": "same"|"incremental"|"full", "options": {...} }]`；`same` 解析为消费者自身模式。总控在计划阶段把依赖展开为具体 `(check, mode)`、拓扑排序并只执行一次，消费者读取结果，内部**不得**再次 spawn 同一工具。依赖图必须有环检测（A↔B → 加载时报错）。`coverage` 消费 `tests(full)` 并要求开启覆盖率采集（`options`），因此测试运行器只跑一次。
  - **上下文绑定的检查**（如 push-only 的 prepush-sprint/ui-sprint/mock-layering/mirror-parity-hook）同样必须实现 incremental 与 full 两种模式（由检查目录逐个定义其语义）；运行时缺少所需输入（hook 上下文等）→ 结果状态 `not_applicable` 并写明缺什么，绝不计通过。
- 检查**只返回结果对象**，不做“通过/阻断”的门禁判定：

```json
{
  "check": "tsc",
  "mode": "incremental",
  "status": "clean | findings | tool_missing | error | not_applicable",
  "errors": 0,
  "warnings": 0,
  "findings": [
    { "file": "src/a.ts", "line": 3, "severity": "error", "rule": "TS2322", "message": "..." }
  ],
  "duration_ms": 1234,
  "detail": "human readable summary"
}
```

- `status` 语义：只有 `clean` 表示“检查已执行且无问题”；`tool_missing` / `error` 表示未评估，**绝不当通过**；`not_applicable` 表示本次无适用输入。
- 结果文件写入本次运行的临时目录（见 §5），供总控汇总与复用。

### 3.2 门禁设置层（Gate policy）

消费检查结果、产出判定；规则全部可配置（默认值内置在包里，仓库配置覆盖）：

| 字段 | 含义 |
|---|---|
| `blocking` | `block` / `warn` / `report`：发现问题时阻断、仅告警、仅报告 |
| `boyScout` | 是否启用童子军规则：比较变动文件告警与基线（见下） |
| `baseline` | 基线文件路径（如 `.xp-gate/lint-baseline.json`） |
| `thresholds` | 阈值（如覆盖率下限、复杂度上限、重复率上限），由具体门禁定义 |

判定语义（明确、可失败）：
- **error 永远按 `blocking` 判定**：出现 error 即按门禁的 `blocking` 设置处理，不受童子军/基线影响。
- 童子军规则（`boyScout: true` 时）只比较 **warning**：
  - 取检查结果中落在**变动文件**上的 warning 数，与基线快照中对应文件计数比较；
  - 若大于基线 → 按 `blocking` 判定（默认阻断，需修复到不高于基线）；
  - 若不大于基线（下降或持平）→ 通过；
- **`boyScout: true` 必须同时配置 `baseline` 路径且该文件存在**；未配置或文件缺失 → 加载时报错（fail-closed），不静默按 0 或按通过处理。`boyScout: false` 时忽略 baseline。
- **基线快照**：总控在 run 开始时一次性读入 baseline（内存快照），本次 run 的所有判定只用这份快照；检查不得读写 baseline（消除并发竞态）。
- 阈值校验按 **`(scenario, gate)`** 进行：对每个引用了该 gate 的场景，`gates.<name>.policy.thresholds` 的每个 key 必须属于该场景下分配给该 gate 的 check 集合；不在该集合 → 加载报错（不猜测、不静默当作满足）。未被任何场景引用的 gate 允许存在但不生效。
- **基线生命周期**：`baseline` 只能由显式命令更新（如 `xp-gate baseline ...`），总控与检查只读（run 开始时快照）；基线条目按文件路径计 warning。路径改名/新增文件按基线 0 处理，若其有 warning 则按 `blocking` 判定（默认阻断），直到修复或显式重录基线；检查运行期间不得写基线。

门禁设置不包含“跑什么检查、用什么模式”——那是总控的职责。

### 3.3 总控层（Orchestrator）

**唯一执行入口**（hooks 与 CLI 共用同一实现；不新增第二条路径）：

- 读取并合并配置（内置默认 < 全局 `~/.config/xp-gate/checks.json` < 仓库 `.xp-gate/checks.json`）；
- 按场景生成执行计划：
  - `pre-commit` / `pre-push`：从配置 `scenarios.<name>` 读取 `{check, mode, gate}` 列表；该场景**必须存在且非空**，每一项的 `gate` **必须非空且存在**；缺失/空/无 gate → 加载时报错（fail-closed），绝不静默零检查通过；
  - `all`（`xp-gate check --all`）：固定为**所有已注册检查 × full 模式**，**不套门禁设置**（总控内部无 gate），退出码 0，完整列出所有结果；
- 建立本次运行上下文：变更集（incremental 用）、全量范围（full 用），传给检查；
- 本次运行内对 `(check, mode)` 去重：同一对只实际执行一次，结果供多个门禁/消费者复用；
- 依赖调度：检查声明的 `consumes` 由总控按 `(check, mode)` 展开并做 DAG 拓扑排序（环 → 加载报错）；每个 `(check, mode)` 只执行一次，消费者读取结果文件；因此 `build-integrity` / `compiler-strictness` 不会各自再 spawn `tsc`，`coverage` 不重新跑测试；
- 依赖失败传播：`--all` 无门禁时仍先跑依赖；被依赖结果状态为 `error` 或 `tool_missing` 时消费者**不执行**，其结果记为 `error` 并在 `detail` 指名依赖失败（不得 `clean`/`not_applicable`）；`--all` 仍退出码 0 并如实列出。pre-commit/pre-push 中同样的 error 由门禁策略按 `blocking` 判定；
- 对套用了门禁设置的结果应用 §3.2 判定；写审计与报告；返回退出码（`all` 恒 0；pre-commit/pre-push 有阻断性失败时非 0）；
- 审计不变量（保留）：执行了必须写入判定/结果；未执行必须写原因；未执行绝不计 PASS。

---

## 4. 配置文件 `.xp-gate/checks.json`

仓库跟踪；Git 合并顺序：内置默认 → 全局 → 仓库（浅合并/深合并按字段定义，数组默认整体覆盖）。非法配置（未知 check、未实现的 mode、未知 policy 字段/枚举、缺必填字段）在加载/计划期**报错并 fail-closed**，不执行任何检查。

```json
{
  "version": 1,
  "checks": {
    "tsc": { "options": {} }
  },
  "gates": {
    "code-quality": {
      "policy": { "blocking": "block", "boyScout": true, "baseline": ".xp-gate/lint-baseline.json" }
    },
    "tests-incremental": {
      "policy": { "blocking": "block" }
    },
    "tests-coverage": {
      "policy": { "blocking": "block", "thresholds": { "coverage": { "min": 80 } } }
    },
    "mutation": {
      "policy": { "blocking": "block" }
    }
  },
  "scenarios": {
    "pre-commit": [
      { "check": "eslint", "mode": "incremental", "gate": "code-quality" },
      { "check": "tsc",    "mode": "incremental", "gate": "code-quality" },
      { "check": "tests",  "mode": "incremental", "gate": "tests-incremental" }
    ],
    "pre-push": [
      { "check": "tsc",      "mode": "full", "gate": "code-quality" },
      { "check": "tests",    "mode": "full", "gate": "tests-coverage" },
      { "check": "coverage", "mode": "full", "gate": "tests-coverage" },
      { "check": "mutation", "mode": "incremental", "gate": "mutation" }
    ]
  }
}
```

- `checks`：可选，仅放某个检查的参数/选项覆盖；**不表达成员关系也不做开关**（未知 check 或未定义字段 → 报错）。哪些检查运行由 `scenarios` 决定。
- `gates`：只放门禁设置（policy）；**不列出 check**（绑定关系只在场景项上出现一次，消除双重来源）。
- `scenarios`：场景组合。

### 4.1 校验规则（全部 fail-closed：任一条不满足 → 加载报错、不执行任何检查）

1. `scenarios.pre-commit` 与 `scenarios.pre-push` 必须存在且**非空**；缺失或空数组 → 报错。
2. 场景项引用的 check 必须是已注册检查，且**必须实现**该项的 mode；未实现 → 报错。
3. pre-commit/pre-push 的场景项 `gate` **必须非空**且存在于 `gates`；`gate: null` 只允许总控内部生成的 `--all` 计划。
4. `gates.<name>.policy` 只接受已定义字段与枚举（`blocking`: block|warn|report；未知字段/枚举 → 报错）。
5. `thresholds` 的每个 key 必须是该场景下归属该 `gate` 的 check id；否则 → 报错。
6. `boyScout: true` 时 `baseline` 必须存在且文件可读；否则 → 报错。
7. 同一场景内重复的 `(check, mode)` 允许（复用同一结果），但若绑定到不同 gate → 报错（避免判定不一致）。
8. 检查注册表中每个检查都必须同时实现 incremental 与 full；缺一 → 注册报错。
9. `checks` 节若出现未知 check id 或未知 option 字段 → 报错。
10. 顶层只允许 `version` / `checks` / `gates` / `scenarios`；未知顶层键 → 报错。`version` 必须为 `1`。
11. 场景名只允许 `pre-commit` / `pre-push`；`all` 是保留名，出现在配置中 → 报错；其他场景名或拼写错误 → 报错。
12. `consumes` 依赖图在注册/计划阶段做环检测；有环 → 报错。

---

## 5. 运行上下文与结果复用

- 总控在一次运行开始时生成运行目录（如 `$TMPDIR/xp-gate-run-<run-id>/`，含 run 边界标记），检查结果按 `(check, mode)` 落盘。
- 同一 run 内重复引用同一 `(check, mode)`（例如两个门禁组合了 `tsc`）只执行一次，后续读取结果；**跨 run 不复用**（新运行必重算，避免陈旧结果）。
- 检查结果指纹由总控/检查提供（至少含 check、mode、变更集或全量范围、相关配置/工具版本）；读取失败、损坏或不符时**重跑**，绝不把旧结果当新结果。
- 变更集/全量范围由总控统一计算（保留既有 `gate-context` 语义），检查不自行猜测。
- 依赖结果复用：检查 `consumes` 声明的检查由总控提前按 `(check, mode)` 展开执行（同一 `(check, mode)` 只一次），把结果路径/内容交给消费者；消费者不得自行重新 spawn 同一工具。`pre-commit` 与 `pre-push` 各自的 `tsc` 真实 spawn 数应等于该场景中不同 `(tsc, mode)` 的数量（均为 1）。
- `consumes` 项的 `options` 合并到被消费 `(check, mode)` 的同一次执行；同一被消费项被多个消费者要求不同 options → 加载报错（不静默择一）。

---

## 6. 默认场景分配（初版，按实测效率设计，写入默认配置）

参考：本仓库 `trigger=commit` 审计中位（改造前）：gate-1 8.3s / gate-13 4.1s / gate-6 2.8s / gate-9 2.0s / gate-2 1.3s / gate-5 0.47s / gate-8 0.42s / gate-3 0.33s / gate-12 0.06s / gate-11 0.02s / gate-0 0.015s / gate-7 0.01s。下表的默认分配以“pre-commit 快反馈、pre-push 完整”为原则，用户可随时在 `.xp-gate/checks.json` 调整。

| 检查 | pre-commit 默认 | pre-push 默认 | 依据 |
|---|---|---|---|
| version-consistency | incremental | — | 极快（~15ms） |
| sprint-flow | incremental | — | 极快（~16ms） |
| file-hygiene | incremental | — | 快（~56ms） |
| mirror-parity（12b） | incremental | — | 快；变更集检查 |
| probe-discipline | incremental | — | 快 |
| secret-scanning | incremental | — | 快且重要（~416ms） |
| eslint / 基础语法告警 | incremental + 童子军 | —（不重复） | 用户明确：基础语法告警只需 pre-commit |
| tsc / typecheck | incremental | full | pre-commit 快反馈，pre-push 完整 |
| tests（自动化测试） | incremental（无覆盖率） | full | 用户明确：commit 增量不查覆盖率；push 全量并取完整覆盖率 |
| coverage | — | full（`consumes: tests.full`） | 覆盖率在 pre-push 随全量测试取得，不重新跑测试 |
| mutation | —（不触发） | incremental | 用户明确：耗时，只 pre-push 且只增量 |
| duplicate-code | incremental | full | 中位 ~1.3s，可增量；push 做完整 |
| complexity | incremental | full | 中位 ~0.33s |
| principles | — | full | 全量 |
| architecture | — | full | 中位 ~2.8s，放 push |
| sast / iac-security | — | full | 安全全量检查放 push；secret 仍在 commit |
| build-integrity | — | full | 中位 ~2.0s，含 tsc，放 push |
| compiler-strictness | — | full | 中位 ~4.1s（声明检查），放 push |
| code-walkthrough / mock-layering / ui-sprint / prepush-sprint / mirror-parity-hook（MP，独立于 12b） | — | 现状完整语义 | 保持 push-only |
| `check --all` | 所有检查 × full，无门禁控制，退出码 0 | | 用户明确 |
> `--all` 按用户要求包含所有检查的 full（mutation full 可能很慢；它是显式全量体检，不是 pre-push 默认，“mutation 只增量”是 pre-push 默认分配而不是检查本身不能 full）。

> 注：表中“检查”与现有门禁的对应在迁移切片中逐个拆分（例如 gate-1 = eslint + tsc；gate-5/T = tests + coverage）；具体默认值在 BUILD 阶段用实测调优后落入默认配置。
> 注：`build-integrity` 与 `compiler-strictness` 声明 `consumes: [{check: "tsc", mode: "same"}]`，因此不在表里再算一次 tsc 成本；它们只承担 imports/pack 与声明型适配器检查。`coverage` 消费 `tests(full)`，不重复跑测试。

---

## 7. 与现有代码的迁移与兼容（切片）

保留既有 CLI 命令、门禁 id/名称、审计与报告兼容；新层逐步接管，不移除既有测试契约直到替代项通过。

| 切片 | 内容 | 中间态安全 |
|---|---|---|
| **S0** | 审计 schema 不变量 + gate-6 “跑了却记 SKIP”复位（复现 → 红 → 绿） | 独立修复，不改调度 |
| **S1** | 配置层：`.xp-gate/checks.json` schema、加载/合并/校验（Node 单一解析源）、默认配置、错误样例测试；基线文件 schema、只读快照与显式更新命令契约 | 无人消费 |
| **S2** | 检查契约与检查目录：结果 JSON schema、模式注册；提供兼容适配把现有检查包装为 `incremental/full`（行为初值等于现状的 diff/all） | 无人消费 |
| **S3** | 总控 + `xp-gate check --all` 路径：所有检查 full、无门禁、退出码 0、完整报告 | 新行为仅限 `--all`，需有回归测试 |
| **S4** | 总控接入 hooks：pre-commit/pre-push 按配置场景运行检查、应用门禁（含童子军规则、阈值）与审计不变量；**单一配置来源，不保留可切换双轨**；旧链在同切片切换为经总控运行，golden 钉住执行集与判定 | ⚠️ 场景集合会变化；**go/no-go** = 两个 hook 的完整回归 + 执行集/判定 golden 全绿；任一失败即 `git revert` 该切片 commit（无运行时双轨开关，避免两份事实） |
| **S5** | 检查迁移与去重：拆分 gate-1（lint/typecheck）、合并 gate-13/gate-9/gate-1 的 tsc 为单检查单次执行；tests/coverage/mutation；随后 security/architecture/principles 等；移除重复实现 | 分检查迁移，每个都有“运行一次/结果一致”测试 |
| **S6** | 退场旧机制：`GATE_SCOPES` 场景表与 `preCommitOnly` 迁移到配置派生；文档与默认配置更新 | 有“无消费者残留”与配置驱动测试 |

---

## 8. 验收判据（测试即契约；先红后绿）

| 判据 | 可失败测试描述 |
|---|---|
| AC-1 配置合并与校验 | 全局+仓库合并正确；未知 check/未实现 mode/非法 policy/空或缺失 scenarios/场景 gate 为空/thresholds 引用未执行的 check/boyScout baseline 缺失/未知顶层键/错误 version/保留场景名 all/未知场景名 → 非 0 且不执行任何检查 |
| AC-2 `check --all` 不套门禁 | 注入有 findings 的检查：完整列出结果、汇总/审计 marked report-only、**退出码 0**；只以 full 模式运行（不调 incremental）；所有已注册检查都有 full |
| AC-3 场景组合 | pre-commit 只运行配置列出的检查与模式；未列出检查的标记文件不存在；pre-push 运行自己的列表；不重合（例如基础语法告警不在 pre-push） |
| AC-4 增量/全量范围 | 同一检查 incremental 收到的输入是变更集/受影响范围；full 收到全量；针对正确性敏感的检查（tsc）增量仍覆盖全图（或其增量缓存），不退化为“只编译变更文件” |
| AC-5 同 run 去重 | 两个门禁引用同一 `(check, mode)` → 检查只被执行一次（计数）；跨 run 会重算（第二次 run 计数 == 1） |
| AC-6 门禁设置 | `blocking=warn` 不阻断；`blocking=block` 阻断；阈值可覆盖生效；**error 永远按 blocking**；童子军只比较 warning（高于基线阻断，等于/低于通过）；**baseline 缺失 → 报错**；判定用 run 开始快照 |
| AC-7 审计不变量 | 执行过 ⇒ 有 verdict；未执行 ⇒ 有原因；无 PASS 且 executed=false 的记录；修掉 gate-6 的 ran-but-SKIP 回归 |
| AC-8 结果可信 | 工具缺失/错误一律 `tool_missing/error`，不得作为 `clean`；不被记为通过 |
| AC-9 hook 接入 | pre-commit/pre-push 返回码由配置场景与门禁设置决定；不阻断时不返回非 0；阻断时返回非 0 |
| AC-10 消除重复 tsc | pre-commit、pre-push 与 `--all` 夹具里 `tsc` 真实 spawn 计数 == 该场景不同 `(tsc,mode)` 数量；`build-integrity`/`compiler-strictness` 消费 tsc 结果且不额外 spawn（PATH/node_modules 垫片计数验证）；`tests(full)`+`coverage(full)` 只跑一次测试套件（tests 计数 == 1） |
| AC-11 consumes/依赖/回退 | DAG 环 → 加载报错；依赖 error/tool_missing 时消费者不执行且记录 error；增量不可用/缓存损坏 → 回退 full 并在 detail 记录；阈值校验按 (scenario,gate) 生效（某场景缺 check → 报错）；context-bound 检查在缺上下文时 `not_applicable` 带原因、有上下文时两模式均有执行结果 |
| AC-12 基线生命周期 | baseline 只由显式命令更新；run 内只读快照；baseline 缺失而 boyScout=true → 加载报错；路径改名按 0 基线处理并按 blocking 判定；改名后重录基线后恢复通过（正反两向） |

---

## 9. 风险

| 风险 | 缓解 |
|---|---|
| 大规模迁移破坏既有 hook/CLI 契约 | 切片迁移 + 单一配置来源（S4 不保留双轨）+ 全套既有测试；新路径先只用于 `--all` |
| 配置错误导致“什么都没跑” | 严格校验 fail-closed；未知/缺失 mode 报错；审计强制 executed/未执行原因 |
| 增量检查漏检跨文件影响 | 检查负责正确的增量语义（tsc 用全图增量编译缓存）；测试覆盖跨文件影响案例 |
| 共享结果陈旧/结果不符 | 仅 run 内复用；指纹 + 读取校验失败重跑；新 run 必重算 |
| 场景默认分配不合适 | 默认值放配置，随时可调；BUILD 阶段实测后调整 |
| 两份门禁清单/两份解析源 | 总控与配置单一实现；S6 退场 `GATE_SCOPES`/`preCommitOnly`，加“无残留消费者”测试 |
| S4 迁移无回滚 | 单一来源不设运行时双轨；回滚 = `git revert` 该切片；go/no-go 用两个 hook 完整回归 + 执行集/判定 golden 全绿 |
| 基线不可运营 | 显式 baseline 更新命令；run 内快照只读；路径改名按 0 基线并按 blocking 判定，修复/重录后恢复 |
| 依赖重复/死循环 | consumes 按 (check,mode) 展开、拓扑排序 + 环检测；coverage 消费 tests；测试断言真实 spawn 计数 |
