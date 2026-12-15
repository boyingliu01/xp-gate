# 三场景门禁模型 + #970 全量检查 — 设计 v2

> 日期：2026-12-14 ｜ Sprint：sprint-2026-12-14-08 ｜ 分支：`sprint/2026-12-14-01`
>
> **v2 修订**：v1 经 delphi 三席 5 轮评审全部 REQUEST_CHANGES（未达成共识）。
> 本版逐条修正 12 个 blocking 问题，见 §8「v1 → v2 变更对照」。
>
> 状态：**待 APPROVAL**

---

## 1. 问题陈述

| 场景 | 触发 | 期望 | 现状 |
|---|---|---|---|
| **full** | `xp-gate check --all` | 全面完整 + 初始化提示 | **9 个门禁静默 SKIP**，无初始化能力 |
| **commit** | pre-commit | 增量，快速反馈 | 已正确 |
| **push** | pre-push | **按门禁个体**决定增量/全量 | 机制已存在，但无统一声明 |

> **场景 3 已部分实现**（PREP 实测）：`GATE_SCOPE=all|diff`（#820）已存在，Gate 3/8 已读它；
> 覆盖率下限由 **Gate T** 对**全量运行**执行（#907 + `stage-lib.sh`）；变异测试写死增量。
> **缺的是把这四处散落约定收敛成一处可审查的声明。**

## 2. 根因（推翻 issue #970 的方案）

issue #970 建议「绕过 `preCommitOnly` 短路直接调 bash entry」。**实测行不通**：

1. 9 个门禁在 CLI 侧**无执行器**（`runGate` 打印 "no execution handler" 并 `return 1`）
2. 其实现是 `githooks/gate-entries/gate-N-entry.sh`
3. **单独 entry 无上下文**：`CHANGED_FILES`/`PROJECT_LANGS` 由 Gate 0 在
   `gate-driver.sh` 的**同一 shell 内**建立（`gate-0-entry.sh:566/597/686-741`）
4. 8 个 gate-entry 消费这些变量（0/1/2/5/6/9/12b/13）

> **Gate 0 是门禁链的上下文初始化器，不是普通门禁。**

## 3. 设计

### 3.1 跨运行时上下文传递（v1 缺失，v2 核心修正）

**事实基座**：既有跨运行时范式在 `gate-runner.js:284` —
`spawnSync(cmd, args, { env: { ...process.env, GATE_DIR: scriptDir } })`。
TS 侧通过**子进程环境变量**向 bash 传值是本仓既有做法，不是新发明。

**设计**：上下文由 **CLI（TS）侧建立并序列化，通过 env 注入每个子进程。**

```
CLI (TS)                          bash entry (子进程)
─────────                         ──────────────────
xp_gate_build_context 的
  TS 等价物：
  enumerateTracked()      ──env──▶  RAW_CHANGED_FILES
  filterProjectFiles()    ──env──▶  CHANGED_FILES
  detectProjectLangs()    ──env──▶  PROJECT_LANGS
                          ──env──▶  GATE_SCOPE=all
```

| 传输事实 | 机制 |
|---|---|
| 变量值 | `spawnSync(..., { env: {...process.env, CHANGED_FILES, PROJECT_LANGS, GATE_SCOPE} })` |
| 变量名 | **与 hook 内建立的逐字相同**（8 个消费者不受影响） |
| 大文件集 | env 单变量上限 32,767 字符（#809 已记录）→ 超限时**写入临时文件**，env 传路径，entry 侧 `XP_GATE_CHANGED_FILES_FILE` 读 |

> **这解决了 v1 的致命漏洞**：v1 说「CLI 调 bash 函数」，但 TS 无法进程内调 bash 函数；
> 上下文也不会跨进程存活。v2 明确：**TS 建立 → env 传输 → 每个 entry 子进程各自持有**。

**bash 侧一致性**：`githooks/lib/gate-context.sh` 提供 `xp_gate_build_context`，
供 pre-commit 链使用（Gate 0 改为调用它）。CLI 侧不复用该 bash 函数，
而是用 **TS 等价实现**（`enumerate-tracked` 已有）。两者通过**契约测试**保证一致
（AC-970-07：同一夹具下两侧文件集相同）。

### 3.2 抽出 bash 侧上下文建立器

新增 `githooks/lib/gate-context.sh`：

```bash
xp_gate_build_context <scope>   # scope: diff | all
```

- `RAW_CHANGED_FILES` ← `diff`: `git diff --cached` / `all`: `git ls-files`
- `CHANGED_FILES` ← 过滤后（沿用现有 `MIRROR_PATH_FILTER` + 依赖产物排除）
- `PROJECT_LANGS` ← 按 CHANGED_FILES 扩展名推导

**约束**：变量名与语义**逐字不变**；Gate 0 改为调用，自身 VERSION 判定不变。

> **#960 已移出本 sprint**（v1 的范围蔓延，AR-02/FC-05）。理由见 §8。

### 3.3 三场景声明（数据化）

`GATE_REGISTRY` 每项新增 `scopes`。**作用域是闭集**（回应 FC-06）：

| 值 | 含义 | 汇总归类 |
|---|---|---|
| `'diff'` | 只看变更集 | executed |
| `'all'` | 全树 | executed |
| `'n/a'` | **该场景语义不适用**（检查的是暂存 diff） | **not-applicable**（独立计数） |
| `null` | 该场景**不运行此门禁**（如 T/M 不在 commit 跑） | 不计数（不在该场景的门禁集内） |

| 门禁 | commit | push | full |
|---|---|---|---|
| 0 上下文初始化 | diff | diff | all |
| 1 code-quality | diff | diff | all |
| 2 duplication | diff | diff | all |
| 3 complexity | diff | diff | all |
| 4 principles | diff | diff | all |
| 5 tests | diff（不插桩，#907） | **all**（Gate T 执行覆盖率） | all（需 `--allow-exec`） |
| 9 build-integrity | diff | diff | all（需 `--allow-exec`） |
| 11 sprint-flow | diff | null | null |
| 12/12b/12c | diff | diff | **n/a** |
| T full-regression | null | **all**（写死） | null |
| M mutation | null | **diff**（写死） | null |

> **回应 TC-02**：Gate 5 的 commit 场景是 `diff` 且**不插桩**，这是 #907 的既有决定
> （实测 12.9s/243MB → 26.6s/474MB）；**覆盖率下限在 push 由 Gate T 对全量执行**。
> 两者不矛盾——在不同门禁、不同场景。

**`preCommitOnly` 的处理（回应 AR-03/TC-03）**：
**保留原语义不动**（"无 CLI 执行器"），**不再作为场景依据**。
新增的 `scopes` 与它**正交**，两者不互相派生。

### 3.4 CLI 全量执行（#970）

```
xp-gate check . --all              # 静态全量：0/1/2/3/4/11
xp-gate check . --all --allow-exec # 额外执行 5/9（项目代码/构建）
xp-gate check .                    # 增量（不变）
```

执行流程：
1. CLI 建立上下文（TS 侧），序列化为 env
2. 按 registry 的 `scopes.full` 过滤门禁集
3. 逐门禁 `spawnSync`：TS 模块走 `runTsGate`，bash entry 走**新适配层 `runBashGate`**
4. 每个子进程通过 env 收到上下文
5. 汇总行：`N executed / M not-applicable / K skipped（附原因）/ 场景=full`

### 3.5 门禁名称可见化（**仅 `--all` 与新增输出**）

**回应 FC-01**：v1 说「无条件改输出格式」与「增量输出逐字一致」矛盾。

修正：**重命名只影响新路径与文档**；`check .`（增量）的既有输出**保持逐字不变**。
新增的全量汇总行使用语义名。

内部保留数字 ID（`gate-registry.sh` 的 name 列是现成来源）。

| 位置 | 改变？ |
|---|---|
| `check .`（增量，既有） | **不改**（逐字保持） |
| `check --all`（新增汇总行） | 用语义名 |
| CLI 别名 | 新增 `xp-gate check tests-coverage` |
| 文档 | 名称 + 编号并排 |

### 3.6 初始化提示（**只提示不写文件**）

`check --all` 检测缺失配置时：

```
⏭️  Architecture: NOT CHECKED — .archlint.yaml missing
   Create it with: npx archlint init --no-interactive
```

## 4. 验收判据

| AC | 判据 | 类型 |
|---|---|---|
| AC-970-01 | 暂存区为空时 `check --all` 的 Gate 1 真正执行（非 "no changed files"） | 正 |
| AC-970-02 | `--all` 下 12/12b/12c 报 `not-applicable` 并说明仅适用暂存变更集 | 正 |
| AC-970-03 | `check .`（无 --all）**输出逐字与今天一致**（重命名不影响增量路径） | **反** |
| AC-970-04 | 无 `--allow-exec` 时 Gate 5/9 不执行任何项目代码 | **反** |
| AC-970-05 | **带** `--allow-exec` 时 Gate 5/9 确实执行（回应 TC-04） | 正 |
| AC-970-06 | 汇总行列出 executed/not-applicable/skipped 三计数与场景名 | 正 |
| AC-970-07 | 同一夹具下 CLI(TS) 与 hook(bash) 建立的 `CHANGED_FILES` **相同** | 正 |
| AC-970-08 | **push 场景**：pre-push 夹具中覆盖率走全量、变异测试走增量，**同时成立**（回应 FC-03） | 正 |
| AC-970-09 | **初始化提示**：缺 `.archlint.yaml` 时出现提示且**文件系统未被写入**（回应 FC-04） | 正 |
| AC-970-10 | 配置**存在**时不出现初始化提示（反向判据） | **反** |
| AC-970-11 | 上下文超 32,767 字符时改走临时文件，且 entry 侧能读到完整列表（回应 FC-02） | 正 |
| AC-名-01 | `check --all` 汇总行与文档中不出现裸编号（增量路径除外） | **反** |
| AC-名-02 | `xp-gate check 5` 与 `check tests-coverage` 等价（不破坏既有脚本） | **反** |

## 5. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 抽取 Gate 0 上下文致 8 个消费者失效 | 变量名逐字不变；**先写行为快照测试**，再改 Gate 0 |
| 大文件集超 env 上限 | AC-970-11 的临时文件路径；#809 已验证 32,767 上限 |
| 三场景声明与 12 个既有测试冲突 | 先跑基线；断言改为「声明的数据」而非硬编码 |
| `--allow-exec` 误用 | 全局开关（DR-005）；默认关闭；提示写明会执行项目代码 |
| 重命名破坏用户脚本 | 内部数字 ID 保留（AC-名-02） |

## 6. 交付顺序（切片）

| 切片 | 内容 | 依赖 |
|---|---|---|
| S1 | `githooks/lib/gate-context.sh` + Gate 0 改为调用 + 行为快照测试 | — |
| S2 | 三场景 `scopes` 声明 + 与 `preCommitOnly` 正交 | S1 |
| S3 | CLI 侧上下文建立 + env 传输 + `runBashGate` | S1 |
| S4 | `--all` / `--allow-exec` 接线 + 汇总行 | S2,S3 |
| S5 | 初始化提示 | S4 |
| S6 | 名称可见化（仅新路径 + 文档） | S4 |

## 7. 评审关注点（R2 第 2 轮）

1. §3.1 的 env 传输方案是否闭合了 v1 的跨运行时漏洞
2. §3.3 的闭集词汇（diff/all/n-a/null）是否足以表达 push 的按门禁个体
3. §3.5 的「重命名不影响增量路径」是否消除了 FC-01 的矛盾
4. 13 条 AC 是否覆盖 push 场景与反向判据

## 8. v1 → v2 变更对照

| 评审问题 | v1 | v2 |
|---|---|---|
| **FC-02/AR-01/TC-01** 跨运行时传递未定义 | 「CLI 调 bash 函数」 | §3.1：TS 建立 → **env 注入子进程**；超限走临时文件 |
| **TC-02** Gate 5 commit 写 diff 与需求矛盾 | 表格含糊 | §3.3 明确：commit 不插桩（#907），覆盖率在 push 由 **Gate T** 全量执行 |
| **FC-03** push 场景无 AC | 无 | **AC-970-08** |
| **FC-04** 初始化提示无 AC | 无 | **AC-970-09 / 10** |
| **FC-01** AC-970-03 与 §3.5 矛盾 | 「逐字一致」vs 改格式 | §3.5 限定**只改新路径**；AC-970-03 保留「逐字一致」且可验证 |
| **AR-02/FC-05** #960 范围蔓延 | 捆绑 | **移出本 sprint**，单独立项 |
| **AR-03/TC-03** `preCommitOnly` 派生 | 降级为 `!hasCliHandler` | **保留原语义**，与 `scopes` **正交** |
| **AR-04** T/M 写死 | 表格列「写死」 | §3.3 编入 registry 声明（`null` 表示不参与该场景） |
| **FC-06** 词汇未定义 | 只有 diff/all | §3.3 **闭集四值** + 各自汇总归类 |
| **TC-04** 缺 `--allow-exec` 正向 AC | 无 | **AC-970-05** |
