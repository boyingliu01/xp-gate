# VERIFY — S1 反馈记录

## 验证矩阵

| 项 | 方法 | 结果 |
|---|---|---|
| 无门禁读取作用域表 | `grep -rn GATE_SCOPES` 排除 2 个声明者 | **0 个消费者** ✅ |
| pre-push 驱动集未变 | AC-S0-07 基线夹具比对 | 7 个门禁不变 ✅ |
| 26 行未受侧块影响 | `parseRegistry` 行数精确 = 26 | ✅ |
| 4 字段旧行仍兼容 | AC-S1-02 构造旧行解析 | hook=pre-commit ✅ |
| 作用域值与代码一致 | AC-S1-06 的 17 条期望 | 全一致 ✅ |
| 三副本一致 | md5sum | 一致 ✅ |
| 镜像一致 | check-hook-mirror.sh | PASS ✅ |
| 类型 | tsc --noEmit | 干净 ✅ |
| 全量套件 | npm run test:coverage | 529 文件 / 5126 用例 / exit 0 ✅ |

## TDD 反向判据

| 阶段 | 结果 |
|---|---|
| 实现前 | 4 红（缺 parseGateScopes） |
| 实现后 | 8 绿 |
| **清空侧块** | **4 红**（AC-S1-02/03/06/08） |
| 恢复 | 8 绿 |

## 发现并修正的问题（本轮）

1. **v6 设计错误**：registry 第 6 列不可行（parseRegistry 拒绝 ≠4/5 字段）
   → 改用侧块，与 `GATE_REPORT_KEY_OVERRIDES` 同模式
2. **行尾注释破坏解析**：`"0|diff|diff|all", // name` 非法 → 注释独立成行
3. **AC-S1-07 误报**：把 registry 声明者当成读取方 → 排除 2 个声明者
4. **git 冲突残留**：主检出 registry 里残留 `<<<<<<<` 标记（此前 stash pop 冲突）
   → S0 守卫**正确抓获**，已清理且工作树与 S1 提交内容一致

## 环境问题（非本 sprint 引入，已确认）
- worktree 内 28 个测试失败：缺 node_modules 依赖与生成镜像
- 主检出 `sastd-client` 偶发失败：单独跑 23/23 通过

## 结论
S1 **零行为变化**，作用域表作为数据落地，8 条 AC 全部可证伪并有反红证据。
