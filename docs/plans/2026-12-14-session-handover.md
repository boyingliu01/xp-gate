# 交接文档 — xp-gate issue 处理（2026-12-14）

> 上一份：`2026-12-08-session-handover.md`（#917 时期）。
> 本份覆盖 12-08 → 12-14 的工作，重点是**现在已经修到什么程度**、**哪些结论不必重新推导**、
> **哪些坑会让新会话浪费一整轮**。

---

## 0. 一分钟上手

```bash
cd /home/bull/xp-gate
cat VERSION                          # 交接时已发布版本
npm view @boyingliu01/xp-gate version   # npm 上的版本，应与 VERSION 的主三段一致
npm run --silent test:coverage       # 应全绿；约 20 分钟
git status --short                   # 只应看到 scripts/__tests__/delphi-seat-keys.test.cjs（别人的未跟踪文件）
```

**当前状态：工作区干净，全部改动已推送。** 具体版本号与测试数用上面的命令查，
本文档不抄它们（抄了就会在下一个提交后变成错的）。

### 目标没变

把 xp-gate 做到**质量门禁稳定可靠**，用于公司代码之美活动（**coderace8**，47 个仓库）的代码检查。
用户会自己跑扫描；本线的任务是**让门禁可信、把 issue 修完**。

### 用户明确的偏好（不要重新问）

- **报错要诚实，不要绿色**。宁可 SKIP/FAIL 有明确理由，也不要假 PASS。
- **先测量再结论**。issue 里写的建议也常是错的——已发生 4 次（见 §4）。
- **不要停下来等确认**。除非有真正的方案分歧，否则连续修下去。
- 修复必须**带反向判据**（修好 + 证明修法不会走向另一个极端）。

---

## 1. 本阶段完成（23 个 issue 关闭）

按版本倒序：

| 版本 | Issue | 一句话 |
|---|---|---|
| 0.41.139 | #953 | 工具输出缓冲 10 MiB→64 MiB，`truncated` 与「无产出」「超时」可分 |
| 0.41.138 | #952 | TS 门禁超时可配（`XP_GATE_TS_TIMEOUT_MS`），**超时不再算 failed** |
| 0.41.137 | #951 | `MODULE_RUNTIME_DEPS` 缺 `smol-toml` 致 Gate M 崩溃；清单改由导入推导 |
| 0.41.136 | #940 | Gate 9 新增 C#/.NET 半区（**构建路径未覆盖测试，见 §4**） |
| 0.41.135 | #942 | `excludePaths` 真正生效（按路径段边界） |
| 0.41.134 | #943 | Gate 6 真正解析 Java import（包名→文件两级索引） |
| 0.41.133 | #946 #945 | `exclude` 匹配包限定类名；`arch` 报 NOT_CHECKED(4) 而非「无高危」 |
| 0.41.131 | #947 | Gate UI 检测器按钩子位置解析，不再硬编码项目相对路径 |
| 0.41.130 | #944 #939 | `has_project_lang` 移入 lib；Gate 10 路径按消费方二进制魔数转换 |
| 0.41.128 | #949 #948 | `GIT_DIR` 泄漏防护；Gate M `--mutate` 合并为单个逗号值 |
| 0.41.127 | — | （仅触发发布） |
| 0.41.126 | #901 | 配置键拼写漂移诊断（**issue 仍未关闭，见 §3**） |
| 0.41.125 | #937 | `git ls-files` 六处实现收敛为一处 |
| 0.41.124 | #937 #938 | 输入缓冲 `maxBuffer`；含空格路径不再被切碎 |
| 更早 | #915 #923 #877 #878 #904 #640 #950 | 见各自 issue 评论 |

---

## 2. 下一步：按 issue ID 降序

用户指定的顺序。当前 35 个 open，降序前 9 个：

```
#967  #964  #962  #961  #960  #958  #957  #956  #936  #935  ...
```

**已知需要先看的几条**：

- **#967 / #964**：都是 Gate T（push 阶段）问题
- **#962**：#962 Gate 10 fail-closed 过宽——任何 scan error 就丢弃全部发现
- **#961**：Gate 5 误报 `coverage-summary.json not found`
- **#960**：Gate 3 无忽略集，把 `node_modules/dist` 当项目代码评分
- **#958 / #957 / #956**：C# 与测试套件覆盖相关，与已修的 #940 相邻
- **#936**：**不要匆忙开工**，见 §5

> 注意：**用户会持续从 coderace8 扫描中新提 issue**，编号会超过当前列表。
> 每轮开始时重新拉一次 open 列表，不要依赖本文档的编号快照。
>
> ```bash
> TOKEN=$(zsh -ic 'printf %s "$GITHUB_TOKEN"' | tail -1)
> curl -s -H "Authorization: Bearer $TOKEN" \
>   "https://api.github.com/repos/boyingliu01/xp-gate/issues?state=open&per_page=100" \
> | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const a=JSON.parse(s).filter(i=>!i.pull_request);console.log(a.length);console.log(a.sort((x,y)=>y.number-x.number).map(i=>'#'+i.number).join(' '))})"
> ```

---

## 3. 已修复但**未关闭**的 issue（接手第一件事）

| Issue | 状态 |
|---|---|
| **#901** | 代码已在树上（`scripts/check-config-keys.cjs`，0.41.126 发布），**我没有执行 `gh issue close`** |
| **#925** | 守卫已在树上（`scripts/__tests__/repo-config-sanity.test.cjs`，5 处 bare 断言），未关闭 |

先核对这两条是否确实满足各自验收判据，然后关闭或补完。**不要重复实现。**

---

## 4. 本阶段踩过的坑（每条都真实浪费过一轮）

### 4.1 发布链路

- **npm 侧 `TLOG_CREATE_ENTRY_ERROR (502) Bad Gateway`** 会让发布 CI 失败，**与代码无关**。
  症状：`npm view` 版本号不前进。处理：推一个空提交重新触发。
  **token 无 `gh run rerun` 权限**（`Resource not accessible by personal access token`）。
- 发布需要：`printf '0.41.NNN.0' > VERSION` + `node scripts/sync-version.cjs` + CHANGELOG 条目
  + `sync-package-content.js --fix` + push。约 7 分钟后 `npm view` 才更新。

### 4.2 镜像（最常踩）

- `githooks/**` 与 `plugins/*/src/**` 是**规范源**；`src/npm-package/**` 是生成镜像。
  改完规范源必须 `node src/npm-package/scripts/sync-package-content.js --fix`，**然后在 `git add` 之前**。
- **`githooks/gate-10.sh` 与 `githooks/adapters/gate-10.sh` 是逐字节副本**（REQ-720）。
  改一份 `adapters-gate-mirror-parity` 立刻变红——本阶段被它抓到一次。
  `gate-6-layers.sh` 同理。
- **新增 lib 文件要登记三处**：`scripts/check-hook-mirror.sh` 的 `HOOK_MIRROR_FILES`、
  `src/npm-package/lib/deploy-manifest.js`、然后 `node scripts/generate-deploy-manifest.cjs`。
  漏了 → 4 个测试变红。

### 4.3 测试夹具（本阶段错了 3 次，每次数字都毫无意义）

| 错法 | 后果 |
|---|---|
| 夹具里塞了整个 `scripts/` 目录 | 测出来的是 300 个文件，不是"一个文件" |
| 在 `main` 分支上提交 | Gate 0 以"受保护分支需改 VERSION"拦截，后续门禁全部 SKIP |
| 扫描 `src/npm-package/<dir>` | 那是 **gitignore 的生成镜像**，`git ls-files` 返回空 |

**夹具必须用功能分支**（`git init -q -b feat/x`）**且 `core.hooksPath` 指向 `githooks/`**。

### 4.4 git 与命令

- 需要钩子的 git 调用：`PATH=/home/bull/.local/git-2.56/usr/bin:$PATH`。
- **`git ls-files <subdir-path>` 从子目录里执行返回空**；路径是仓库根相对的。
- CLI 是 `--gates <ids>`（**空格**，不是 `=`）。`--gates=3` 会静默跑全量，我曾因此等了 10 分钟。
- 推送前 `git rebase origin/main` 是常态（其它会话也在推 main）。
- `scripts/__tests__/delphi-seat-keys.test.cjs` 是**另一个会话的未跟踪文件**，提交前 `git reset -q` 它。
- `gh issue view` 走 GraphQL，间歇返回 `EOF`；**REST（curl）稳定**。
  token：`TOKEN=$(zsh -ic 'printf %s "$GITHUB_TOKEN"' | tail -1)`。

---

## 5. 判断记录（可直接援引，不必重推）

| 事项 | 结论 |
|---|---|
| **#936 Gate 3 两套实现** | **故意推迟**。正解是把 CCN 棘轮抽成 node 模块让 shell 与 TS 共用，**不是写第三份实现**（那正好复制要修的问题）。需要完整上下文，单独立项。 |
| **#950 Gate 2 性能** | 我最初写的 issue **前提是错的**：pre-commit 早已只扫变更文件（实测全链 5s）。195s 属 `check --all` 全树，且 jscpd 本身就要 272s，无缓存。**无需改代码。** |
| **Gate 2 是纯 advisory** | 实测：两个逐字节相同的 `.ts` 文件进提交，jscpd 报 `Found 1 clones`(33%)，Gate 2 最终仍 **PASS**——代码里写明 `warning, not blocking by default`，**且没有阻断开关**。这是产品选择。若用户想要"超阈值阻断"，需单独立项。 |
| **#942 `excludePaths`** | issue 说 `analyzer.ts:139` 提过它——**不成立**（`git log -S` 为空）。但仍实现了，因为按路径排除是真实需求。 |
| **#940 C# 构建** | `dotnet` **本机与 CI 都没有**，所以"真正执行构建"那条路径**没有测试覆盖**。已在 issue 里明说，不要声称已验证。 |
| **#901 配置键语义重复** | 原型拿 issue 自己的 `dbtype`/`explain.dialect` 去跑，**报告为空**——两个名字无共同字符，词法比较必然找不到。边界已写进测试（AC-901-02/07）。一个宽到能匹配它们的阈值会匹配上万无关对。 |
| **Delphi 评审** | 本线 15+ 轮、跨会话，`0/3` 与 `1/3` 是常态，**从未达到 90%**。三席仍为 `g-deepseek-v4-pro` / `g-qwen3.7-max` / `g-minimax-m3`。 |
| **ARCH-* 系列**（#685–#700、#693） | 是**功能扩展**（新增 Java/Kotlin 架构规则），不是缺陷。用户优先级里排在后面。 |

---

## 6. 本阶段最重要的发现

### 同一个形态在四个位置复发

**"两份独立维护的事实"**——这是本阶段修的所有 P0 的共同结构：

| 位置 | 两份事实 | 症状 |
|---|---|---|
| `git ls-files`（#937） | 六处各自设缓冲/超时/分隔符 | 大仓库读成空仓库 |
| 输出缓冲（#953） | 输入缓冲修了，输出缓冲没修 | 53MB 结果被砍成"工具没产出" |
| 依赖清单（#951） | 注释说"保持同步"，代码不会 | Gate M 加载即崩溃 |
| 门禁实现（#936，未修） | CLI(TS) 与 hook(shell) | 同一 commit 一 BLOCKED 一 PASSED |

**修法一律是「消掉一份」，不是「让两份保持同步」。**
`src/npm-package/lib/enumerate-tracked.cjs` 是这条原则的范本：注释里写明了为什么
`-z` 不是偏好（只有它能处理含换行的文件名）、为什么返回 `null` 而非 `[]`
（"空列表"是事实，"读不到"不是）。

### 「没测」与「通过」的区分是本仓库的主线

本阶段修的每一条几乎都是这个主题的变体：
- `arch` 报"无高危"（实际是语言没覆盖）→ 改 NOT_CHECKED(4)
- 超时计为 `failed`（实际没判定）→ 改 NOT_CHECKED(4)
- 输出截断报"工具没产出" → 改 `truncated`
- Gate 9 说"不是 TypeScript 项目"（实际是没这半区）→ 改正确的措辞
- `has_project_lang` 127 后 `if` 读成 false → 覆盖率检查静默跳过

**判据：`GATE_NOT_CHECKED_EXIT = 4`**（`lib/check.js` 与 `lib/gate-runner.js` 各一份，
由 `issue-952-ts-gate-timeout.test.js` 断言相等——这个数字是两者的契约）。

---

## 7. 关键文件地图

| 想知道 | 看 |
|---|---|
| 门禁顺序 | `XP_GATE_ORDER` in `githooks/gate-driver.sh` |
| 门禁名 ↔ 文件 | `githooks/gate-registry.sh`（权威） |
| 唯一枚举器 | `src/npm-package/lib/enumerate-tracked.cjs` + `src/gates/enumerate-tracked.ts`（类型委托） |
| 判决状态机 | `src/gates/verdict.ts` + `verdict-contract.json` |
| NOT_CHECKED 码 | `src/npm-package/lib/check.js`、`gate-runner.js` |
| 钩子上下文隔离 | `githooks/lib/git-context.sh`（`xp_gate_without_git_context`） |
| 语言集 helper | `githooks/lib/project-lang.sh`（`has_project_lang`） |
| 验收判据登记 | `specification.yaml`（新增测试必须登记 AC，否则 `ac-reference-guard` 变红） |

---

## 8. 工作纪律（本仓硬规则，务必遵守）

- **TDD**：先写红测试。**"现在通过了"不算证据**——必须证明修法缺了会变红。
- 测试必须带 `@test REQ-XXX`、`@intent`、`@covers`；**新 AC 要登记进 `specification.yaml`**。
- **禁止 `--no-verify`**。
- 改门禁判决逻辑 → **钉住它的测试就是交付物**。
- 易变信息（版本号、计数、路径）**不要写进文档**，用命令查。
- 改 `githooks/` 后，跑 `bash scripts/check-hook-mirror.sh` 确认镜像一致。
