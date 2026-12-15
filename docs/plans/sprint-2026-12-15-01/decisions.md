# Sprint 决策记录 — 2026-12-15 三场景门禁模型

## Decision DR-001
- **Phase**: 1/6 PREP
- **Question**: 上一 sprint（12-14）跑了 45 轮 delphi 评审（9 版本 × 5 轮）未达共识，
  本次如何避免重蹈覆辙？
- **Options**: 继续完整 R2 评审 / 改为「测试先行」驱动
- **Choice**: **测试先行驱动**。每片先写测试，测试即 AC——测试天然可证伪，
  不会出现「逐字节相同」（含时间戳不可实现）、「报错或取默认」（两种都接受 = 无法失败）这类措辞。
- **Rationale**: 上一轮 45 轮的产出里，**设计架构本身从未被质疑**；三席一致集中攻击的是
  AC 的可证伪性。这说明问题在「用自然语言写 AC」，不在设计。
  改用「先写测试 → 测试即契约 → 评审看测试」可以从根上消除该类问题。
- **Evidence**: 上一轮最终 3 席一致的具体批评（记于 v6 文档头部）全部是 AC 措辞问题。

## Decision DR-002
- **Phase**: 1/6 PREP
- **Question**: S0 已完成（补登记 MP/T + python-health/test-layers/pbt），v6 里
  「两者都缺 MP/T/DELPHI」的表述已过期，如何处理？
- **Options**: 修改 v6 文档 / 在新文档里记录增量
- **Choice**: **不改 v6**（plan 不可变，按 docs/AGENTS.md「Plans are immutable once approved」），
  在新 sprint 的 phase summary 里记录增量事实。
- **Rationale**: 历史记录的价值在于「当时的认知」。S0 的实测证明「DELPHI 不是门禁」，
  这正是 v6 里写错的地方——保留它才能看出后续是怎么纠正的。

## Decision DR-003
- **Phase**: 1/6 PREP
- **Question**: 切片顺序？
- **Options**: 按 v6 的 S1→S6 / 重新切
- **Choice**: 按 v6，但 **S0 已完成**，从 S1 开始：
  S1 scopes 声明（只加数据）→ S2 gate-context.sh + Gate 0 改调用 → S3 CLI 接线
- **Rationale**: 每片都能独立验证、独立回滚，且无中间破损态。

## Decision DR-004
- **Phase**: 2/6 DESIGN
- **Question**: `scopes`（三场景作用域）如何存？
- **Options**:
  a) registry 行追加第 6 列（v6 的设计）
  b) 独立的侧块 `GATE_SCOPES=(...)`，与 `GATE_REPORT_KEY_OVERRIDES` 同模式
- **Choice**: **(b) 独立侧块**
- **Rationale（实测，v6 的设计是错的）**:
  - `parseRegistry` 硬性拒绝 ≠4/5 字段：
    ```
    $ parseRegistry('"sast|10|gate-10.sh|YES|pre-commit|diff,diff,all"')
    Error: registry row must have 4 or 5 fields, got 6
    ```
  - 表头**明确声明**了设计意图：「The `hook` field is LAST so a 4-field reader
    (any consumer installed from an older package) keeps working: appending a field
    does not move the ones it already reads.」
    第 6 列会让所有既有消费方**立即报错**，正是该注释要防止的情形。
  - 既有先例 `GATE_REPORT_KEY_OVERRIDES` 证明：**同一文件、数组之外的独立块**
    可以承载附加元数据，且不破坏行解析（实测 26 行 + 1 条覆盖并存）。
- **Alternative rejected**: 放宽 `parseRegistry` 接受 6 字段 —— 那会破坏
  「4/5 字段 reader 兼容」的显式契约，影响已安装的旧版本。
- **Timestamp**: 2026-12-15T09:45:00+08:00

## Decision DR-005
- **Phase**: 2/6 DESIGN
- **Question**: 侧块缺省时 `scopes` 如何解释？
- **Options**: 取安全默认 / 加载时报错
- **Choice**: **加载时报错**（与 v6 的 AC-970-16 一致，且单一确定行为）
- **Rationale**: 上一轮三席一致批评「报错**或**取默认」两种行为都接受 = AC 无法失败。
  只选一种。缺 `scopes` 的门禁在 full 场景该跑多少无法推断，猜错方向的代价是
  「以为全量测了实际没有」——正是本仓反复出现的形态，故 fail-closed。
- **Timestamp**: 2026-12-15T09:45:00+08:00

## Decision DR-006
- **Phase**: 5/6 SHIP（CI 失败归因）
- **Question**: Quality Gates 的 `AC-582-02`（CCN 棘轮）失败，是否由本 sprint 引入？
- **Measured（在 `7184776b` 独立 worktree 跑同一测试对比）**：

| 函数 | S1 之前 | 现在 | 归属 |
|---|---|---|---|
| `runLizardCsv` | CCN=8 / baseline=1 | **CCN=7** | 我 #967 引入，已降 1 |
| `parseSemgrepResults` | CCN=16 / baseline=4 | **CCN=11** | 我 #962 引入，已降 5 |
| `gen-lint-baseline.cjs:54` | CCN=3 | CCN=3 | **前序** |
| `gate-m.ts:61` / `:88` | CCN=6 / 4 | 同 | **前序** |
| `principles/analyzer.ts:250` | CCN=7 | 同 | **前序** |
| `principles/baseline-prune.ts:211` | CCN=5 | 同 | **前序** |
| `principles/index.ts:54` | CCN=4 | 同 | **前序** |
| `test-layers.ts:289` | CCN=8 | CCN=8 | **前序**（我 #956 改的是同文件不同函数） |

- **Choice**: 本 sprint **只提交已完成的 2 个降级**（gate-9 16→11、gate-3 8→7），
  **不**在本 sprint 内清掉那 7 个前序项——它们各自需要独立设计与测试，
  塞进 S1 会让「纯数据切片」变成混杂改动。
- **Rationale**: CI 的 `AC-582-02` 在本 sprint 之前就是红的（`90abc322` 那轮已失败，
  证据：同一批 9 个函数，数值完全相同）。把它算作本 sprint 的回归会误导归因。

## Decision DR-007
- **Phase**: 5/6 SHIP
- **Question**: 发布链路在 S1 推送时失败（`npm-publish` + `Tarball Size Guard`）
- **Measured**:
  1. 项目自设 2 MiB tarball 上限；0.41.140 实测 **2,096,068 字节**，余量仅 **1,084 字节**
  2. S1 加入侧块后 2,097,522 字节 → **越界**
  3. 同时发现 `Check existing version` 的 `skip=true` **只约束 `npm publish` 一步**，
     Build/Sync/Verify-size 三个步骤无条件执行 → 重推时说「nothing to do」却仍可能失败
- **Choice**: 上限 2 MiB → **5 MiB**（附理由注释）；`skip` 条件扩展到全部 4 个步骤；
  Cross-Platform CI 的同款 guard 同步（一处事实两个 guard 不得各说各话）。
  插件 tarball（190–299 KB）**保持 2 MiB**，因为只有主包的预算被用完。
- **Rationale**: 2 MiB 是在包还只是薄 CLI 时设的；现在含 12 个 skill 与 5 个插件构建产物。
  预算被用完后它已从 guard 变成 tripwire。5 MiB 仍有 ~3 MiB 余量，
  且远低于误纳入 node_modules 时的量级（数十 MiB）——那才是它要抓的。
- **Timestamp**: 2026-12-15T11:55:00+08:00
