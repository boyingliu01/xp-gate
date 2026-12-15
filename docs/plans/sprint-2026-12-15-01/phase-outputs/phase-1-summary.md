# Phase 1/6: PREP

## 分类：complex（但已由 v6 切成 3 个独立片）

## 起点
- 基线：`7184776b`（S0 已合入 main，528 文件 / 5118 用例全绿）
- 设计：`docs/plans/2026-12-14-three-scenario-gate-model-design-v6.md`（45 轮评审产物）

## v6 的过期陈述（S0 已修正，此处记录增量）
v6 §3 在 S0 之前写的：
```
两者都缺: MP, T, DELPHI
```
**S0 实测更正**：
- `MP` / `T` 已补登记（S0）
- `DELPHI` **不是门禁**——它是 Gate MW 的状态变量（`pre-push:1776` 注释）
- 真实 pre-push 驱动集 = `MP, T, M, MW, ML, UI, S`（7 个，S0 的基线夹具记录）

## 范围
S1 scopes 声明 → S2 gate-context.sh + Gate 0 改调用 → S3 CLI 全量接线
不合并两张 registry 表（属 #936 家族，单独立项）

## 关键决策
DR-001 测试先行驱动（替代 45 轮文字评审）
DR-002 不改 v6 文档，增量记在本文件
DR-003 按 v6 切片，从 S1 开始
