# 三场景门禁模型 + #970 全量检查实现 — 设计

> 日期：2026-12-14 ｜ Sprint：sprint-2026-12-14-08 ｜ 分支：`sprint/2026-12-14-01`
>
> 状态：**待 APPROVAL**

---

## 1. 问题陈述

用户提出的三场景模型，与现状的差距：

| 场景 | 触发 | 期望 | 现状 |
|---|---|---|---|
| **full** | `xp-gate check --all` | 全面完整，含初始化提示 | **9 个门禁静默 SKIP**，且无初始化能力 |
| **commit** | pre-commit | 增量，快速反馈 | 已正确 |
| **push** | pre-push | **按门禁个体**决定增量/全量 | 部分正确，但无统一声明 |

场景 3 其实**已经存在**——`GATE_SCOPE=all|diff`（#820）、Gate T 写死全量、Gate M 写死增量。
缺的是**把散落的约定收敛成一处可审查的声明**。

## 2. 根因（PREP 阶段实测，推翻 issue #970 的方案）

issue #970 建议「绕过 `preCommitOnly` 短路后直接调 bash entry」。**这行不通**：

- 9 个 `preCommitOnly` 门禁在 CLI 侧**没有执行器**（`runGate` 会打印
  "no execution handler available" 并 `return 1`）
- 它们的实现是 `githooks/gate-entries/gate-N-entry.sh`
- **单独的 entry 没有上下文**：`CHANGED_FILES`/`PROJECT_LANGS` 由 Gate 0 在
  `gate-driver.sh` 的**同一个 shell 内**建立（`gate-0-entry.sh:566/597/686-741`）

> **Gate 0 不是普通门禁，是门禁链的上下文初始化器。**
> 8 个 gate-entry 消费它建立的变量（0/1/2/5/6/9/12b/13）。

## 3. 设计

### 3.1 抽取上下文建立器（方案 B）

新增 `githooks/lib/gate-context.sh`，把 Gate 0 中「建立链上下文」的职责抽出：

```bash
# 建立 CHANGED_FILES / PROJECT_LANGS，供任意门禁消费
xp_gate_build_context <scope>   # scope: diff | all
```

| 变量 | 来源 | 说明 |
|---|---|---|
| `RAW_CHANGED_FILES` | `diff`: `git diff --cached` / `all`: `git ls-files` | 文件集 |
| `CHANGED_FILES` | `RAW_CHANGED_FILES` 过滤后 | **唯一**的项目文件集 |
| `PROJECT_LANGS` | 按 CHANGED_FILES 扩展名推导 | 语言集 |

**约束**：
- 变量名与语义**逐字不变**（8 个消费者依赖）
- Gate 0 改为**调用**该函数，自身判定（VERSION 一致性）保持不变
- 这是**唯一**的「项目文件定义」——#960 的三处口径由此收敛为一

### 3.2 一并解决 #960（项目文件定义单一化）

现状三处不一致：

| 消费方 | 位置 | 过滤 |
|---|---|---|
| Gate 2 (jscpd) | `gate-2-entry.sh` | jscpd 默认 + `XP_GATE_JSCPD_DEFAULT_IGNORE` |
| Gate 3 shell | `gate-0-entry.sh:598` | `MIRROR_PATH_FILTER` + 依赖/产物 |
| Gate 3 CLI (TS) | `src/gates/gate-3.ts:75` | **只有扩展名过滤** ← 缺陷 |
| Gate 4 | `src/principles/` | `excludePaths`（#942） |

设计：把依赖/产物排除规则提升为**共享定义**，shell 与 TS 各读同一份。
TS 侧通过既有 `enumerate-tracked.cjs` 的同源方式消费（不新起进程）。

### 3.3 三场景声明（数据化）

`gate-runner.js` 的 `GATE_REGISTRY` 每项新增：

```js
scopes: { commit: 'diff', push: 'diff', full: 'all' }
```

| 门禁 | commit | push | full |
|---|---|---|---|
| 0-上下文 | diff | diff | **all**（初始化器，必须先跑） |
| 1 code-quality | diff | diff | all |
| 2 duplication | diff | diff | all |
| 3 complexity | diff | diff | all |
| 5 tests-coverage | diff | **all** | all（需 `--allow-exec`） |
| 9 build-integrity | diff | diff | all（需 `--allow-exec`） |
| 12 file-hygiene | diff | diff | **n/a** |
| 12b mirror-parity | diff | diff | **n/a** |
| 12c probe-discipline | diff | diff | **n/a** |
| T full-regression | — | **all**（写死） | — |
| M mutation | — | **diff**（写死） | — |

`preCommitOnly` 布尔**保留但降级**为派生值（`!hasCliHandler`），不作为场景依据。

### 3.4 CLI 全量执行（#970）

```
xp-gate check . --all              # 全量静态：0/1/2/3/4/6/7/8/10/11/13
xp-gate check . --all --allow-exec # 额外执行 5(测试)/9(构建)
xp-gate check .                    # 增量（pre-commit 语义，不变）
```

执行流程（方案 B）：
1. CLI 先调用 `xp_gate_build_context all` 建立上下文
2. 逐个调用门禁（TS 模块走 `runTsGate`；bash 门禁走新适配层 `runBashGate`）
3. 汇总行如实报告执行/跳过/不适用

### 3.5 门禁名称可见化（DR-007）

**内部保留数字 ID，所有用户可见处显示语义名。**

`gate-registry.sh` 的 name 列已经是现成来源（`tests-coverage`/`mirror-parity`/`file-hygiene`）。

| 位置 | 现在 | 改为 |
|---|---|---|
| 输出行 | `━━━ Gate 5: Tests + Coverage ━━━` | `━━━ Tests + Coverage (gate 5) ━━━` |
| CLI | `xp-gate check 5` | `xp-gate check tests-coverage` 也接受 |
| 文档 | 全用编号 | 名称 + 编号并排列出 |

### 3.6 初始化提示（场景 1，DR-004）

`check --all` 检测缺失配置时**只提示不写文件**：

```
⏭️  Architecture: NOT CHECKED — .archlint.yaml missing
   Create it with: npx archlint init --no-interactive
```

## 4. 验收判据（草案，待 R2 评审）

| AC | 判据 |
|---|---|
| AC-970-01 | 暂存区为空时 `check --all` 的 Gate 1 真正执行 |
| AC-970-02 | `--all` 下 12/12b/12c 报 `not-applicable` 并说明仅适用暂存变更集 |
| AC-970-03 | `check .`（无 --all）行为与今天逐字一致 |
| AC-970-04 | 无 `--allow-exec` 时 Gate 5/9 不执行任何项目代码（反向判据） |
| AC-970-05 | 汇总行同时列出执行/跳过/不适用数与场景名 |
| AC-960-01 | Gate 3 CLI 与 shell 对同一夹具给出**相同**文件集 |
| AC-960-02 | 被排除规模如实报出（「跳过 N 个依赖文件」） |
| AC-名-01 | 输出中不再出现裸编号（反向判据） |
| AC-名-02 | 内部 `--gates 5` 仍可用（反向判据，不破坏既有脚本） |

## 5. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 抽取 Gate 0 上下文致 14 个门禁失效 | 变量名逐字不变；`gate-0-entry.sh` 行为快照测试先行 |
| `--all` 大仓库耗时数十分钟 | 与 #952 超时联动；分批（#968）已就位 |
| 三场景声明与 12 个既有测试冲突 | 先跑基线，逐个更新为「声明的数据」而非「硬编码断言」 |
| 重命名破坏用户脚本 | 内部数字 ID 保留，名称作为**额外**入口 |
