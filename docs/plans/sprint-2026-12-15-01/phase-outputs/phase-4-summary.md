# Phase 4/6: VERIFY

## 验证结果：全部通过

| 项 | 结果 |
|---|---|
| 全量套件 | **529 文件 / 5126 用例 / exit 0** |
| AC 双向对齐 | specification.yaml 8 条 ↔ 测试 8 条，`ac-reference-guard` PASS |
| 无消费者（S1 承诺） | `grep GATE_SCOPES` 排除 2 个声明者后 **0 命中** |
| pre-push 驱动集未变 | 7 个门禁，与 S0 基线夹具一致 |
| 三副本 | 字节一致 |
| 镜像 / 类型 / 版本 | 全部通过 |

## TDD 反向判据
清空侧块 → **4 条 AC 变红**（S1-02/03/06/08）；恢复 → 8 绿。

## 本轮发现并修正的 4 处
1. v6 的「registry 第 6 列」**不可行**（parseRegistry 拒绝 ≠4/5 字段，表头显式声明该约束为旧 reader 兼容）
2. 侧块行尾注释导致解析失败 → 注释独立成行
3. AC-S1-07 把 registry 声明者误判为「消费者」 → 排除 2 个声明者
4. **主检出 registry 残留 git 冲突标记** —— 由 S0 守卫正确抓出，已清理

## 环境问题（已确认非本 sprint 引入）
- worktree 38 个测试失败：缺 node_modules 依赖与生成镜像 → 主检出全绿
- `sastd-client` 偶发：单独跑 23/23 通过
