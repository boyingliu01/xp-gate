# 仓库级 core.hooksPath 覆盖让门禁静默失效 6 天

**日期**：2026-12-15（发现）；2026-12-09 14:00 — 2026-12-15 17:43（失效窗口）
**影响版本**：0.41.140 / 0.41.141（本地安装）
**缺陷类别**：门禁不可达（gate unreachable）—— 第 4 次同形状复发
**关联**：#636、ADR-0003、`2026-11-09-command-could-not-run-instead-of-found-problems.md`

## 一句话

`.git/config` 里有一行 `core.hooksPath = /dev/null`。git 的配置优先级是
**仓库级 > 全局级**，所以这一行让一个**配置完全正确**的全局安装彻底失效；
而 `xp-gate doctor` 查的是 `git config --global`，**结构上不可能看见**它，
于是一边报告 `✓ Git core.hooksPath: <正确路径>`，一边让 73 个提交在没有
任何门禁的情况下落地。

## 事实时间线

| 时间 | 事件 | 证据 |
|---|---|---|
| 2026-12-09 14:00:31 | **最后一次完整门禁链运行**（16 道门禁） | `.xp-gate/audit.jsonl` |
| 2026-12-10 起 | 每天只剩 `gate-3` 一道，通过率 0% | 审计日志按天统计 |
| 2026-12-15 13:43:31 | `.git/config` 被写入 `hooksPath = /dev/null` | 备份文件 mtime（原始值） |
| 2026-12-15 17:43 | 发现并恢复 | `git config --local --unset` |
| 失效窗口内落地提交 | **73 个**（已全部 push 到 origin） | `git log --since` |
| 窗口内 `--no-verify` 绕过 | **0 次**（最后一条在 12-07） | `.xp-gate/bypass-audit.jsonl` |

## 根因：一个配置，三个读者，两个视角

这是本次事故真正值得记住的部分。`core.hooksPath` 被三处代码读取，
**没有任何一处把三种视角拼起来**：

| 读者 | 查询方式 | 看到的 | 后果 |
|---|---|---|---|
| `printEffectiveHooks()` | `git config --get core.hooksPath` | 合并后的值 `/dev/null` | 读到了危险值，却标注为 `source: core.hooksPath (global install)` |
| `checkGlobalHooks()` | `git config --global core.hooksPath` | 全局值（正确） | **仓库级覆盖完全不可见**，不计入 `issues` |
| 实际行为 | git 自己 | 仓库级优先 | 门禁不执行 |

结果：`doctor` 打印 `✓ Git core.hooksPath: /home/bull/.config/xp-gate/hooks`
并因**无关的 hook drift** 退出 1。把 drift 修好它就会全绿退出 0，
而门禁依然是死的。

**实测复现**（修复前，注入 `/dev/null`）：
```
Effective hooks:
  /dev/null
  source: core.hooksPath (global install)     ← 来源标注错误
   ✓ Git core.hooksPath: /home/bull/.config/xp-gate/hooks   ← 完全没拦住
✗ 5 issue(s) found                            ← 5 条全是无关的 drift
```
把 `/dev/null` 注入与不注入，那 5 条完全一样 —— **这条配置对判定贡献为零。**

这正是 ADR-0003 定义的形状：*"描述行为的那件东西和执行行为的那件东西
被允许互相矛盾，而没有任何东西被放在能发现的位置上。"*

## 成因：冗余的危险行

排查确认了一个反直觉的事实：**全仓库 32 处落盘写 `core.hooksPath`，
没有一处是必要的。**

| 类别 | 数量 | 为什么冗余 |
|---|---|---|
| 有 `git commit` 的 bats fixture | 13 | 提交全部已带 `--no-verify` |
| 无 `git commit` 的 bats fixture | 18 | 根本不提交，无需跳过钩子 |
| meta-gate 语料 `setup.sh` | 5 | 语料从不 commit，门禁由 runner 对 `$TARGET` 跑 |

每一行都是一个隐患：`git config core.hooksPath /dev/null`（不带
`--local`/`--global`）写的是 **cwd 所在仓库**。只要那条 `cd` 有任何偏差，
写入就落进别的仓库，静默、永久、且与"故意禁用"无法区分。

## 成因（已实测确认，2026-12-15 19:4x 更正）

**`git worktree` 中的 `git config <key> <value>` 会写进主仓库的 `.git/config`。**

确切机制：worktree 共享 `$GIT_COMMON_DIR`，而 `core.hooksPath` 是**仓库级**
配置，不是 per-worktree 配置。因此

```bash
git -C "$MAIN" worktree add /tmp/wt <sha>
cd /tmp/wt
git config core.hooksPath /dev/null     # ← 写的是 $MAIN/.git/config
```

实测（2026-12-15，本仓库）：
```
worktree 内写入后：
  worktree 读:   /dev/null
  主仓库读:      /dev/null
  主仓库 local:  /dev/null      ← 全部命中同一份文件
```

这条路径在一次**历史回测**中被真实触发：回测脚本为了跳过钩子，在 worktree
里执行了 `git config core.hooksPath /dev/null`，于是再次把本仓库门禁关掉
（`.git/config` mtime 18:08:19，与回测窗口吻合）。**它是被新加的
`Repo-level core.hooksPath override` 检查发现并拦下的** —— 这是该检查上线后
第一次真实拦截，且拦的是它自己被添加时引入的问题。

这条路径危险的原因是它**通过了所有肉眼检查**：脚本里的 `cd` 是对的，
worktree 是真实仓库，`git config` 返回 0，没有任何报错。只有"这个 worktree
与主仓库共享哪部分状态"这个问题没被问过。

**早期排除项（仍然有效）**：语料 `setup.sh` 在 `mktemp -d` 目标上运行，
前后本仓库配置未变；issue-971 的 bats 写入的是它自己的临时仓。
`git config` 在普通独立仓库里只写 cwd 所在仓库，`cd` 成功即安全 ——
**worktree 是这条规则的唯一例外**。

## 修复

### 1. doctor 增加第三种状态：仓库级覆盖

`checkRepoLevelHooksOverride()`，用显式 `--local` 单独查询、单独计分。

判据（`readLocalHooksPath()`）用**退出码**而非 stdout 判存在性，实测依据：
```
无 local 条目  → exit 1, stdout 空
空值 `hooksPath =` → exit 0, stdout 空     ← 这是"禁用"，不是"未设置"
```
把空值读成"未设置"会让它继承全局安装并通过 —— 同一个病的另一种穿法。

现在：
```
健康:  ✓ Repo-level core.hooksPath override: none (global install governs)
注入:  ✗ Repo-level core.hooksPath override: .git/config sets core.hooksPath=/dev/null
         -- GATES ARE INERT IN THIS REPOSITORY. Remove it with
         `git config --local --unset core.hooksPath`, then re-run the chain.
```

### 2. 删除全部 32 处冗余的落盘写入

24 个 bats + 5 个语料 + 1 处子 shell 写法。每条位置留注释说明
**为什么这里不需要禁用钩子**，避免下一个人凭"别处都这么写"加回来。

### 3. 两道守卫，先红后绿

| 守卫 | 覆盖 | 原有盲区 |
|---|---|---|
| `scripts/__tests__/fixture-hooks-path-scope.test.cjs` | `githooks/__tests__/` **与 `tests/meta-gate/corpus/`** | 原 FC-04 只扫前者 |
| `src/npm-package/lib/__tests__/doctor-repo-hooks-override.test.js` | 7 个行为用例 | 原先没有任何用例覆盖仓库级视角 |

## 与前三次复发的共同点

这是"声明了但没执行"家族的第 4 次：

| 次 | 门禁 | 声明 | 实际 |
|---|---|---|---|
| 1 | Gate 6 | `forbiddenImports` 阻断 | 解析进一列没人读的 TSV |
| 2 | Gate 6 | 扫描 import | 只匹配 `from "..."`，`require()` 全瞎 |
| 3 | Gate 1 | 类型检查测试文件 | tsconfig 用了 TS5010，tsc 直接中止 |
| 4 | **全部** | doctor 验证钩子安装 | 只验证全局那一半 |

**每一次都不是代码写错，而是"验证者的验证范围"小于"行为的实际决定因素"。**

## 本次的教训（可迁移）

1. **配置有优先级链时，验证必须问"谁赢"，而不是"我写的那个值对不对"。**
   git 的 `--local` / `--global` / `--system` / `--file` 是四个不同的问题。
2. **诊断工具必须能区分"未设置"和"设置为空/禁用"。**
   空值是最危险的合法值，因为它继承了默认行为却报告成功。
3. **fixture 不该拥有影响宿主仓库的能力。** 权限越大，`cd` 错一次的代价越大。
   能删的冗余一律删掉，不要"留着以防万一"。
4. **守卫的扫描范围本身需要守卫。** FC-04 存在但只扫一半目录，
   比没有守卫更糟 —— 它让"这里有检查"变成一种错觉。

## 更正：CI 没有兜底，而且从来没能兜底

本文早先写的是「CI 兜底了这些提交」，并标注为推断。**实测后这个推断是错的。**

`gh` 的网络问题解决后（直连可通，走代理 SSL 断开）查到：

| 事实 | 数据 |
|---|---|
| Quality Gates 最近 60 次运行 | **60 次全部失败**，可见窗口内**零成功** |
| 最早可见的失败 | 2026-12-11 00:12 |
| 失败已存在于我的改动之前 | 是，`218bd0a2`(12-15 12:52) 即失败 |

所以那 6 天里，**本地钩子和 CI 门禁同时不可用**。审计日志里 73 个提交
「没有本地门禁覆盖」的真实含义是：任何一层都没有覆盖。

CI 长期红的主因之一（与本事故无关，是既有缺陷）：

```
src/npm-package/principles/baseline-prune.ts(15,34): error TS2307:
  Cannot find module '../gates/enumerate-tracked'
```

该文件的镜像是 `.gitignore` 的构建产物，而它 `import` 的 `../gates/` 也是。
在干净 checkout 里两者都不存在，类型检查必然失败。2026-12-14 的日志里同一条
错误在**第 15 行**；本文作者后来删掉了它上面一行 import，于是变成第 14 行 ——
两个行号同一句话，可确认这是既有问题而非本次引入。

**这件事本身值得单独处理**：一个长期全红的 CI 门禁，和没有门禁区别不大，
而且它掩盖了真正需要人看的东西 —— 本事故期间没人注意到 CI 也一直是红的。

## 未完成

- 4 个提交的历史回测自检未通过（UNVERIFIED），不作为结论。
- CI 的 `enumerate-tracked` 镜像解析缺陷未修（见上）。
