# 交接文档（第 2 轮）— xp-gate issue 处理（2026-12-08）

> 上一轮：`docs/plans/2026-12-08-session-handover.md`（从 `e2f1a350` 起，43 提交，
> 发布到 0.41.91，**明确列出三条未修的 P0**）。
> 本轮：从 `417b735e` 起，8 个提交，版本 **0.41.96**。**上一轮的三条 P0 全部修复**，
> 并额外修了 #910 / #914 / #916 三条。
>
> 本文只写代码与测试回答不了的东西。

---

## 0. 一分钟上手

```bash
cd ~/xp-gate
git log --oneline -10          # 本轮 8 个提交
git status                     # 应为空
cat VERSION                    # 0.41.96.0

node tests/meta-gate/run.mjs   # 语料自检，应 5/5
```

**下一件要做的事**：见 §4。#909 的一条延伸判据尚未完全处理（见 §3.1）。

---

## 1. 本轮产出

| Issue | 严重度 | 修复 | 版本 |
|---|---|---|---|
| **#917** | P0 | `principles` 汇总自相矛盾 + 退出码 | 0.41.92 |
| **#908** | P0 | CLI tally 把 WARN 塌缩进 failed | 0.41.93 |
| **#909** | P0 | `--all` 从未到达 TS 门禁 | 0.41.94 |
| #910 | P1 | 三处结论行与证据矛盾 | 0.41.95 |
| #914 | 回归 | DSH 工具在命令未启动时返回假 PASS | 0.41.96 |
| #916 | P1 | C# testhost 启动失败被误判为测试失败 | 同 0.41.96 |

全部遵循 **RED 先行**，每条都在提交信息里记录了修复前的红数与验证方式。

---

## 2. 三条 P0 的根因**都不是 issue 里写的那个**

这是本轮最重要的发现，值得单独记：**issue 的诊断方向是对的，根因不是**。

### #917 — 不是 `stdio: 'inherit'`

issue 归因于 `lib/principles.js` 的 `stdio: 'inherit'` 让子进程汇总泄漏。
实际：那个"子进程"就是 `src/principles/index.ts` 本身，只输出**一份**报告，
矛盾的两行都来自这一份。

真实根因：`formatConsole()` 的**非空分支**也调用了 `emptyResultHeadline()`，
该 helper 不看计数就打印 `✓ No violations found`。两行读了**不同字段**
（summary 按 error+warning 判，headline 按全部严重级计数）。

**教训**：`stdio: 'inherit'` 确实存在、确实有风险（#908 的计数丢失与它同族），
但它不是这条 bug 的成因。**带着 issue 的归因去改，会改错地方且测试仍红。**

### #909 — 不是"gate-3 漏了 scope 分支"

issue 说 `gate-3.ts:184` 调用 `getChangedFiles()` 未处理 scope。
实际：**`GATE_SCOPE` 在整个 `src/gates/` 里被读取 0 次**。

```bash
grep -rn "GATE_SCOPE" src/gates/    # 修复前：0 命中
```

`gate-runner.js` 自 #820 起一直在**设置**这个变量。四个门禁（3/7/8/9）
的入口体**逐字节相同**，四条都没读。#820 的测试断言的是"变量到达了子进程环境"
—— 这条线的**一端**。没有任何测试断言另一端**有人读**。

### #914 — 不是"方言判断错了"这一个缺陷

issue 列出了 5 步根因链，全部正确。但修复需要**三处**独立改动，
每一处单独都足以造成假绿。特别是第 2 处：

```js
// 修复前
if (marker !== null && exitCode !== null && marker !== exitCode)
    return "INDETERMINATE";
```

**这是为"防止 exit code 丢失"而写的 backstop。它恰好在 exit code 丢失时不做任何事**
—— 因为那时 `marker === null`。

---

## 3. 踩过的坑（本轮新增，别重复）

### 3.1 `plugins/dsh/lib/` 是构建产物，会**静默**让源码改动失效

`lib/` 未被 git 跟踪，但**在工作区里真实存在**。我多次用 vitest 探测
`classifyGateRun` 的行为，测试解析到的是 `lib/` 的**旧编译产物**，
于是出现"改了源码、行为不变"的假象，我为此反复排查了十几轮，
一度得出**错误结论**（以为某个修复无效）。

**规则**：改 `plugins/dsh/src/**` 之后必须 `npm run build`，
否则 `lib/` 会以旧行为继续存在。这与本仓"镜像漂移"家族同形，
只是发生在编译产物上。

**判据**：`grep -c "<你刚加的字符串>" plugins/dsh/lib/<file>.js`。

### 3.2 测量前的"还原"必须从**已知正确**的快照出发

我在做 RED 验证时，用 `cp src /tmp/good && 改坏 && cp /tmp/good src` 循环。
由于 `/tmp/good` 是在**已含修复**的树上拍的，中途又混入了另一处修复未还原，
导致"还原后的结果"其实不是修复前的代码，验证结论失真。

**规则**：证明 RED 时，从 `git show HEAD:<file>` 取**提交里的版本**，
不要拿工作区快照当基线。

### 3.3 本机的全局钩子会拦下测试夹具的 `git commit`

#909 的夹具需要"已提交且干净的仓库"。全局 `core.hooksPath` 指向
`~/.config/xp-gate/hooks`，夹具的 initial commit 被 **Gate 0 拒绝**，
夹具因此没有 HEAD，测试报出的失败与产品无关。

**修法**（已写进夹具）：
```bash
git -c core.hooksPath=/dev/null ... commit --no-verify
```
**夹具不该依赖机器的 git 配置。**

### 3.4 夹具要能失败，但**原因必须对**

#916 写了 5 条 AC，其中两条反向判据（"真失败仍返回 1"、"通过仍返回 0"）
**在修复前后都是绿的** —— 这正确。但 AC-916-01 起初也通过，
原因是夹具的 `.csproj` 缺 `Microsoft.NET.Test.Sdk`，adapter 在**更早的地方**
就以另一个 reason code 停下了。**通过的原因错了，等于没测。**

同 4b 号用例：夹具给的运行时列表缺 `WindowsDesktop`（项目 target 是
`net8.0-windows`），adapter **正确地**拒绝运行 —— 探针是对的，夹具是错的。

**规则**：每条 AC 通过后，问一句"它是因**我以为的那个**原因通过的吗"。

### 3.5 Gate 3 的 CCN ratchet 会拦住"顺手加个 if"

本轮有 **3 次**被 Gate 3 的复杂度 ratchet 拦下（`emptyResultClaim`、
`skipNoSourceFiles`、`runCheckov`）。本仓的既定解法是**查表**而不是分支：

```ts
// 会被 ratchet 拦
const why = scope === 'all' ? A : B;

// 通过
const REASONS: Record<Scope, string> = { all: A, diff: B };
return REASONS[scope];
```

### 3.6 触碰一个文件，就要承担它的既有告警

Boy Scout 规则：**修改过的文件，告警必须清零**（≤5 条的档位）。
本轮因此被迫修掉：
- `reporter.ts` 六行行尾空格 + 缺 EOF 换行
- `gate-7.ts` 16.3% 的**文件内**重复（是 4 行连续的 `messages.push(...)`）
- `check.js` 的 `parseCheckArgs()` 7 层嵌套

这**不是噪声**——每一次都逼出了真实改进。

### 3.7 `git stash push` 会连**别人的**未提交改动一起带走

本机工作区长期有其他会话的 WIP（`.warnings-baseline.json`、
`scripts/delphi-external-review.cjs` 等）。我第一次 `git stash push <file>`
误带走了它们，之后 `stash pop` 产生冲突。**恢复方式是 `git checkout HEAD -- <file>`**，
但要先确认那些内容**不属于本轮工作**。

**建议**：本机不要用 `stash push` 做试探，改用 `cp` 到 `/tmp`。

---

## 4. 下一步

上一轮的顺序（`#917 → #908 → #910 → #914 → #909 → #915 → #916 → #913`）
已完成 6 条。剩余：

| Issue | 状态 | 说明 |
|---|---|---|
| **#909 的延伸判据** | **部分** | issue 要求"同时复验 Gate 7/8/9 是否真的落地"。本轮把四门禁入口**统一**了，但没有逐门禁写端到端 AC。新增一条：`GATE_SCOPE=all` 下 gate-7/8/9 各自扫到树中的文件 |
| #915 | 未做 | 僵尸 sprint 自愈 + `skill`/MCP 豁免。**注意**：涉及 DSH 守卫，改动前先读 `plugins/dsh/src/hooks.ts` 的豁免名单 |
| #913 | 未做 | `src/generated/**` 默认排除。**改动点**：`src/principles/analyzer.ts` 的文件收集，以及 `.principlesrc` 的 overrides |
| #912 | 未做 | `missing-error-handling` 只认 `try`。本轮**亲身体会**过这个误报（见下） |
| #911 | 未做 | `solid.dip` 对 `new DomainError()` 误报 |

### #912 的实测补充（本轮亲自踩到）

写 #916 的夹具时，下面这段被判为"无错误处理"：

```js
function git(dir, ...args) {
  const res = spawnSync('git', args, { cwd: dir })
  if (res.status !== 0) throw new Error(...)   // ← 规则看不见
}
```

规则的 `io-only` 作用域只检查 I/O 调用是否**字面意义上**在 `try` 里。
**`throw` 是对 N 个 I/O 调用统一处理错误最自然的写法**，而规则不认。
修法是让每个 I/O 调用各自包在 `try` 里 —— **为了绕开误报而写更差的代码**，
正是 #912 值得优先修的理由。

---

## 5. 判断记录（可直接援引）

| 事项 | 结论 | 依据 |
|---|---|---|
| #917 的 `stdio: 'inherit'` | **不是根因** | 子进程就是 `index.ts` 本身，只输出一份报告 |
| #909 的 `getChangedFiles` | **四个门禁都错**，不止 gate-3 | `grep -rn GATE_SCOPE src/gates/` → 0 |
| #914 的方言探测 | **不要改成猜** | 无证据时猜 posix 会破坏真正的 PowerShell 宿主；改为"失败后重试一次 + 说明" |
| `plugins/dsh/lib/` | **未跟踪但存在**，会静默失效 | `git ls-files plugins/dsh/lib` → 空 |

---

## 6. 本轮的验证基线（下次接手可直接对照）

```
dsh 插件：        333 passed
gates 目录：      178 passed
csharp 相关 bats：56 passed（issue-717 ×3 + issue-776）
#916 新增 bats：   5 passed
```

---

## 7. 一个仍然成立的结构性判断

上一轮 §7 说：

> 40 个 open issue 中，至少 8 条是同一个形态：**没有运行的检查，被报告成通过的检查**。

本轮修复的 6 条里，**5 条**属于它（#917 / #908 / #909 / #910 / #914），
而其中 **3 条的根因与 issue 写的不同**。这说明一件事：

> **这个家族的下一个成员，大概率也不在 issue 指的位置。**

上一轮建议的结构性补救仍然有效，且本轮给出了一个具体形状：

```
让每条"0 条问题"的结论行都必须携带"实际检查了多少项"，
并且——更重要的——让"检查了多少项"有且只有一个来源。
```

#909 之所以能活到 0.41.94，是因为"设置 scope"和"读取 scope"是两处代码，
而只有一处有测试。**跨进程传递的状态，两端都要有断言。**
