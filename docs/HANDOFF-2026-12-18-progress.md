# XP-Gate 进展：2026-12-18（P0/P1 收尾后）

**接续**：`docs/HANDOFF-2026-12-18.md`
**市场状态**：`origin/main` = `b6614227`（PR #998 合并后）

## 本轮完成

1. **P0 验收复测** — main 真实推送 Quality Gates：`50114622147` success、`50189537287`(PR#998) success、`50190999962` main success。P0 验收"连续 2 次真实推送为绿"已满足。
2. **修复 main 2026-12-17 17:34Z 的 shard 4/4 红**（`AC-MW-ancestor: expires must be exactly one hour after timestamp`）
   - 根因：测试 fixture 两次 `date` 调用跨秒边界（now 与 expires 各自读时钟），造成 `expires - timestamp` 为 3599/3601 而非 3600
   - 修复：`gate-mw-ancestor-evidence.test.bats` 与 `issue-878-findings-ledger.test.bats` 改为单一 `date -u +%s` base 派生两个时间戳（与 gate-cjs-source-detection / gate-m2-threshold 同模式）
   - PR **#998 已合并**，main push `50190999962` 绿
   - 走查：delphi 100% APPROVED（5 轮）；剩 2 个 editorial minor（命名/注释重复）
3. **修复本地 delphi 通道 404**：`~/.config/xp-gate/.delphi-config.json` 的 xiaomi base_url 原为 `https://token-plan-cn.xiaomimimo.com/v1`，插件会再拼 `/v1/chat/completions` → `/v1/v1/…` 404。已改为 `https://token-plan-cn.xiaomimimo.com`（备份 `.bak-*`）。同 profile 中 ailb base_url 无 /v1，无需动。

## 未做（与上一份文档一致）

- P1 复杂度债（`.ccn-baseline.json` standing 93）
- P2 回测空白（4 UNVERIFIED + 6 未复核；8aada7f7 已解释为误报）
- Cross-Platform macos runner 容量取消（本地 token 无 actions 权限）
- main 2026-12-17 15:58Z 的 Gate 4 flake（AC-806-03）——同一树在 PR 上绿过，若复发按环境问题排查

## 证据与状态

- 本 worktree 的 `.code-walkthrough-result.json` 当前绑定 92f25bc2（已过期；下一次提交需重跑走查）
- `.xp-gate/.version-synced` 为工具 marker，未提交
- 新增生成物（不入库）：`plugins/dsh/lib/` 已重建、`src/npm-package` 镜像已 sync、`plugins/dsh/node_modules` 已装依赖（含 dsh-app-boot）
