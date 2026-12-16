> **本设计已被取代（2026-12-16）**：用户更正需求后，检查/门禁设置/总控模型见 `docs/plans/2026-12-16-check-gate-orchestrator-design.md`。

# 门禁三场景模式化 + 变体层 + 真实去重 — 设计 v5

> Sprint `sprint-20261216-88` ｜ 分支 `sprint/2026-12-16-01` ｜ 2026-12-16
> 状态：**待用户 APPROVAL**（delphi 12 轮未达 90%，见 §8 遗留分歧）

## 0. 用户期望（判据基准）

每个质量门禁的检查都支持 commit/push/full 三模式；**不同模式触发不同检查**；能解耦就尽量解耦；
底层完全解耦、消除重复实现、模块化，彻底解决"结果不准确、不可信、漏检"。

## 1. 实测问题

1. `GATE_SCOPES`（21 门禁 × 三列）已被 `gate-identity.js` 解析校验，但 **shell 零消费者** —— `commit`/`push` 是纯文档。
2. 值闭集 `diff|all|all *|n/a|none` 只表达广度，**无法表达"换哪套检查"**（6 个设计版本里 `变体/variant` 零命中）。
3. 同一次 pre-commit 内全量 `tsc --noEmit` 跑 **3 遍**（gate-13 declared / gate-9 `gate-10.ts:23` / gate-1）；
   审计中位 8.3 + 4.1 + 2.0s，占该提交门禁总时 63%。
4. `preCommitOnly` 布尔仍是 commit 的实际判据（`gate-capability.js`、`gate-entry-runner.sh`、dsh 插件），与 `GATE_SCOPES` 并存。
5. **"跑了却记成没跑"已经发生**：gate-6 在 505/505 次 commit 记录 SKIP，中位 2.8s 证明 archlint + boy-scout 真跑
   —— 根因是**审计 schema 允许 executed 与 verdict 脱钩**。

## 2. 三概念与文法

| 概念 | 取值 | 声明方 | 消费方 |
|---|---|---|---|
| Mode | `commit`/`push`/`full` | 调用方（pre-commit / pre-push / `check --all`） | dispatcher |
| Breadth | `diff`/`all`/`all *`/`n/a`/`none` | 门禁（registry） | dispatcher |
| Variant | `[a-z0-9_]+`（保留字 `none n/a diff all all_exec` 禁用） | 门禁（registry 引用 + 代码实现） | dispatcher |

```
cell    := bread | bread ":" variant
bread   := "diff" | "all" | "all *" | "n/a" | "none"
```
- `none`/`n/a` **禁止**带 variant（解析期报错）
- 无 `:variant` = 该场景单一实现 = **今天的行为**（兼容路径）
- 例：`"1|diff:incremental|diff:standard|all:standard"`

## 3. 组件

### 3.1 数据层：Node 唯一权威，每 RUN 一份 TSV
- `gate-identity.js::loadGateScopes` 按文法解析；未知 breadth / 保留字或非法 variant / `none`+variant / 缺格 / 孤儿 id → **抛错**
- **不再在 shell 里解析 JSON**：driver 启动时一次 node 进程产出 plan **TSV**（`id<TAB>mode<TAB>breadth<TAB>variant`），
  shell 用 `while IFS=$'\t' read -r` 读表。无 node 时回退 shell 解析器，输出同样 TSV；
  两侧对**同一非法语料同时报错**、对**合法语料（21×3 全 cell）逐项相等**

### 3.2 派发层 `githooks/lib/gate-mode.sh`
```
xp_gate_mode_plan <id> <mode>       # 查表 → XP_GATE_BREADTH/VARIANT/MODE
xp_gate_mode_dispatch <id> <mode>   # 唯一派发点
xp_gate_mode_audit  <id> <mode>     # (executed, mode, breadth, variant, verdict, reason)
```
**退出码归一化是结构性的，不是约定**：dispatcher 在子 shell 里调用门禁并 `rc=$?` 捕获，
然后按 `case` 归一化 —— 0→0，1→1，**其它任何值（含门禁内部或 sourced helper 返回的 3）→ 2 且记录 `child_rc`**。
`not_run=3` **只由 dispatcher 自己在未执行时设置**，永不由子进程透传。

| 码 | 含义 | 聚合 |
|---|---|---|
| 0 | 执行且无问题 | 通过 |
| 1 | 执行且发现问题 | 阻断 |
| 2 | 内部错误（未实现 variant / plan 不可读 / 子工具异常码） | 阻断 |
| 3 | not_run（`none` / `n/a` / 缺 `--allow-exec`） | 计"未执行"，绝不通过 |

**审计 reason 由 dispatcher 计算，门禁不得自报**（消除"reason 与 cell 不符"）：
```
expected_reason(cell, allowExec) =
  cell==none            -> gate_not_in_scenario
  cell==n/a             -> scenario_lacks_input
  cell=="all *" && !allowExec -> requires_allow_exec
  else                  -> executed
```

### 3.3 门禁契约
`gate_<id>_variants()` 列实现；`gate_<id>_check__<variant>()` 为实现。
守卫：列出的名都有函数；registry 声明 ⊆ 列表；无 `_variants` 者必须有 `gate_<id>_run`；
**仓库级测试断言"声明的每个 variant 都有实现"**（因此 rc=2 不会在用户提交时首次出现）。

### 3.4 共享检查层 `githooks/lib/gate-shared.sh`
```
xp_gate_shared_run <key> <fingerprint> -- <command...>
```
- 指纹由消费者提供；`xp_gate_typecheck_fingerprint` = sha256(
  归一化 argv（realpath 二进制 + 参数）+ project_root
  + typescript `package.json` 版本（读文件，不 spawn）+ **tsc 入口文件 sha256**
  + tsconfig.json 内容 hash + `tsconfig.tests.json` 存在布尔
  + **`git diff HEAD` 的内容 hash**（暂存+未暂存的内容级敏感度）
  + **`git ls-files -o --exclude-standard` 的路径清单 hash**
  + 环境白名单 )
- run 边界 `XP_GATE_RUN_ID`；目录 `$TMPDIR/xp-gate-run-<$RUN_ID>/`；跨 run 必重算
- 原子性：同目录临时文件 + `mv`；互斥 `mkdir` 锁（锁内记 `pid` + 启动秒 + `depth`）：
  **同 pid 重入只加 depth**；判活 = pid 存活且 (now-start) < 600s；否则视为陈旧并夺锁
- **链只读不变量**：一次完整 run 前后 `git status --porcelain` 必须相同（有测试）；
  若检测到变更，共享层**拒绝供缓存**并重算（I16）
- 锁不可用/哈希器三级（`sha256sum`→`shasum -a 256`→`openssl dgst -sha256`）全无 → **放弃去重**并记 `dedup_unavailable`
- 读取失败/损坏/指纹不符 → 自己重跑

### 3.5 调用方
pre-commit → `commit`（`XP_GATE_ORDER` 不变，逐门禁经 dispatcher）；pre-push → `push`（自身列表不变）；
`check --all` / `check <id>` → `full`（复用 `check.js:321/340` 过滤，改调同一 dispatcher）。
`preCommitOnly`：S6a 迁移 3 个读者 → S6b 降级字段并加"零读者"守卫；派生规则 `commit ∈ {diff, all, all *}`。

## 4. 不变量（S=结构；R=运行时主判据）

夹具：`node_modules/typescript/bin/tsc` 与 PATH `tsc` 同时换垫片（记 argv 后 `exec` 真编译器）。

| # | 不变量 | 判据 | 类 |
|---|---|---|---|
| I1 | 三格齐全可解析 | 21 id 全绿；删一格 → 报错 | S |
| I2 | 未实现 variant → rc 2 | 声明 `1\|diff:no_such` → rc=2、stderr 含函数名、默认实现未被调用 | R |
| I3 | `none` 不执行 | 门禁体标记不存在 + reason 落地 | R |
| I4 | `n/a` 与 `none` 可分 | reason 不同、汇总桶不同 | R |
| I5 | 串行契约下真实 spawn == 1 | 垫片计数 == 1（前置：RUN 级串行锁断言成立） | **R** |
| I6 | 失败传播 | 注入类型错误：三消费者皆阻断、计数 == 1、诊断相同 | **R** |
| I7 | 跨 run 重算 | 两次运行各计数 == 1，缓存目录随 RUN_ID 变 | **R** |
| I8 | 无门禁编号 | 冻结断言 + 只声明 3 门禁的夹具仍能派发 21 id | S+R |
| I9 | 唯一 **spawn** 路径 | 全链 pre-commit 垫片计数 == 1 | **R** |
| I9b | 无 in-process 编译器 | gate/entry/adapter 中 `require('typescript')`/`from "typescript"`/`typescript/lib/` == 0 | S |
| I10 | 审计 schema | executed⇒verdict∈{PASS,FAIL,BLOCK,WARN}；未执行⇒reason==expected_reason(cell)；`PASS∧¬executed`==0；`not_run 计入 pass`==0 | R |
| I11 | 解析器单源 | 合法语料 21×3 逐项相等；非法语料两侧同时报错 | R |
| I12 | `preCommitOnly` 派生 | 21 id 派生 == 推导 | S |
| I13 | 争用诚实 | 人为争用 → 计数 == 2 且 `dedup_contended` 存在 | R |
| I14 | 无哈希器不去重 | 遮蔽三级 → `dedup_unavailable` 且计数 == 3 | R |
| I15 | 退出码不可碰撞 | **真实门禁**（含 sourced helper）`return 3` → 归一化为 2 且 `child_rc=3` | R |
| I16 | RUN 内变更使缓存失效 | 同 RUN 内两消费者间改动源文件 → 第二者重算（各计 1，miss 被记录） | **R** |
| I17 | 链只读 | 完整 run 前后 `git status --porcelain` 相同；违反则共享层拒供缓存 | R |

## 5. 切片

| 切片 | 内容 | 中间态安全 |
|---|---|---|
| **S0** | **审计 schema 不变量**（I10 四条）+ gate-6 复位（复现 505/505 ran-but-SKIP → 红 → 绿） | ✅ 独立 |
| S1 | 文法 + Node 权威 TSV + I11 双向语料 | ✅ 无人消费 |
| S2 | `gate-mode.sh` + 兼容 + I1–I4/I8/I15；**上线时零 variant 声明**（rc=2 不可达） | ✅ 等价（golden 钉） |
| S3 | `gate-shared.sh` + I5/I7/I13/I14/I16/I17（假命令） | ✅ 无消费者 |
| S3b | 等价性 golden：gate-1/9/13 三处 tsc 归一化 argv 必须相同；不同则独立 key 并记原因 | ✅ 只读 |
| S4 | gate-1 变体化 + `typecheck_shared`；I5/I6/I9/I9b 真垫片 | ⚠️ 等价性已钉 |
| S5 | pre-commit/pre-push 接 `commit`/`push` | ⚠️ 基线 = 现状自动录制 + **差异必须逐条在 allowlist 里写明原因**（CI 断言无未解释差异） |
| S6a | 3 个 `preCommitOnly` 读者迁移 | ✅ 双写 |
| S6 | CLI 统一 dispatcher + 字段降级 + I12 | ⚠️ CLI 回归 |
| S7 | 其余门禁声明 variant + 文档/spec | ✅ |

## 6. 度量

| 场景 | 现在 | 目标 | 判据 |
|---|---|---|---|
| 含 TS 提交 | tsc ×3 | tsc ×1 | 垫片计数 == 1；ABBA 记录负载；总时 ↓ ≥5s |
| shell-only 提交 | 4.4–5.7s（已优化） | 不回归 | 端到端 ±10% |
| `check --all` | 9 门禁静默 SKIP | 四类计数 | 汇总行 |

## 7. 风险

| 风险 | 缓解 |
|---|---|
| 20 门禁迁移面大 | 无 variant = 今天行为；S2 零声明上线 |
| 共享层陈旧/碰撞 | 内容级指纹（diff HEAD）+ tsc 入口 hash + RUN_ID 边界 + I16/I17 |
| S5 静默漏检 | 现状基线 + 差异 allowlist 强制解释 + 翻转红 |
| in-process 编译器绕过 | I9 限定 spawn 路径 + I9b 冻结 |
| 两份门禁清单 | 不合并（属 #936），执行收敛 dispatcher |

## 8. Delphi 评审结果与遗留分歧（12 轮，未达 90%）

3 席（`g-deepseek-v4-flash` / `g-qwen3.8-max` / `g-glm-5.3`，三厂商）4 次调用共 12 轮，
每轮均 3/3 REQUEST_CHANGES。已吸收并修复的意见见 v2–v5 演进（运行时计数、单一 parser、
退出码命名空间、锁可重入、指纹内容级、审计 reason 由 dispatcher 计算等）。

**最后 4 条仍未关闭的分歧，及本版处理：**

| 编号 | 席位意见 | 本版处理 | 状态 |
|---|---|---|---|
| AR-01 | "包装器只返回 0/1"是约定而非强制 | 改为 dispatcher 子 shell 捕获并**归一化任何非 0/1** + I15 用真实门禁（含 sourced helper）验证 | 已结构性回应；席位未复审 |
| AR-02 | 封闭 reason 集只验证"有因"不验证"因真" | reason 改由 dispatcher 按 `expected_reason(cell)` 计算，门禁不得自报 | 已结构性回应 |
| AR-04 | S5 基线由 `GATE_SCOPES` 推导 = 循环论证 | 改为**自动录制现状**为基线，差异必须写进 allowlist 并说明原因，CI 断言无未解释差异 | 折中方案，可能仍被认为不充分 |
| FC-01 | 指纹只 hash porcelain 行，脏文件再改内容不变 | 改为 `git diff HEAD` 的**内容** hash + 未跟踪路径清单 + I17 只读不变量 | 已回应 |

**结论**：三席一致认为方向正确（三概念分解、共享层、单一 parser、审计 schema 均为改进），
但坚持"证据必须可证伪"这一条——与上一 sprint 45 轮未共识的结论完全一致（`decisions.md` DR-001：
"设计架构本身从未被质疑，三席一致集中攻击 AC 可证伪性"）。

按 DR-001 的既定结论，建议**以测试即契约继续**：本设计的每条不变量都已写成可失败的测试，
评审的剩余关切将在 BUILD 阶段以"测试先红后绿"逐条证明，而不是继续用自然语言 AC 反复表述。
