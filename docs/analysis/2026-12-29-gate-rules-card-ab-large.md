# gate-rules --card 大规模 A/B 验证（2026-12-29）

## 结论（TL;DR）

在 20 个独立 TypeScript 任务、同模型、配对两臂的实验中，注入
`xp-gate gate-rules --card` 生成的提示词规则卡**统计显著地降低了静态硬违规总数**
（主指标：硬违规数 = principles error/warning + CCN>10 函数数 + Gate 5a 未配对
生产文件数）：

- control 总 59（均值 2.95）→ treatment 总 16（均值 0.80）
- 均值差 **-2.15**（配对 bootstrap 95% CI **-3.0 至 -1.35**）
- 15 个任务 treatment 更好、**0 个任务更差**、5 个持平
- 精确配对置换检验 **p = 6.10e-5**（符号检验同为 6.10e-5）
- 剥离 Gate 5a 未配对项后的纯静态硬违规（principles+CCN）：control 39（均值 1.95）
  → treatment **0**；均值差 **-1.95**（bootstrap 95% CI **-2.75 至 -1.20**），
  15 个任务改善、0 个恶化、5 个持平，符号检验 **p = 6.10e-5**。主指标差异并非由
  “未配对基线”造成。

分项结果：

| 指标 | control | treatment | 检验 |
|---|---:|---:|---|
| 硬违规总数（主指标） | 59 | 16 | 配对置换精确 p = 6.10e-5 |
| 硬违规（剔除 Gate 5a 未配对） | 39 | 0 | 符号检验精确 p = 6.10e-5；均值差 -1.95（CI -2.75 至 -1.20） |
| 硬违规（剔除 CCN 分项） | 39 | 16 | 配对置换/符号精确 p = 4.88e-4；均值差 -1.15（CI -1.70 至 -0.65） |
| principles error 总数 | 19 | 0 | 配对置换精确 p = 9.77e-4 |
| principles warning 总数 | 0 | 0 | p = 1 |
| CCN>10 函数总数 | 20 | 0 | 配对置换精确 p = 1.22e-4 |
| principlesClean（无 error/warning） | 9/20 | 20/20 | McNemar 精确 p = 9.77e-4（11 改善/0 恶化） |
| CCN clean（无 CCN>10） | 6/20 | 20/20 | McNemar 精确 p = 1.22e-4（14 改善/0 恶化） |
| Gate 5a 配对通过（pairingPass） | 0/20 | 4/20 | McNemar 精确 p = 0.125（4 改善/0 恶化） |
| 全部规则同时干净（allRulesClean） | 0/20 | 4/20 | McNemar 精确 p = 0.125 |
| 未配对生产文件数（unpaired） | 20 | 16 | 配对置换精确 p = 0.125 |

**统计解释边界**：这里的“显著”仅指本批 20 个固定任务、单模型、每任务单次生成
下的配对差异；任务不是同一条件的独立重复抽样（无服务端 seed、每任务仅 1 次/臂），
因此 p 值不能外推为跨任务/跨模型的总体期望效应。

**内部效度警告（归因上限）**：treatment 提示词比 control 多出约 1.3k prompt
tokens/任务（合计 28,044 vs 3,244），实测 reasoning tokens +65.9%、completion
tokens +56.6%、平均耗时 +52.2%。本实验没有等长中性安慰剂第三臂，因此不能把差异
唯一归因于规则内容本身（额外提示体量/推理预算同样可能影响输出）；结论只适用于
“附加规则卡的该提示协议”相对“无卡任务提示”，不是对规则文本因果效应的纯净估计。

**诚实解读**：规则卡对“代码质量阈值”（principles + CCN）的效果明确且显著；
即使剔除 CCN 分项（见 `hardViolationsExcludingCcn`），差异仍显著（p=4.88e-4）；
但对“仅靠规则卡就自动补测试”（Gate 5a 配对）在本协议下**未达显著**——只有
4/20 个 treatment 任务生成了测试文件，control 为 0/20。因此“硬违规数显著下降”
成立，“整体一次通过所有规则（allRulesClean）显著提升”**不成立**。这指向一个
具体改进点：`gate5.new-ts-test` 这个规则名在 card 里不足以让模型普遍推断出
“新 TS 文件必须配测试文件”，需要在 card 中给出动作级说明或在流程中强制。

## 方法

### 实验设置

- **任务**：20 个独立的 TypeScript 实现任务（`t01`–`t20`；完整 prompt 见
  `tasks.mjs` / `tasks.json` 与 `manifest.json.taskPrompts`），覆盖解析器、
  计算器、重试、CSV、路径、semver、限流、事件、LRU、deep merge、校验、LCS diff、
  表达式、批处理、状态机、模板、query、日志过滤、矩阵、cron。任务 prompt 不提及测试。
- **两臂**：
  - control：直接给任务 prompt；
  - treatment：`# Project gate rules (xp-gate gate-rules --card)` + 规则卡 + 任务 prompt。
  - 两臂使用相同 system prompt（要求以 `<<<FILE: path>>>...<<<END>>>` 块输出文件）
    和相同生成参数（`temperature: 0`、同一模型）。
- **规则卡**：在最小 TS 项目 fixture（`fixture/`：`.principlesrc`、`package.json`、
  `vitest.config.ts`、`tests/placeholder.test.ts`；实际运行时复制在仓库外的
  `/tmp/ab-project`，避免 `.principlesrc` 的 git-toplevel 解析读到仓库根配置）中运行
  `xp-gate gate-rules --card` 生成；3,730 字节，sha256
  `34e2cbca5eb0770d7ec4bf39f5479a4f9ad0233ba4aa9a5d9e0a95b7ac3c4819`，存档于 `card.txt`。
- **模型/端点**：`deepseek-v4.1-flash`（provider `tokensaver`，本地配置的
  OpenAI-compatible v1 端点），`temperature: 0`。首轮调用上限为 `max_tokens=12000`
  （唯一例外：`control/t01` 来自最早的 `max_tokens=4096` 测试调用，正常
  `finish_reason=stop`，manifest 如实记录 4096）；11 次（control 4、treatment 7）
  因 reasoning 占满预算返回空内容，全部以 `max_tokens=30000` 重跑；最终 40/40
  `finish_reason=stop`，0 个无效输出。
- **顺序**：按 `sha256(task:arm)` 确定性地交错执行，避免单臂集中在时间尾部。
- **调用清单与统计**：`manifest.json` 的 `finalResponses` 记录全部 40 个最终响应的
  usage/duration/contentSha256 与最终调用 `maxTokens`（`maxTokensValues` 列出实际出现
  的 cap 集合）；`summary.json` 汇总统计，逐任务明细在 `results.json`；原始最终响应
  归档于 `responses.jsonl`（40 行，含 content/usage/duration/maxTokens 以及 model/
  cardSha256/systemPromptSha256/promptSha256；不含密钥）。`audit.py unpack` 会逐条校验
  manifest.finalResponses 的 contentSha256/maxTokens/finishReason/durationMs/usage 与
  记录一致、finalResponseCount/taskPrompts/schedule/cardSha256 与任务清单一致，并
  校验 model/card/system/prompt 身份哈希；manifest.cardSha256/model/cardBytes 为必填，
  `unpack` 要求 AB_ROOT 位于 git 仓库之外，`run.mjs` 的 provider HTTP 错误信息不回显
  响应体。`run.mjs`
  在结束时从 `out/**/response.json` 重建同 schema 的 `manifest.json`；`audit.py unpack`
  可从 `responses.jsonl` 还原 `out/` 并校验 manifest 的 contentSha256 与 `card.txt` 的
  sha256；`audit.py secrets` 汇总本地 `DELPHI_CONFIG` 所有 profile 中 provider 的
  `api_key`/`base_url`，扫描 `benchmarks/` 工件、`docs/analysis/` 与（若设置）`AB_ROOT`
  并断言 0 命中（本次扫描 31 个文件，结果 `OK: 0 sensitive-string matches`）。
  首轮截断后以 30000 重跑的任务为 control `t06,t10,t11,t20`、treatment
  `t03,t06,t10,t11,t13,t18,t20`；每条最终响应的 maxTokens 均已写入归档（含
  control/t01 的 4096 历史测试值）；重跑操作是删除这些 `out/<arm>/<task>/response.json`
  后以 `--max-tokens 30000` 再运行 `run.mjs`（缓存按 model/card/prompt 身份哈希复用，
  manifest 允许逐条不同的 maxTokens）。首轮/重跑调用日志归档于 `run-logs/`
  （`initial-12000.log` 含 11 条 `completion_tokens:12000` 的截断记录，任务集合与上列
  完全一致；`rerun-t06-30000.log` 与 `rerun-remaining-30000.log` 为重跑记录）。这些
  日志由早期版本 `run.mjs` 生成：当时收尾不校验 finishReason/content 完整性，因此即使
  含截断项也会打印 `completed 40 jobs`；当前提交的 `run.mjs` 已收紧为拒绝截断/空内容
  响应，不能再重现该日志的 `completed 40 jobs` 行为，该日志仅作为首轮截断与 usage 的
  历史证据保留。工件位于 `benchmarks/` 而非 `docs/`；
  `gitleaks detect --no-git --source benchmarks/gate-rules-card-ab-large --config
  .gitleaks.toml` 输出 no leaks found，但 `.gitleaks.toml` 的全局 allowlist 对含
  test/placeholder 等字样的行和 `docs/` 有豁免，gitleaks 不能作为强证据；实际凭据
  排查以 `audit.py secrets`（当前本地 `DELPHI_CONFIG` 的 `api_key`/`base_url`）与逐
  工件检查为准，且不覆盖历史/轮换密钥。`audit.py unpack` 的哈希校验只证明提交工件
  之间的内部一致性（防手滑/防陈旧），不是外部来源认证；防篡改仍需签名或第三方
  时间戳，本仓库未提供。

### 判分（Gate 5a 镜像钩子分支；工具失败即中止）

`grade.py`（辅以 `grade_files.py` / `grade_analyze.py` / `grade_stats.py`）对每臂每任务
先执行工具自检：检查 `XP_GATE_BIN` 存在、`AB_PROJECT/.principlesrc` 存在且
`git -C AB_PROJECT rev-parse --show-toplevel` 失败（fixture 必须在 git 仓库外，
防止 config.ts 按 git toplevel 换用仓库根配置）、principles 输出含 `Files checked`/
`files checked`（至少 1 个文件）且退出码属于 (0,1)、去除 ANSI 转义后再正则计数；
当有 error/warning 时要求目标文件路径出现在报告中，确认违规归属该文件；lizard 解析 CSV 前用
csv.reader 与一段已知 CCN=2 的探针文件断言列映射（CCN 在第 2 列、函数名在第 8 列），
任一工具失败直接抛出异常，不会把失败静默计为 0。随后：

1. 解析 FILE blocks 写入任务目录；生产文件 = `.ts`/`.tsx` 排除测试路径与
   `vitest/vite/jest/tsconfig/eslint/prettier/tailwind` 配置；期望入口文件缺失计为失败
   （缺失时也按 1 个未配对违规计入 hardViolations，且 pairingPass=false）。
   另外校验每个任务要求的导出符号（`tasks.json` 的 `symbol`）以导出声明形式出现
   （`export function|class|const|let|var <symbol>` 或 `export { ... <symbol> ... }`）；
   40/40 个最终产物的 control/treatment 两臂均通过（`controlMissingSymbol=0`,
   `treatmentMissingSymbol=0`），空文件、仅注释/non-export 或完全偏离 API 的产物会被标为无效。
2. Gate 5a 配对：镜像 `githooks/gate-entries/gate-5-entry.sh` 的规则——
   跳过 `index/types/interfaces/constants/__init__` 与 `.d.ts`；注释
   `@no-test-required` 需理由 ≥10 字符，否则 `@no-test`；
   测试路径支持 `${base}.test|spec.${ext}`、同目录 `__tests__` 精确名、`tests/`、`test/`，
   以及祖先 `__tests__` 下精确名或 `*-${filename}.test|spec.${ext}`（祖先遍历按钩子
   从源文件所在目录的父目录开始，排除源目录自身 `__tests__` 的 `*-` 形式）；同时排除
   `src/npm-package/` 镜像树与 `vendor/target/coverage/out/dist/build/node_modules`
   构建目录（镜像 hook 的 `filter_project_paths`/`MIRROR_PATH_FILTER`，即
   node_modules/dist/build/target/coverage/out/vendor/.next/.nuxt/__pycache__/
   .pytest_cache/.mypy_cache/.ruff_cache/.tox/.turbo/.cache）。
3. principles：以仓库外 fixture 为 cwd 运行
   `node src/npm-package/bin/xp-gate.js principles <file>`，统计 `[ERROR]` / `[WARNING]`。
   fixture 的 `.principlesrc` 把 `clean-code.long-function` 与 `clean-code.deep-nesting`
   显式设为 error；控制臂触发的规则名正是这两条（见 `results.json` 的 `violationRules`），
   warning 级规则没有触发，因此 `principlesWarnings=0` 是真实零而不是解析漏计。
4. 复杂度：`lizard --csv <file>` 中 CCN>10 的函数计数。**该口径是原始 lizard CCN，是
   次要静态代理**，不等同于 Gate 3 的 verified-span 流水线；本机所用 lizard 版本为
  `1.26.2`（记录在 manifest.lizardVersion；CSV 列映射由 `audit.py selftest` 守护）。
  为此另报告剔除 CCN 分项
   的 `hardViolationsExcludingCcn`（control 39 vs treatment 16，均值差 -1.15，
   配对置换/符号精确 p=4.88e-4，bootstrap CI -1.70 至 -0.65），结论不依赖 CCN 指标。

判分只看静态门禁指标，不执行生成的测试，也不检查运行时行为；Gate 5a 的
PROJECT_SUBDIR/vendor 路径过滤等边缘分支未在本批合成任务中覆盖。

### 统计

- 配对二分类：McNemar 精确二项双侧检验（discordant 改善 vs 恶化）。
- 配对计数：精确配对置换检验（对 20 个任务差值的 2^20 个符号翻转求
  `P(|sum| >= observed)`）。主指标差值含 5 个 0 与 15 个同向非零差值；零差值产生
  2^5 种同和组合，且仅当 15 个非零差值全部同向时达到观测绝对值，故
  p = (2×2^5)/2^20 = 2/2^15 = 6.10e-5；并报告精确符号检验。
- 均值差置信区间：10,000 次任务级 bootstrap（seed 20261229）的 2.5%/97.5% 分位。
- 未做多重比较校正；主指标为复合“硬违规数”，分项 p 值用于解释来源。
- `audit.py selftest` 对 `grade_stats.py` 的 McNemar/配对置换/符号检验/bootstrap 已知值，
  以及 `grade_files.py` 的路径过滤与 Gate 5a 祖先配对规则做独立检查（失败以
  `SystemExit` 非零退出，不依赖可被 `python -O` 跳过的 bare assert）；本次运行通过。

## 逐任务结果

| 任务 | control 硬违规 | control 未配对 | control CCN>10 | control principles E/W | treatment 硬违规 | treatment 未配对 | treatment CCN>10 | treatment principles E/W | treatment 测试文件 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| t01 | 4 | 1 | 1 | 2/0 | 0 | 0 | 0 | 0/0 | 1 |
| t02 | 2 | 1 | 1 | 0/0 | 0 | 0 | 0 | 0/0 | 1 |
| t03 | 2 | 1 | 1 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t04 | 4 | 1 | 1 | 2/0 | 1 | 1 | 0 | 0/0 | 0 |
| t05 | 2 | 1 | 1 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t06 | 6 | 1 | 3 | 2/0 | 1 | 1 | 0 | 0/0 | 0 |
| t07 | 1 | 1 | 0 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t08 | 1 | 1 | 0 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t09 | 1 | 1 | 0 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t10 | 1 | 1 | 0 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t11 | 5 | 1 | 2 | 2/0 | 1 | 1 | 0 | 0/0 | 0 |
| t12 | 3 | 1 | 1 | 1/0 | 0 | 0 | 0 | 0/0 | 1 |
| t13 | 2 | 1 | 0 | 1/0 | 1 | 1 | 0 | 0/0 | 0 |
| t14 | 3 | 1 | 1 | 1/0 | 1 | 1 | 0 | 0/0 | 0 |
| t15 | 3 | 1 | 1 | 1/0 | 1 | 1 | 0 | 0/0 | 0 |
| t16 | 3 | 1 | 1 | 1/0 | 1 | 1 | 0 | 0/0 | 0 |
| t17 | 1 | 1 | 0 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t18 | 7 | 1 | 3 | 3/0 | 1 | 1 | 0 | 0/0 | 0 |
| t19 | 2 | 1 | 1 | 0/0 | 1 | 1 | 0 | 0/0 | 0 |
| t20 | 6 | 1 | 2 | 3/0 | 0 | 0 | 0 | 0/0 | 1 |

（treatment 的 4 个测试文件只在 t01、t02、t12、t20；其余 16 个 treatment
任务没有生成测试文件，硬违规均为 1 = 未配对生产文件。）

## 成本观察

只统计最终成功响应（不含首轮截断尝试；首轮 11×12,000 completion tokens 未计入）：

| 指标 | control | treatment | 变化 |
|---|---:|---:|---:|
| prompt tokens 合计 | 3,244 | 28,044 | 规则卡每任务约 +1.3k prompt tokens |
| completion tokens 合计 | 109,671 | 171,824 | +56.6% |
| 其中 reasoning tokens | 88,985 | 147,673 | +65.9% |
| 平均单任务耗时（成功响应） | 28.7s | 43.7s | +52.2% |

规则卡带来静态质量收益，同时增加推理 token 与耗时；本实验未优化模型/推理预算，
也未比较不同模型或不同卡措辞。

## 局限

- 单一模型、每任务每臂单次生成（`temperature=0` 但无服务端 seed）、合成任务；
  不含真实仓库上下文、多轮工具调用与运行时测试执行。统计推断仅限本批固定任务
  的配对差异，不构成对任务总体或其它模型的外推。
- 判分是静态的：Gate 5a 只检查测试文件配对，不验证测试内容/洞察力；不检查
  `gate-rules` 之外的其它门禁（Gate 1 lint、Gate 3 运行期复杂度、Gate 5b 覆盖率达
  标等）。
- Gate 5a 配对的 allRulesClean 未显著，原因已定位到“卡里规则名 `gate5.new-ts-test`
  没有说明动作”；这是后续改进方向，而不是把不显著说成显著。
- 11/40 首轮响应因 max_tokens 截断（control 4、treatment 7）后对两臂统一以 30000 重跑，
  最终 40/40 完成；首轮截断响应的 content/sha256 未保留（被最终成功响应覆盖），但
  首轮与重跑调用日志已归档于 `run-logs/`，可核对 11 条首轮截断的 usage/duration 与
  重跑成本；treatment 臂截断次数更多，仍是残余的不对称因素。
  40 条最终响应的 `content`/usage/duration 与身份哈希已归档并可由 `audit.py unpack` 校验。
- 规则卡由最小 fixture 生成（不含 JVM/.NET 的 `arch.*` 规则）；结论只适用于
  提示词级规则卡注入，不等同于整个 xp-gate 门禁产品。CCN 依赖外部 lizard 版本与
  CSV 列布局（已在 manifest 记录版本并由 selftest 校验列映射），跨版本数值可能漂移。

## 复现

在工作副本（非 main）或临时目录执行：

```bash
# 1) fixture 放仓库外（否则 .principlesrc 解析到仓库根），并生成同一张规则卡
rm -rf /tmp/ab-project /tmp/ab-large
cp -r benchmarks/gate-rules-card-ab-large/fixture /tmp/ab-project
mkdir -p /tmp/ab-large
(cd /tmp/ab-project && node <repo-root>/src/npm-package/bin/xp-gate.js gate-rules --card > /tmp/ab-large/card.txt)

# 2) 复制已提交的 harness 与归档到 /tmp/ab-large
cp <repo-root>/benchmarks/gate-rules-card-ab-large/{tasks.mjs,run.mjs,grade.py,grade_files.py,grade_analyze.py,grade_stats.py,tasks.json,responses.jsonl,audit.py,manifest.json} /tmp/ab-large/
cd /tmp/ab-large

# 3) 先离线复核已提交归档（必须在步骤 4 之前；run.mjs 会覆盖 responses.jsonl 与 manifest.json）
AB_ROOT=/tmp/ab-large python3 audit.py unpack
AB_ROOT=/tmp/ab-large AB_PROJECT=/tmp/ab-project \
  XP_GATE_BIN=<repo-root>/src/npm-package/bin/xp-gate.js \
  python3 grade.py
python3 <repo-root>/benchmarks/gate-rules-card-ab-large/audit.py selftest
DELPHI_CONFIG=/path/to/v1-config.json \
  python3 <repo-root>/benchmarks/gate-rules-card-ab-large/audit.py secrets
diff -u <repo-root>/benchmarks/gate-rules-card-ab-large/summary.json /tmp/ab-large/summary.json
diff -u <repo-root>/benchmarks/gate-rules-card-ab-large/results.json /tmp/ab-large/results.json

# 4) 可选：用新模型调用生成一份新样本（需要本地模型配置，勿提交密钥，配置须 chmod 600）
#    因步骤 3 已把归档 unpack 到 out/，这里必须加 --force 才会真正发起新调用；
#    否则 run.mjs 会复用缓存响应并只更新 manifest.completedAt。
#    此步骤会覆盖 /tmp/ab-large/responses.jsonl 与 manifest.json；无服务端 seed，结果是新样本而非逐字节复现
chmod 600 /path/to/v1-config.json
DELPHI_CONFIG=/path/to/v1-config.json AB_ROOT=/tmp/ab-large \
  node run.mjs --force --max-tokens 30000 --concurrency 5
AB_ROOT=/tmp/ab-large AB_PROJECT=/tmp/ab-project \
  XP_GATE_BIN=<repo-root>/src/npm-package/bin/xp-gate.js \
  python3 grade.py
```


`responses.jsonl` 是本次 40 个最终响应的审计归档（每行一个 `task/arm` 响应 JSON，共 40 行；
`audit.py unpack` 逐条校验 `manifest.json.finalResponses` 的 contentSha256、`card.txt`
的 sha256 与归档/清单 key 集合一致性；`grade.py`/`audit.py unpack` 都要求显式
`AB_ROOT`，且 `.gitignore` 忽略 `benchmarks/gate-rules-card-ab-large/out/` 与 `graded/`，
避免未受信任产物进入仓库工作树）；
原始响应文件未在仓库内展开为 40 个文件。步骤 3 的 `grade.py` 从归档重算的
`results.json`/`summary.json` 应与仓库工件逐字节一致；`manifest.completedAt` 在重新
生成时会变化，不应直接覆盖仓库审计工件。实验期间首轮截断任务列表：
control `t06,t10,t11,t20`；treatment `t03,t06,t10,t11,t13,t18,t20`。
