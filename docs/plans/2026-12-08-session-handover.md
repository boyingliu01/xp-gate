# 交接文档 — xp-gate issue 处理（2026-12-08）

> 本会话从 `e2f1a350` 起，共 43 个提交，全部已推送、已发布。当前 **v0.41.90**，工作区干净。
> 本文档给接手者：**做过什么、发现了什么、下一步做什么、哪些坑别再踩**。

---

## 0. 一分钟上手

```bash
cd ~/xp-gate
git log --oneline -10          # 看最近做了什么
git status                     # 应为空
xp-gate --version              # 0.41.90

# 门禁自检
xp-gate doctor                 # 应全部 ✓

# 语料自检
node tests/meta-gate/run.mjs   # 应 5/5
node tests/meta-gate/run.mjs --verify-fixtures   # 应全部声明 regressionCommit
```

**下一件要做的事**：从 **#917** 开始修（见 §4）。

---

## 1. 本会话的产出

### 已修复并发布（21 个 issue 关闭）

| Issue | 修复 | 版本 |
|---|---|---|
| #727 | CCN 基线孤儿条目 | 0.41.68 前 |
| #834 / #825 / #819 / #711 / #712 / #706 / #746 | 多类 | 早期 |
| #900 | `locateBodyAtRow` 把匿名回调绑到前一个函数（CCN 低估为 1） | 0.41.71 |
| #901 | 评估后不实现（见 §5） | — |
| #902 | Gate MW 要求 `reviewed_paths`，写入端从不产出 | 0.41.73 |
| #903 | 子集运行把「未校验覆盖率」记为 PASS | 0.41.75 |
| #904 | **P0**：只有 critical 意见参与共识 | 0.41.82 |
| #905 | 非 2xx 被掩盖成 `ReferenceError` | 0.41.81 |
| #906 | 重装崩在「已卸载未重装」 | 0.41.80 |
| #907 | commit 判测试、push 判覆盖率 | 0.41.78 / 0.41.79 |
| #897 | fixture 必须声明 `regressionCommit` | 0.41.85 |
| #898 | recall 历史跨越 CI 运行存活 | 0.41.83 |
| #750 / #731 | 已随 0.41.x 发布，关闭 | — |

### 关键提交（按时间）

```
b42cb7bb  #903 子集运行不得记 PASS
f9d31476  #900 定位器 containment
369563bc  #907 阶段拆分
96b84e42  #907 AC7 非 JS 项目
68af8c0f  #906 重装崩溃
429b7dba  #905 ReferenceError
b94609c   #904 P0 只有 critical 阻断
4b56e656  #898 历史持久化
84e4eef9  #897 --verify-fixtures
cb04ae90  #877 statusChangedAtRound 死赋值
72672ab0  40 个 issue 重排
```

### 新增的能力

- **`githooks/lib/stage-split.sh`** — commit/push 的阶段拆分
- **`tests/meta-gate/run.mjs --verify-fixtures`** — fixture 必须能命名反证提交
- **`.meta-gate-history.jsonl`** — CI 每晚自动记录 recall，已实证工作 2 次
- **语料 5 个 fixture**（新增 `05-partial-run-passed-cov`）

---

## 2. 当前 P0 状态（**都未修复**）

我核实过，这三条在 0.41.90 里仍然存在：

| Issue | 验证命令 | 现状 |
|---|---|---|
| **#917** | `grep -c "stdio: 'inherit'" src/npm-package/lib/gate-runner.js` | **3**，未修 |
| **#908** | `grep -c "warned += 1\|warned++" src/npm-package/lib/check.js` | **0**，未修 |
| **#909** | `grep -c "scope" src/gates/gate-3.ts` | **0**，未修 |

另有 #914（回归）、#915（回归）、#910/#916/#913（P1）也全部未修。

---

## 3. 必须知道的坑（本会话踩过，别重复）

### 3.1 【最严重】sprint-flow 的死锁

**触发**：在仓库根执行 `xp-gate sprint-init "..."` 会创建 `.sprint-state/`。
之后 DSH 插件的 `hooks.ts` 会**拒绝所有写类工具**（bash/write/edit/create_worktree），
除非存在 `.sprint-state/delphi-reviewed.json` 且 `verdict: "APPROVED"`。

**死锁**：解除需要删除该目录，但删除要 bash，bash 被同一门禁拦住。
**唯一解**：到会话外的终端手工 `rm -rf .sprint-state`。

**教训**：除非真的要走完整 6 阶段流程，**不要执行 `sprint-init`**。
为「补三条测试」启动 sprint 是工具与任务不匹配——本会话浪费了 13 轮 delphi 评审且未达共识。

### 3.2 提交前必须同步镜像，且顺序不能错

```bash
node src/npm-package/scripts/sync-package-content.js --fix
git add -A
git commit
```

**`--fix` 必须在 `git add` 之前**。顺序反了会导致 Gate MP（比较暂存区的规范文件与镜像）拒绝推送。

**另一个陷阱**：`--fix` 会跳过 `__tests__` 目录。如果你 `git checkout -- skills/` 之后又跑 `--fix`，
**规范源里的测试文件会被删除**（本会话误删过 26 个文件，已恢复）。

### 3.3 新增 hook 库要登记三处

新加 `githooks/lib/*.sh` 必须同时：
1. `src/npm-package/lib/deploy-manifest.js` 的 `MODULE_FILES`（否则卸载残留）
2. `scripts/check-hook-mirror.sh` 的 `HOOK_MIRROR_FILES`（否则 Gate MP 拒绝）
3. 跑 `node scripts/generate-deploy-manifest.cjs` 重新生成

### 3.4 基线文件会被钩子自动改写

`.warnings-baseline.json` 和 `.ccn-baseline.json` 会被钩子自动更新。
如果提交后 `git status` 显示它们被改动，**`git checkout -- <file>` 还原**，不要提交。

### 3.5 Gate T（新）会拦住推送

`git push` 会跑**全量测试 + 覆盖率门槛**（当前约 89.7%，`vitest.config.ts` 里 lines 门槛是 78%）。
失败时会打印「Gate T blocked this push」。**这不是故障**，先跑：

```bash
npm run test:coverage
```

### 3.6 本地插件版本可能落后

本机 `/home/bull/.dsh/profiles/web/node_modules/@boyingliu01/dsh-plugin-xp-gate`
当前是 **0.41.85**，而 npm 上是 0.41.90。**不影响 git hook 与 skill**（它们独立安装），
但影响对话里的 `delphi-review` / `gate-check` 等工具的行为。

更新方法：走 `reinstall-xp-gate` skill，或手工 `npm i -g` + 重装插件。

---

## 4. 下一步：从 #917 开始

### 为什么是 #917

它是 **#908 的根因**（同族、低一层），修它可能一并解决两条。

### 现象

```
$ xp-gate principles <dir>
... 1753 violations total
FAIL
✓ No violations found      ← 同一份输出里
exit 0                     ← 最终站在「没问题」
```

### 疑似根因

`src/npm-package/lib/gate-runner.js` 有 **2 处**代码使用 `stdio: 'inherit'`（第 279、616 行；第 1193 行是注释）。
子进程（tsx 跑 principles）的输出直通终端，**它的汇总行盖过父进程的判定**。

### 建议的排查顺序

1. 读 `gate-runner.js:270-300` 和 `600-640`，确认哪一处让 principles 的输出直通终端
2. 复现：`node src/npm-package/bin/xp-gate.js principles .`（任意多文件项目）
3. 修法方向：改为 `pipe` 并捕获输出，由父进程统一决定汇总行与退出码
4. **写 RED 测试**：断言「输出里不能同时出现 FAIL 与 No violations found」
5. 同类检查：#908 / #910 也该有这条断言

### 之后的顺序

```
#917 → #908 → #910   （同一族：「没检查」渲染成「通过」）
#914 → #909          （回归 + --all 未接线）
#915                 （sprint 锁死 + 僵尸 sprint 自愈）
#916 → #913          （规则误报）
```

---

## 5. 判断记录（接手者可直接援引，不必重新推导）

| 事项 | 结论 | 依据 |
|---|---|---|
| **#901** 不实现 | 本仓只有 2 个配置键常量，各自定义一次并复用——**零正例零反例**。在只有自己那个例子的情况下写检测器，与「匹配一切」的正则无法区分 | `grep -rhoE "= '(XP_GATE_[A-Z_]+)'"` |
| **#791** 建议关闭 | 782 条记录中 **0 条超 60 秒**；产生该现象的超时机制已映射为 SKIP | 2026-12-04 复测 |
| **#539** 建议关闭 | 它调节的门禁现在是 Gate 5 的子步骤，前提已变 | — |
| **#897 语料不扩充** | 试了 4 个候选，只有 1 个能种。其余是数字型或非 hook 可观测 | 见 issue 关闭说明 |
| **#915 的一处修正** | issue 说 `delphi-review` 被拦，实际它在豁免名单（`hooks.ts:69-70`），16 条测试通过。真实缺口是 `skill`/MCP 未豁免 + 僵尸 sprint 无自愈 | `grep -c '"skill"' hooks.ts` → 0 |

---

## 6. 工作纪律（本仓 AGENTS.md 的硬规则，摘要）

- **禁止 `--no-verify`**
- **TDD 强制**：先写 RED，再实现。提交信息里要有「修复前 N 条红」的证据
- **提交前**：`npx tsx src/principles/index.ts --files <changed>` 零违规
- **镜像先同步再 add**（见 §3.2）
- **测试必须带注解**：`@test REQ-XXX` / `@intent` / `@covers`
- **不要静默吞错误**：宁可「无法测量」也不要给出自信的错误结论

---

## 7. 本会话最重要的发现

**40 个 open issue 中，至少 8 条是同一个形态**：

> 没有运行的检查，被报告成通过的检查。

#903、#907、#878-T7b、#908、#910、#913、#914、#917——全部是这个形状，来自不同方向。

**这不是巧合，是本仓的主导失效模式。**

**建议的结构性补救**（P0 修完之后）：

> 让每个门禁的汇总行**必须携带「实际检查了多少项」**，
> 使「0 violations」不可能由一次看了 0 个文件的运行打印出来。

上面 8 条里至少 5 条能被这一条规则在**编写时**拦下。

---

## 8. 关键文件地图

| 想知道 | 看哪里 |
|---|---|
| 门禁注册表（权威） | `githooks/gate-registry.sh` |
| 门禁执行顺序 | `XP_GATE_ORDER` in `githooks/gate-driver.sh` |
| 各门禁实体 | `githooks/gate-entries/gate-*-entry.sh` |
| 阶段拆分（新） | `githooks/lib/stage-split.sh` |
| 语料 | `tests/meta-gate/corpus/` |
| 语料历史 | `.meta-gate-history.jsonl` |
| issue 优先级 | `docs/plans/2026-12-08-open-issue-priorities.md` |
| DSH 守卫 | `plugins/dsh/src/hooks.ts` |
