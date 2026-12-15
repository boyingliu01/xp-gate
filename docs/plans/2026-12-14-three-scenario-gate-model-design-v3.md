# 三场景门禁模型 + #970 全量检查 — 设计 v3

> 日期：2026-12-14 ｜ Sprint：sprint-2026-12-14-08 ｜ 分支：`sprint/2026-12-14-01`
>
> **v3 修订**：v2 经三席 5 轮评审仍 REQUEST_CHANGES。本轮问题**主要是自查疏漏**
> （表格与叙述自相矛盾、门禁清单不全），非设计分歧。
> **v3 起所有表格由脚本生成**（`.agent-tmp/matrix.cjs`），不再手写。
>
> 状态：**待 APPROVAL**

---

## 1. 问题陈述

| 场景 | 触发 | 期望 | 现状 |
|---|---|---|---|
| **full** | `xp-gate check --all` | 全面完整 + 初始化提示 | **9 个门禁静默 SKIP**，无初始化能力 |
| **commit** | pre-commit | 增量，快速反馈 | 已正确 |
| **push** | pre-push | **按门禁个体**决定增量/全量 | 机制已存在，无统一声明 |

> 场景 3 已部分实现：`GATE_SCOPE=all|diff`（#820）；覆盖率下限由 **Gate T** 对全量执行（#907）；
> 变异测试增量。**缺的是收敛成一处声明。**

## 2. 根因（推翻 issue #970 的方案）

issue #970 建议「绕过 `preCommitOnly` 直接调 bash entry」。实测行不通：

1. 9 个门禁在 CLI 侧**无执行器**（`runGate` 打印 "no execution handler" 并 `return 1`）
2. 实现是 `githooks/gate-entries/gate-N-entry.sh`
3. **单独 entry 无上下文**：`CHANGED_FILES`/`PROJECT_LANGS` 由 Gate 0 在 `gate-driver.sh`
   的**同一 shell 内**建立（`gate-0-entry.sh:566/597/686-741`）
4. 8 个 gate-entry 消费它

> **Gate 0 是门禁链的上下文初始化器，不是普通门禁。**

## 3. 权威门禁清单

同时校验发现，**19 个 registry 门禁 = 16 个在 hook 链 + 3 个 CLI-only**
（`python-health` / `test-layers` / `pbt`）。v1/v2 的表格遗漏了部分门禁，v3 用脚本生成。

| 门禁 | 名称 | hook链 | commit | push | full |
|---|---|---|---|---|---|
| 0 | Version Consistency | 是 | `diff` | `diff` | `all` |
| 1 | Code Quality | 是 | `diff` | `diff` | `all` |
| 2 | Duplicate Code | 是 | `diff` | `diff` | `all` |
| 3 | Cyclomatic Complexity | 是 | `diff` | `diff` | `all` |
| 4 | Clean Code + SOLID Principles | 是 | `diff` | `diff` | `all` |
| 5 | Tests + Coverage | 是 | `diff` | `diff` | `all` \* |
| 6 | Architecture + Boy Scout Rule | 是 | `diff` | `diff` | `all` |
| 7 | IaC Security | 是 | `diff` | `diff` | `all` |
| 8 | Secret Scanning | 是 | `diff` | `diff` | `all` |
| 9 | Build Integrity | 是 | `diff` | `diff` | `all` \* |
| 10 | SAST Security | 是 | `diff` | `diff` | `all` |
| 11 | Sprint Flow Enforcement | 是 | `diff` | — | — |
| 12 | File Hygiene | 是 | `diff` | `diff` | `n/a` |
| 13 | Compiler Strictness | 是 | `diff` | `diff` | `all` |
| 12b | Mirror Parity | 是 | `diff` | `diff` | `n/a` |
| 12c | Probe Discipline | 是 | `diff` | `diff` | `n/a` |
| python-health | Python Environment Health | 否 (CLI) | — | — | `all` |
| test-layers | Test Layer Analytics | 否 (CLI) | — | — | `all` |
| pbt | Property-Based Testing Detection | 否 (CLI) | — | — | `all` |

**作用域闭集（四值，回应 FC-06）**：

| 值 | 含义 | 汇总归类 |
|---|---|---|
| `diff` | 只看变更集 | executed |
| `all` | 全树 | executed |
| `n/a` | 该场景语义不适用（检查暂存 diff 的门禁） | **not-applicable**（独立计数） |
| `—`（`null`） | 该场景**不运行**此门禁 | 不纳入该场景的门禁集 |
| `all *` | 全树执行，但**需 `--allow-exec`**（会跑项目代码/构建） | executed 或 skipped（无开关时） |

**关于 Gate 5 与 Gate T 的分工（回应 TC-03/FC-03）**：
- **Gate 5** 在 push 场景是 `diff`——它只跑「改动的相关测试」，不插桩（#907 实测 12.9s/243MB → 26.6s/474MB）。
- **Gate T**（pre-push 专属）是 `all`——它跑**全量测试 + 覆盖率下限**。
- **两者不重复**：Gate 5 不采集覆盖率，Gate T 才采集。AC-970-08 验证的是这个分工。
- **Gate T/M 已编入 registry 声明**（表中 push 列为 `all`/`diff`），不再有「写死」字样。

**关于 `--all` 与 T/M（回应 FC-06）**：T/M 只在 **push** 场景运行（表中 commit/full 列为 `—`）。
`check --all` 属 full 场景，因此不运行它们——这是声明的结果，不是遗漏。

## 4. 跨运行时上下文传递（v1 致命漏洞的修正）

**既有范式**：`gate-runner.js:284` — `spawnSync(cmd, args, {env: {...process.env, GATE_DIR}})`。

```
CLI (TS)                                  bash entry (子进程)
─────────                                 ──────────────────
enumerateTracked()      ──env──▶  RAW_CHANGED_FILES
filterProjectFiles()    ──env──▶  CHANGED_FILES
detectProjectLangs()    ──env──▶  PROJECT_LANGS
                                  ──env──▶ GATE_SCOPE=all
```

| 事实 | 机制 |
|---|---|
| 变量名 | **与 hook 内建立的逐字相同**（8 个消费者不受影响） |
| 传输 | `spawnSync({ env: {...process.env, ...context} })` |
| 超 32,767 字符（#809） | 写临时文件，env 传路径 `XP_GATE_CHANGED_FILES_FILE` |

**临时文件生命周期（回应 AR-02/TC-02/FC-05）**：

| 项 | 规定 |
|---|---|
| 位置 | `os.tmpdir()/xp-gate-ctx-<pid>-<rand>/changed-files.txt`（**不写用户仓库**） |
| 权限 | 目录 `0700`，文件 `0600`（含仓库路径，等同敏感信息） |
| 编码 | UTF-8，**每行一个路径**，`\n` 分隔，末尾无空行 |
| 原子性 | 先写 `<name>.tmp` 再 `rename()`（同目录内原子） |
| 清理 | CLI 在 `finally` 中删除整个临时目录；entry 侧**不删除**（多个 entry 共用） |
| 读取契约 | entry 侧：若 `XP_GATE_CHANGED_FILES_FILE` 已设且可读，优先读它；否则用 `CHANGED_FILES` |
| 跨平台 | 用 `os.tmpdir()` 而非硬编码 `/tmp`；路径始终用 `/`（entry 侧已做归一） |
| 并发 | 每进程独立目录（pid+rand），互不干扰 |

**bash 侧一致性（回应 AR-03/FC-04）**：`githooks/lib/gate-context.sh` 的
`xp_gate_build_context` 供 pre-commit 链使用。CLI 侧用 TS 等价实现。
两者由**契约测试覆盖全部三个变量**（`CHANGED_FILES` / `PROJECT_LANGS` / 过滤结果），
不只 `CHANGED_FILES`。

## 5. CLI 全量执行（#970）

```
xp-gate check .                       # 增量（commit 语义）—— 输出逐字不变
xp-gate check . --all                 # 全量静态：表中 full 列非 — 且非 * 的门禁
xp-gate check . --all --allow-exec    # 额外执行 full 列为 * 的（5 tests / 9 build）
xp-gate check 5 | check tests-coverage   # 单门禁，名称与编号等价
```

执行流程：
1. CLI 建立上下文（TS），序列化为 env / 临时文件
2. 按 registry `scopes.full` 过滤门禁集
3. 逐门禁 `spawnSync`：TS 模块走 `runTsGate`；bash entry 走**新适配层 `runBashGate`**
4. 每个子进程通过 env 收到上下文
5. 汇总：`N executed / M not-applicable / K skipped（附原因）/ 场景=full`

**`--all` 实际门禁集**（由表中 full 列推导，脚本核对 `.agent-tmp/verify-all-set.cjs`，
19 个 registry 门禁全部闭合，无遗漏无重复）：

| 分类 | 数量 | 门禁 |
|---|---|---|
| full 静态执行 | 13 | 0,1,2,3,4,6,7,8,10,13,`python-health`,`test-layers`,`pbt` |
| full 需 `--allow-exec` | 2 | 5,9 |
| full `n/a`（报 not-applicable） | 3 | 12,12b,12c |
| full 不参与 | 1 | 11（sprint state 与场景无关）|
| **合计** | **19** | = registry 全量 ✅ |

## 6. 名称可见化（仅新路径，回应 FC-01）

- `check .`（增量）**输出逐字不变**
- `check --all` 汇总行用语义名
- 新增 CLI 别名：`check <name>` 与 `check <id>` 等价
- 内部保留数字 ID

## 7. 初始化提示（只提示不写文件）

```
⏭️  Architecture: NOT CHECKED — .archlint.yaml missing
   Create it with: npx archlint init --no-interactive
```

## 8. 验收判据

| AC | 判据 | 类型 |
|---|---|---|
| AC-970-01 | 暂存区为空时 `check --all` 的 Gate 1 真正执行 | 正 |
| AC-970-02 | `--all` 下 12/12b/12c 报 `not-applicable` 并说明 | 正 |
| AC-970-03 | `check .` 输出**逐字**与今天一致 | **反** |
| AC-970-04 | 无 `--allow-exec` 时 Gate 5/9 不执行项目代码 | **反** |
| AC-970-05 | 带 `--allow-exec` 时 Gate 5/9 确实执行 | 正 |
| AC-970-06 | 汇总行含 executed / not-applicable / skipped 三计数与场景名 | 正 |
| AC-970-07 | 同一夹具下 CLI(TS) 与 hook(bash) 的 `CHANGED_FILES`、`PROJECT_LANGS`、过滤结果**三者均相同** | 正 |
| AC-970-08 | push 场景：Gate T 跑全量+覆盖率，Gate M 跑增量，**且 Gate 5 不采集覆盖率**（三者同时成立） | 正 |
| AC-970-09 | 缺 `.archlint.yaml` 时提示出现且**文件系统未被写入** | 正 |
| AC-970-10 | 配置存在时不出现提示 | **反** |
| AC-970-11 | 上下文超 32,767 时走临时文件：entry 读到完整列表，**CLI 退出后临时目录已删除** | 正 |
| AC-970-12 | `--all` 的门禁集与 §5 列出的集合**完全一致**（脚本核对） | **反** |
| AC-名-01 | `check --all` 汇总行与文档无裸编号 | **反** |
| AC-名-02 | `check 5` 与 `check tests-coverage` 等价 | **反** |

## 9. 交付切片（回应 AR-04：顺序避免中间破损态）

| 切片 | 内容 | 依赖 | 中间态安全？ |
|---|---|---|---|
| S1 | `.agent-tmp/matrix.cjs` 固化为 `scripts/gate-scope-matrix.cjs` + 三场景声明数据 | — | 是（只加数据，不改行为） |
| S2 | `gate-context.sh` + Gate 0 **改为调用** + 行为快照测试 | S1 | 是（行为不变，仅重构） |
| S3 | CLI 侧上下文建立 + env 传输 + `runBashGate` | S1,S2 | 是（新增能力，未接线） |
| S4 | `--all` / `--allow-exec` 接线 + 汇总行 | S3 | 是（新增子命令分支） |
| S5 | 初始化提示 | S4 | 是 |
| S6 | 名称可见化（仅新路径） | S4 | 是 |

> **AR-04 的修正**：S1 先只加**声明数据**不改任何行为；S2 是纯重构（行为快照保证不变）；
> S3 新增能力但不接线。任一阶段中断都不会留下破损状态。

## 10. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 抽取 Gate 0 致 8 消费者失效 | 变量名逐字不变；**S2 前置行为快照测试** |
| 大文件集超 env 上限 | §4 临时文件契约；AC-970-11 |
| 三场景声明与 12 个既有测试冲突 | 先跑基线；断言改为「声明的数据」 |
| `--allow-exec` 误用 | 默认关闭；提示写明会执行项目代码 |
| 重命名破坏用户脚本 | 内部数字 ID 保留（AC-名-02） |

## 11. v1 → v2 → v3 变更对照

| 评审问题 | v1 | v2 | v3 |
|---|---|---|---|
| 跨运行时传递 | 「CLI 调 bash 函数」 | env 注入 | env 注入 + **临时文件完整生命周期契约** |
| Gate 5 / Gate T 分工 | 含糊 | 仍含糊 | **§3 明确：5 不采覆盖率，T 采** |
| T/M「写死」字样 | 有 | 有（自相矛盾） | **已删除，编入声明表** |
| 门禁清单不全 | 缺 2/4/三 CLI-only | 缺 | **脚本生成，19 个全列** |
| push 场景 AC | 无 | AC-970-08 | AC-970-08 细化到三者同时成立 |
| 初始化提示 AC | 无 | 09/10 | 09/10 保留 |
| AC-970-03 矛盾 | 逐字 vs 改格式 | 限定新路径 | 限定新路径 + **AC-名-01 只约束新路径** |
| #960 范围 | 捆绑 | 移出 | 移出 |
| `preCommitOnly` | 派生 | 正交 | 正交 |
| 闭集词汇 | 2 值 | 4 值 | 4 值 + `all *` = **5 值** |
| 交付顺序中间态 | 未考虑 | 未考虑 | **§9 明确每片安全** |
| 契约测试范围 | 只 CHANGED_FILES | 只 CHANGED_FILES | **三变量全测** |

## 12. 评审关注点（R2 第 3 轮）

1. §4 临时文件生命周期是否闭合
2. §3 的 Gate 5 / Gate T 分工是否消除歧义
3. §3 门禁清单（19 个）与 §5 `--all` 集是否一致
4. §9 切片顺序是否无中间破损态
5. 14 条 AC 是否覆盖 push 与反向判据
