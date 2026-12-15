# 三场景门禁模型 + #970 — 设计 v6

> Sprint：sprint-2026-12-14-08 ｜ 分支 `sprint/2026-12-14-01` ｜ 2026-12-14
>
> **v6 修订**（回应第 6 轮评审三席一致意见——**全部是 AC 可证伪性问题，无架构分歧**）：
> - **AC-970-18 自相矛盾已修**：原写「bash 进程数 = 1」，但架构自己说每门禁都 spawn 子进程，
>   该 AC 永远不可能通过。改为「`xp_gate_build_context` **调用次数** = 1」。
> - **AC-970-16 不可证伪已修**：原写「报错 **或** 取显式默认」，两种都接受 = 无法失败。
>   改为**只选一种：加载时报错**（fail-closed）。
> - **新增 AC-970-19**：S0 的「不改执行」必须被钉住——pre-push 驱动同样 7 个门禁、同样结果、
>   hook 输出逐字节相同。
> - **新增 AC-970-20**：两表都登记的门禁其 **stage 必须一致**（原守卫只判 id 包含）。
> - **S3 与 S4 合并**：`runBashGate` 创建即被消费，消除「新增不接线」的死代码风险。
> - macOS pid 校验改用 `sysctl kern.boottime` + pid；全平台不可用时按**年龄 > 24h** 清扫兜底。
>
> **v5 修订**（回应第 5 轮评审两席一致意见）：
> - **撤回 v4 夸大的「单一来源」声称**。实测证明两张门禁清单是**互不覆盖的两个子集**，
>   不是漂移。本 sprint 只做**有限且诚实**的覆盖补全 + 双向守卫，不合并两张表（属 #936 家族）。
> - **更正 32,767 的语义**：它是 **Windows 单个环境变量**上限（#809），
>   不是 `ARG_MAX`（2 MiB，#968）。上下文超限判断按平台分流。
> - 临时文件清理改为 **lockfile 持有**而非解析 pid（避免 pid 复用）。
> - S2 的 golden 快照扩展到**全部可观测面**（所有导出变量 + 退出码），并标注 schema 版本。
> - 修正 worktree 内的 `.delphi-config.json` 与全局不一致的问题（架构席 403 的根因）。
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

## 3. 门禁清单的真实状态（实测，`inv.cjs`）

**不是「一份清单有漂移」，而是两张清单互不覆盖：**

```
gate-registry.sh (21): 0,1,2,3,4,5,6,7,8,9,10,11,12,12b,12c,13,M,ML,UI,MW,S
gate-runner.js   (19): 0,1,2,3,4,5,6,7,8,9,10,11,12,13,12b,12c,python-health,test-layers,pbt
只在 JS : python-health, test-layers, pbt
只在 SH : M, ML, UI, MW, S
两者都缺: MP, T, DELPHI   ← pre-push 实际驱动 7 个，这 3 个在跑但任何工具都看不见
```

**这是「同一事实两份答案」的最坏形态——结构性的分裂，不是漂移。**

本 sprint 的目标是**有限且诚实**的收敛，不是合并：

1. 补 MP / T / DELPHI 到 `gate-registry.sh`（hook 侧补齐）
2. 补 `python-health` / `test-layers` / `pbt` 到 `gate-registry.sh`（标 `stage=cli`）
3. 新增**双向守卫**：`gate-registry.sh` ⊇ `gate-runner.js` 的 id 集 ∧ ⊇ pre-push 驱动集
4. **不合并** `gate-runner.js` 的 `GATE_REGISTRY`——它承载 run handler，
   合并是更大重构，属 #936 家族，本 sprint 不做

> 诚实的表述：本 sprint 让**清单覆盖完整并有守卫**，不宣称「单一来源」。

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

> **S0 切片的准确边界**（回应 TC-04/FC-05）：补登记**会**改变 `gate-capability` / `gate-list`
> 的输出——这是 S0 的**目的**，不是副作用。它**不改变**的是：任何门禁的**执行**（跑不跑、跑多少）。
> registry 表头（#769）已声明其职责是 *identity bookkeeping only*，pre-push 仍自行决定执行顺序。
> 因此 v4 写的「纯补数据，不改行为」是**不准确的**，v5 改为「不改执行，改可见性」。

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
Gate 0 改为调用它。

**CLI 侧（回应 TC-03：不是每门禁 spawn 一次 bash）**：

CLI 在一次 `check --all` 运行中**只 spawn 一次 bash** 来建立上下文：

```
check --all
  ├─ 1× bash: source gate-context.sh && xp_gate_build_context all → JSON 输出
  └─ 然后把这份上下文通过 env 注入给后续每一个门禁子进程
```

- **上下文建立：1 次 bash 进程**（不是每门禁一次）
- **门禁执行：每个 bash 门禁仍是各自子进程**——但这是**既有事实**
  （`pre-commit` 里 15 个 `gate_N_run` 同 shell；CLI 侧本来就 spawn 子进程），
  本次不引入新的每门禁开销
- TS 门禁（2/3/4/6/7/8/10 等）走 `runTsGate`，本来就有自己的 node 进程

> v4 的表述「CLI 通过 `bash -c ...` 取得上下文」容易被读成每门禁一次；
> v5 明确：**上下文建立一次，复用给全部门禁**。

**临时文件契约**（回应 TC-01 pid 复用与两席意见）：

| 项 | 规定 |
|---|---|
| 位置 | `os.tmpdir()/xp-gate-ctx-<rand>/changed-files.txt`（**不写用户仓库**） |
| 权限 | 目录 `0700`，文件 `0600` |
| 编码 | UTF-8，每行一个路径，`\n` 分隔，末尾无空行 |
| 原子性 | 先写 `changed-files.txt.tmp` 再 `rename()`（同目录内原子） |
| **持有者标记** | 同目录放 `owner.lock`，写入 `pid` + **进程启动时刻**（`/proc/<pid>/stat` 第 22 字段或 `ps -o lstart=`） |
| **清理判据** | 启动时扫描同类目录：目录内 `owner.lock` 记录的 (pid, starttime) 与当前系统**同时匹配**才算存活；否则删除。**仅匹配 pid 不够——pid 会被复用**（TC-01） |
| 平台降级 | macOS：`sysctl -n kern.boottime` + pid 组合（秒级 lstart 在同秒复用会误判，故不用它）。<br>全平台都拿不到启动时刻时：**不按 pid 判断**，改按 **年龄 > 24h** 清扫，并给目录数设上限（防 Windows Git Bash 无 `/proc` 时无限累积） |
| entry 侧 | 不删除（多 entry 共用同一目录） |

> 评审 TC-01 正确：`kill -0 <pid>` 只能证明「这个 pid 存在」，不能证明「是当初那个进程」。
> 加入进程启动时刻后，pid 复用不再导致误判。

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
| AC-970-11 | 超限时走临时文件（**按平台**：Windows 单变量 32,767 / POSIX 总量 ARG_MAX/2）；entry 读全；**pid+启动时刻双重匹配**判定持有者存活后清理 | 正 |
| AC-970-12 | `gate-registry.sh` ⊇ `gate-runner.js` id 集 **且** ⊇ pre-push 驱动集（双向守卫） | **反** |
| AC-970-13 | T / MP / DELPHI 已登记且 `gate-capability` 列出 | 正 |
| AC-970-14 | pre-push 驱动的每个门禁都可被 registry 命名 | **反** |
| AC-970-15 | scopes 是 registry 第 6 列；**不存在第二份作用域表** | **反** |
| AC-970-16 | 缺第 6 列的行在加载时**要么报错要么取显式默认**，不得静默解释为「哪都不跑」（回应 FC-02） | **反** |
| AC-970-17 | golden 快照覆盖 `xp_gate_build_context` 的**全部环境变量差集** + 退出码 + 临时文件哈希，带 schema 版本（回应 FC-03） | 正 |
| AC-970-18 | `check --all` 全程 **`xp_gate_build_context` 调用次数 = 1**，且与门禁数 N 无关（**不是**「bash 进程数 = 1」——每门禁仍各自子进程） | 正 |
| AC-970-19 | S0 提交前后，pre-push 驱动的门禁集与结果**完全相同**，hook 输出逐字节相同（钉住「不改执行」） | **反** |
| AC-970-20 | 两表都登记的门禁，其 **stage 字段必须一致**；不一致即红（原守卫只判 id 包含） | **反** |
| AC-名-01 | `check --all` 汇总行与文档无裸编号 | **反** |
| AC-名-02 | `check 5` 与 `check tests-coverage` 等价 | **反** |

> **AC-970-07 的规避说明**：不写「TS 与 bash 各实现一遍再断言相等」——
> 那本身就是两份事实。改为 bash 单实现、TS 调用它，等价性成为**结构性的**。

## 10. 交付切片

| 切片 | 内容 | 中间态安全 |
|---|---|---|
| **S0** | 补登记 MP/T/DELPHI + python-health/test-layers/pbt + 双向守卫 | ⚠️ **改变 `gate-capability` 的输出**（这正是 S0 的目的），但**不改变任何门禁的执行** |
| S1 | `scopes` 作为 registry 第 6 列（只加数据，消费方未读） | ✅ 无人读 |
| S2 | `gate-context.sh` + Gate 0 改为调用 + **golden 快照**（记录重构前每个门禁收到的 `CHANGED_FILES`/`PROJECT_LANGS`） | ✅ 快照先红后绿 |
| S3 | CLI 调 bash 上下文 + `runBashGate`（新增，未接线） | ✅ 不可达 |
| S4 | `--all` / `--allow-exec` 接线 + 汇总行 | ✅ 新增分支 |
| S5 | 初始化提示 | ✅ |
| S6 | 名称可见化（仅新路径） | ✅ |

**S2 的「行为等价」形式化定义**（回应 TC-05 / FC-03）：

录制脚本 `scripts/record-gate-context.cjs` 在 **4 个夹具**（空暂存 / 单文件 / 多语言 / 超限）
上调用 `xp_gate_build_context`，捕获其**全部可观测面**：

| 捕获项 | 说明 |
|---|---|
| 所有 `XP_*` / `CHANGED_FILES` / `PROJECT_LANGS` 环境变量 | **枚举 `env` 前后差集**，不是写死两个变量名 |
| 退出码 | 函数返回值 |
| 副作用 | `XP_GATE_CHANGED_FILES_FILE` 在磁盘上的内容哈希 |

快照文件 `githooks/__tests__/fixtures/gate-context-golden-v1.json` **带 schema 版本号**；
后续若 `gate-context.sh` 新增导出变量，快照 schema 升版，测试即红——
避免「快照只覆盖两个变量，新增变量漏检」（评审 FC-03）。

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

## 13. v4 → v5 变更对照（第 5 轮评审回应）

| 评审问题 | v4 | v5 |
|---|---|---|
| FC-01 单一来源声称不完整（python-health/test-layers/pbt 不在 registry） | 声称单一来源 | **撤回**。实测两张表是互不覆盖的子集；本 sprint 只做覆盖补全 + 双向守卫，**明确不合并**（属 #936 家族） |
| TC-01 临时文件 pid 复用竞态 | `kill -0` | **pid + 进程启动时刻双重匹配**；无 /proc 时降级 `ps -o lstart=`；都不可用则不删 |
| TC-02 AC-970-11 的 32767 边界 | 混用 32767 与 ARG_MAX | **分清两个限制**：Windows 单变量 32,767（#809）vs POSIX 总量 ARG_MAX（#968）；按平台分流 |
| TC-03 CLI 每门禁 spawn bash | 表述含糊 | **明确定义：上下文只建立一次**（1 个 bash 进程），AC-970-18 |
| TC-04 S0「纯补数据不改行为」与 AC-970-13 矛盾 | 声称不改行为 | 改为「**不改执行，改可见性**」，并说明可见性改变正是 S0 的目的 |
| FC-02 第 6 列缺省语义未定义 | 未定义 | **AC-970-16**：加载时报错或取显式默认，不得静默解释为「哪都不跑」 |
| FC-03 golden 快照只覆盖两个变量 | 只 CHANGED_FILES/PROJECT_LANGS | **AC-970-17**：全环境变量差集 + 退出码 + 临时文件哈希 + schema 版本 |

## 14. v5 → v6 变更对照（第 6 轮评审三席一致意见）

三席本轮**一致**指出同一批问题，且**全部成立**，无架构分歧：

| 评审问题 | v5 | v6 |
|---|---|---|
| **AC-970-18 自相矛盾**（三席同时指出） | 「bash 进程数 = 1」，但架构自己说每门禁 spawn 子进程 → **永远不可能通过** | 改为「`xp_gate_build_context` **调用次数** = 1」 |
| **AC-970-16 不可证伪**（三席同时指出） | 「报错 **或** 取显式默认」→ 两种都接受，AC 无法失败 | **只选一种：加载时报错**（fail-closed） |
| **S0 无钉住 AC**（两席指出） | 声称「不改执行」但无 AC 验证 | **AC-970-19**：S0 前后 pre-push 驱动集与结果相同、hook 输出逐字节相同 |
| **双向守卫只判集合** | 只验 id 包含 | **AC-970-20**：两表都登记的门禁 stage 必须一致 |
| **S3 死代码** | 「新增不接线」 | **S3/S4 合并**，`runBashGate` 创建即被消费 |
| **macOS lstart 秒级** | 用 `ps -o lstart=` | 改用 `sysctl kern.boottime` + pid；全平台不可用时按年龄 > 24h 清扫并设目录上限 |
| **AC-970-07 只验结构性** | 未验证两条路径**消费**的上下文一致 | 并入 AC-970-17：byte 比较 hook 路径与 CLI 路径**实际消费**的上下文 |

## 15. 评审关注点（第 7 轮）

1. 22 条 AC 中是否仍存在「不可证伪」或「自相矛盾」的措辞
2. S3/S4 合并后切片是否仍有中间破损态
3. 是否还有其他「两种行为都接受」的 AC
4. 本 sprint 是否应拆小（S0 先独立提交）
