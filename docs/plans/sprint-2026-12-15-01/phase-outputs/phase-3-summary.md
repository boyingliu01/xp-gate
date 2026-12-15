# Phase 3/6: BUILD

## S1 交付（已推送 `a2c4dda1`）

| 产物 | 说明 |
|---|---|
| `githooks/gate-registry.sh` | 新增 `GATE_SCOPES` 侧块，26 个门禁 × 3 场景 = 78 个作用域声明 |
| `src/npm-package/lib/gate-identity.js` | 新增 `parseGateScopes`（解析）/ `loadGateScopes`（校验）/ 闭集常量 |
| `scripts/__tests__/issue-970-s1-gate-scopes.test.cjs` | 8 条 AC 的可执行契约 |
| `specification.yaml` | REQ-970-S1 + AC-S1-01..08 登记 |
| 三副本 | registry 字节一致（`57b5a18`） |

## TDD 证据
- 实现前：**4 红**（缺 `parseGateScopes`）
- 实现后：**8 绿**
- **清空侧块后：4 红**（AC-S1-02/03/06/08）
- 恢复后：8 绿

## 过程中修正的三处
1. **v6 的「registry 第 6 列」方案不可行**（DR-004）——`parseRegistry` 硬性拒绝 ≠4/5 字段，
   且表头显式声明该约束是为兼容旧 reader。改用侧块（同 `GATE_REPORT_KEY_OVERRIDES` 模式）。
2. **侧块行尾注释导致解析失败**——`"0|diff|diff|all", // name` 不是合法行。注释改为独立行。
3. **AC-S1-07 误报**——把「声明数据的 registry 文件」也算成「读取方」。改为排除两个声明者。

## 门禁
- 镜像：`check-hook-mirror.sh` PASS
- 类型：`tsc --noEmit` 干净
- 版本：VERSION 与 package.json 一致

## 已知环境问题（非本 sprint 引入）
- worktree 内 `plugins/dsh/*` 等 28 个测试失败：缺 `node_modules` 依赖与生成镜像
- 主检出偶发 `sastd-client` 失败：semgrep 设置文件竞争；单独跑 23/23 通过
