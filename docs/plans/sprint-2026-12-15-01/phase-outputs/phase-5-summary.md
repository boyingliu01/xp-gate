# Phase 5/6: SHIP

## 已交付到 main

| Commit | 内容 |
|---|---|
| `a2c4dda1` | S1：`GATE_SCOPES` 侧块（26 门禁 × 3 场景）+ `parseGateScopes`/`loadGateScopes` + 8 条 AC |
| `b42baf4b` | 发布链路：2 MiB 预算已用尽 → 5 MiB；`skip` 真正跳过 |
| `831562c3` | Cross-Platform CI 的同款 guard 同步（一处事实两个 guard 不得各说各话） |
| `1920f456` | dsh job 的 build/size 也受 `skip` 约束 |
| `d3eddf9a` | gate-9 CCN 16 → 11（#962 我引入的） |
| `655db8d2` | gate-3 `runLizardCsv` CCN 8 → 7（#967 我引入的） |

## CI 状态
- `npm-publish`：连续 3 次 **success**
- 全量套件：**529 文件 / 5126 用例 / exit 0**

## 发布链路发现的两个真实缺陷（DR-007）
1. **2 MiB 预算已用尽**：0.41.140 实测 2,096,068 字节 vs 上限 2,097,152，余量 1,084 字节。
   任何常规改动都会越界 → 上限改 5 MiB（余量 ~3 MiB）。
2. **`skip` 只跳过 publish 一步**：Build/Sync/Verify-size 无条件执行，
   于是「nothing to do」的推送仍可能失败。四个步骤现已统一条件。

## 遗留（非本 sprint 引入，DR-006）
`AC-582-02` 棘轮仍有 **7 个前序超限函数**，在 `7184776b` 独立 worktree 实测确认数值完全相同：
`gen-lint-baseline.cjs`、`gate-m.ts`×2、`principles/analyzer.ts`、`baseline-prune.ts`、
`principles/index.ts`、`test-layers.ts`。各自需独立设计与测试，不并入 S1。
