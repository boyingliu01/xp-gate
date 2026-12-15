# 三场景门禁模型 + #970 — 设计 v4

> Sprint：sprint-2026-12-14-08 ｜ 分支 `sprint/2026-12-14-01` ｜ 2026-12-14
>
> **v4 修订**（回应第 4 轮评审两席一致意见）：
> - **撤回 v3 的「两份声明 + 一致性测试」**——两席都指出它就是本仓反复出现的
>   「同一事实两份答案」。改为**并入既有 registry，单一来源**。
> - 补齐实测：registry 未登记的门禁不是 1 个（T），而是 **3 个**（MP / T / DELPHI）。
> - 所有表格由 `.agent-tmp/matrix4.cjs` 生成，且解析**锚定到 `GATE_REGISTRY_ROWS` 数组**，
>   避免把注释里的示例行当成数据（v3 踩过这个坑）。
>
> 状态：**待 APPROVAL**

---

## 1. 问题陈述

| 场景 | 触发 | 期望 | 现状 |
|---|---|---|---|
| **full** | `xp-gate check --all` | 全面完整 + 初始化提示 | **9 个门禁静默 SKIP**，无初始化能力 |
| **commit** | pre-commit | 增量，快速反馈 | 已正确 |
| **push** | pre-push | **按门禁个体**决定增量/全量 | 机制存在，无统一声明 |

## 2. 根因（推翻 issue #970 的方案）

issue #970 建议「绕过 `preCommitOnly` 直接调 bash entry」。实测行不通：

1. 9 个门禁在 CLI 侧**无执行器**（`runGate` 打印 "no execution handler" 并 `return 1`）
2. 实现是 `githooks/gate-entries/gate-N-entry.sh`
3. **单独 entry 无上下文**：`CHANGED_FILES`/`PROJECT_LANGS` 由 Gate 0 在 `gate-driver.sh`
   的**同一 shell 内**建立（`gate-0-entry.sh:566/597/686-741`），8 个 gate-entry 消费它

> **Gate 0 是门禁链的上下文初始化器。**

## 3. 门禁全集（实测，`matrix4.cjs`）

**21 个已登记 + 3 个待登记 = 24。**  `pre-push` 实际驱动 7 个（MP/T/M/DELPHI/ML/UI/S），
其中 **MP / T / DELPHI 未被 registry 登记** —— 它们在跑，但 `gate-capability` 看不到。

| 门禁 | 名称 | 阶段 | commit | push | full |
|---|---|---|---|---|---|
| 0 | version-consistency | pre-commit | `diff` | `diff` | `all` |
| 1 | code-quality | pre-commit | `diff` | `diff` | `all` |
| 2 | duplicate-code | pre-commit | `diff` | `diff` | `all` |
| 3 | complexity | pre-commit | `diff` | `diff` | `all` |
| 4 | principles | pre-commit | `diff` | `diff` | `all` |
| 5 | tests-coverage | pre-commit | `diff` | `diff` | `all` * |
| 6 | architecture | pre-commit | `diff` | `diff` | `all` |
| 7 | iac-security | pre-commit | `diff` | `diff` | `all` |
| 8 | secret-scanning | pre-commit | `diff` | `diff` | `all` |
| 9 | build-integrity | pre-commit | `diff` | `diff` | `all` * |
| 10 | sast | pre-commit | `diff` | `diff` | `all` |
| 11 | sprint-flow | pre-commit | `diff` | — | — |
| 12 | file-hygiene | pre-commit | `diff` | `diff` | `n/a` |
| 12b | mirror-parity | pre-commit | `diff` | `diff` | `n/a` |
| 12c | probe-discipline | pre-commit | `diff` | `diff` | `n/a` |
| 13 | compiler-strictness | pre-commit | `diff` | `diff` | `all` |
| M | mutation | pre-push | — | `diff` | — |
| ML | mock-layering | pre-push | — | `diff` | — |
| UI | ui-sprint | pre-push | — | `diff` | — |
| MW | code-walkthrough | pre-push | — | `diff` | — |
| S | prepush-sprint | pre-push | — | `diff` | — |

rows: 21

> **S0 切片补登记 T / MP / DELPHI**。这不是本 sprint 的新设计，是**既存缺陷**，
> 且是三场景声明的前置（声明表要覆盖所有门禁）。
> registry 表头已声明其职责是 *identity bookkeeping only*（#769），补登记**不改变执行行为**。

**作用域闭集（5 值）**：

| 值 | 含义 | 汇总归类 |
|---|---|---|
| `diff` | 只看变更集 | executed |
| `all` | 全树 | executed |
| `all *` | 全树但**需 `--allow-exec`**（跑项目代码/构建） | executed / skipped |
| `n/a` | 该场景缺**语义输入**（需要暂存 diff） | not-applicable（独立计数） |
| `—` | 该场景**不运行**此门禁 | 不纳入该场景门禁集 |

## 4. 单一来源（回应 AR/FC 一致意见）

**不新增 `gate-scope-table.sh`。** `scopes` 作为 `GATE_REGISTRY_ROWS` 的**第 6 列**：

```
name | id | impl | blocks | stage | scopes
sast | 10 | gate-10.sh | YES | pre-commit | diff,diff,all
```

- 追加列，**不移动既有列**——与表头现有注释「the `hook` field is LAST so a 4-field
  reader keeps working」同一原则。5 字段 reader 继续工作，scopes 是可选的第 6 段。
- CLI 侧 `gate-runner.js` 的 `GATE_REGISTRY` **不再另立作用域表**：由
  `gate-identity.js` 读取 `gate-registry.sh`（该模块已存在且已强制三副本一致）。
- 这样「门禁是谁、在哪跑、什么场景跑多少」**只有一份数据**。

## 5. 跨运行时上下文传递

既有范式：`gate-runner.js:284` — `spawnSync(cmd,args,{env:{...process.env, GATE_DIR}})`。

```
CLI (TS)                                   bash entry (子进程)
─────────                                  ──────────────────
enumerateTracked()      ──env──▶  RAW_CHANGED_FILES
filterProjectFiles()    ──env──▶  CHANGED_FILES
detectProjectLangs()    ──env──▶  PROJECT_LANGS
                                  ──env──▶ GATE_SCOPE=all
```

**bash 侧**：`githooks/lib/gate-context.sh` 提供 `xp_gate_build_context <scope>`，
Gate 0 改为调用它。**CLI 侧**：复用同一份 bash 实现（**不写第二份 TS 实现**）——
这正是第 4 轮评审 FC 席指出的「S2 的共享文件让等价性成为结构性的」。
CLI 通过 `bash -c 'source gate-context.sh && xp_gate_build_context all && 输出 JSON'` 取得上下文。

**临时文件契约**（回应 F4 与两席意见）：
- 位置 `os.tmpdir()/xp-gate-ctx-<pid>-<rand>/changed-files.txt`（不写用户仓库）
- 权限 0700 / 0600；UTF-8 每行一路径；`.tmp` 后原子 `rename()`
- **清理用 pid 存活检测，不用年龄**：启动时遍历同类目录，对目录名里的 pid 执行
  `kill -0`；进程已死才删。年龄阈值会误删长跑的 `--allow-exec` 运行（评审 FC-02）
- entry 侧不删除（多 entry 共用）

## 6. CLI 全量执行

```
xp-gate check .                       # 增量（commit 语义）—— 输出逐字不变
xp-gate check . --all                 # full 列非 — 且非 * 的门禁
xp-gate check . --all --allow-exec    # 追加 full 列为 * 的门禁
xp-gate check 5 | check tests-coverage   # 单门禁，名称与编号等价
```

流程：① 建立上下文（bash 实现，经 `XP_GATE_ONLY_GATE` 与文件集注入）② 按 scopes.full 过滤
③ 逐门禁 `spawnSync`（TS 走 `runTsGate`；bash 走新适配层 `runBashGate`）④ 汇总三计数。

## 7. 名称可见化（仅新路径）

`check .`（增量）输出逐字不变；`check --all` 汇总行用语义名；新增名称别名；内部保留数字 ID。

## 8. 初始化提示（只提示不写文件）

```
⏭️  Architecture: NOT CHECKED — .archlint.yaml missing
   Create it with: npx archlint init --no-interactive
```

## 9. 验收判据

| AC | 判据 | 类型 |
|---|---|---|
| AC-970-01 | 暂存区为空时 `check --all` 的 Gate 1 真正执行 | 正 |
| AC-970-02 | `--all` 下 12/12b/12c 报 not-applicable，理由写明「缺暂存 diff 语义」 | 正 |
| AC-970-03 | `check .` 输出**逐字**与今天一致 | **反** |
| AC-970-04 | 无 `--allow-exec` 时 5/9/python-health 不执行 | **反** |
| AC-970-05 | 带 `--allow-exec` 时确实执行 | 正 |
| AC-970-06 | 汇总行含 executed / not-applicable / skipped 与场景名 | 正 |
| AC-970-07 | CLI 与 hook 的上下文**来自同一份 bash 实现**（结构性，非断言相等） | 正 |
| AC-970-08 | push：Gate T 跑全量+覆盖率、Gate M 跑增量、Gate 5 不采覆盖率（**夹具断言产物**，非退出码） | 正 |
| AC-970-09 | 缺配置时提示且**文件系统未被写入** | 正 |
| AC-970-10 | 配置存在时不提示 | **反** |
| AC-970-11 | 超 32767 走临时文件；entry 读全；**进程死后的目录被下次运行按 pid 存活检测清理** | 正 |
| AC-970-12 | 门禁全集 = registry ∧ pre-push 驱动集（双向），**并集无遗漏** | **反** |
| AC-970-13 | T / MP / DELPHI 已登记且 `gate-capability` 列出 | 正 |
| AC-970-14 | pre-push 驱动的每个门禁都可被 registry 命名 | **反** |
| AC-970-15 | scopes 是 registry 第 6 列；**不存在第二份作用域表** | **反** |
| AC-名-01 | `check --all` 汇总行与文档无裸编号 | **反** |
| AC-名-02 | `check 5` 与 `check tests-coverage` 等价 | **反** |

> **AC-970-07 的规避说明**：不写「TS 与 bash 各实现一遍再断言相等」——
> 那本身就是两份事实。改为 bash 单实现、TS 调用它，等价性成为**结构性的**。

## 10. 交付切片

| 切片 | 内容 | 中间态安全 |
|---|---|---|
| **S0** | 补登记 T / MP / DELPHI + 双向全集测试（**不改变执行行为**） | ✅ 纯补数据 |
| S1 | `scopes` 作为 registry 第 6 列（只加数据，消费方未读） | ✅ 无人读 |
| S2 | `gate-context.sh` + Gate 0 改为调用 + **golden 快照**（记录重构前每个门禁收到的 `CHANGED_FILES`/`PROJECT_LANGS`） | ✅ 快照先红后绿 |
| S3 | CLI 调 bash 上下文 + `runBashGate`（新增，未接线） | ✅ 不可达 |
| S4 | `--all` / `--allow-exec` 接线 + 汇总行 | ✅ 新增分支 |
| S5 | 初始化提示 | ✅ |
| S6 | 名称可见化（仅新路径） | ✅ |

**S2 的「行为等价」形式化定义**（回应 TC-05）：在 3 个夹具（空暂存 / 单文件 / 多语言）
上记录重构**前后**每个门禁收到的 `CHANGED_FILES`、`PROJECT_LANGS` 的**逐字节**内容，
两者必须相同；快照文件入库，作为后续回归基准。

## 11. 风险

| 风险 | 缓解 |
|---|---|
| 抽取 Gate 0 致 8 消费者失效 | 变量名逐字不变 + S2 golden 快照 |
| 大文件集超 env 上限 | 临时文件契约 + AC-970-11 |
| scopes 与 12 个既有测试冲突 | 先跑基线；断言改为读声明数据 |
| `--allow-exec` 误用 | 默认关闭 + 提示写明 |
| 重命名破坏脚本 | 内部数字 ID 保留 |

## 12. 与 #936 的关系

不处理。#936（Gate 3 的 CLI/hook 两套实现）单独立项——本 sprint 已含 S0–S6。

## 13. 评审关注点（第 5 轮）

1. §4 单一来源（registry 第 6 列）是否真正消除了「两份事实」
2. §5「bash 单实现、CLI 调用它」是否可接受（性能：每次多一次 bash 进程）
3. §10 S2 的 golden 快照是否足以定义「行为等价」
4. T / MP / DELPHI 补登记是否应拆出本 sprint 单独提交
5. 17 条 AC 是否覆盖所有反向判据
