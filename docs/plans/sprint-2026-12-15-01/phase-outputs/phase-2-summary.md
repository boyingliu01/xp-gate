# Phase 2/6: DESIGN

## 方法（DR-001）
**不做长篇文字设计**。上一 sprint 45 轮评审的教训：三席攻击的都是 AC 可证伪性，
而不是架构。所以本 sprint **测试即设计**——6 条 AC 直接写成 6 条测试断言，
每一条都能实际跑红/跑绿。

## S1 的设计产物 = `scripts/__tests__/issue-970-s1-gate-scopes.test.cjs`

| AC | 断言 | 当前状态 |
|---|---|---|
| AC-S1-01 | registry 声明 `export GATE_SCOPES=(` 侧块 | 🔴 未实现 |
| AC-S1-02 | 侧块不破坏 5 字段行契约（反向判据） | 🟢 已成立 |
| AC-S1-03 | 每个 registry 行都声明了 commit/push/full 三个作用域 | 🔴 |
| AC-S1-04 | 每个作用域取值属于闭集 `{diff, all, n/a, none}` | 🔴 |
| AC-S1-05 | 缺声明的行**加载时报错**，不静默取默认 | 🔴 |
| AC-S1-06 | 声明值与**代码当前实际行为**一致（钉住 T/M/5/12/12b/12c/MP） | 🔴 |

跑测结果：4 红 2 绿——红的正是待实现项。

## 关键发现：v6 的「registry 第 6 列」方案是错的（DR-004）

实测：
```
$ parseRegistry('"sast|10|gate-10.sh|YES|pre-commit|diff,diff,all"')
Error: registry row must have 4 or 5 fields, got 6
```

且表头**显式声明**了该约束的意图：
> The `hook` field is LAST so a 4-field reader (any consumer installed from an older
> package) keeps working: appending a field does not move the ones it already reads.

**v6 说「追加第 6 列是安全的」直接违反了这条契约。**

### 采用的替代：侧块 `GATE_SCOPES`
与既有 `GATE_REPORT_KEY_OVERRIDES` 同模式（同文件、数组之外、独立解析）。
实测两者并存无损：26 行照常解析 + 1 条覆盖独立读出。

## 参照的既有行为（AC-S1-06 的依据）
| 门禁 | 场景 | 作用域 | 依据 |
|---|---|---|---|
| T | push | `all` | `pre-push:1725` 全量套件 + 覆盖率下限 |
| M | push | `diff` | 只看变更集 |
| 5 | commit | `diff` | #907 决定 commit 阶段不插桩 |
| 12/12b/12c | full | `n/a` | 检查对象是**暂存 diff**，全量无此输入 |
| MP | push | `diff` | 比对镜像是逐文件的变更检查 |
