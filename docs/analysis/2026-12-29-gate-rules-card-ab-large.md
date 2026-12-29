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

分项结果：

| 指标 | control | treatment | 检验 |
|---|---:|---:|---|
| 硬违规总数（主指标） | 59 | 16 | 配对置换精确 p = 6.10e-5 |
| principles error 总数 | 19 | 0 | 配对置换精确 p = 9.77e-4 |
| principles warning 总数 | 0 | 0 | p = 1 |
| CCN>10 函数总数 | 20 | 0 | 配对置换精确 p = 1.22e-4 |
| principlesClean（无 error/warning） | 9/20 | 20/20 | McNemar 精确 p = 9.77e-4（11 改善/0 恶化） |
| CCN clean（无 CCN>10） | 6/20 | 20/20 | McNemar 精确 p = 1.22e-4（14 改善/0 恶化） |
| Gate 5a 配对通过（pairingPass） | 0/20 | 4/20 | McNemar 精确 p = 0.125（4 改善/0 恶化） |
| 全部规则同时干净（allRulesClean） | 0/20 | 4/20 | McNemar 精确 p = 0.125 |
| 未配对生产文件数（unpaired） | 20 | 16 | 配对置换精确 p = 0.125 |

**诚实解读**：规则卡对“代码质量阈值”（principles + CCN）的效果明确且显著；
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
  `vitest.config.ts`、`tests/placeholder.test.ts`）中运行
  `xp-gate gate-rules --card` 生成；3,730 字节，sha256
  `34e2cbca5eb0770d7ec4bf39f5479a4f9ad0233ba4aa9a5d9e0a95b7ac3c4819`，存档于 `card.txt`。
- **模型/端点**：`deepseek-v4.1-flash`（provider `tokensaver`，
  `https://gz3.nbotu.com/v1`），`temperature: 0`。首次 40 次调用使用
  `max_tokens=12000`；11 次（control 4、treatment 7）因 reasoning 占满预算返回空内容，
  全部以 `max_tokens=30000` 重跑；最终 40/40 `finish_reason=stop`，0 个无效输出
  （两臂使用同一重跑规则）。
- **顺序**：按 `sha256(task:arm)` 确定性地交错执行，避免单臂集中在时间尾部。
- **调用清单与统计**：`manifest.json`、`summary.json`、逐任务明细 `results.json`；
  原始最终响应归档于 `responses.jsonl`（40 行，含 content/usage/duration；不含密钥）。

### 判分（与真实钩子对齐）

`grade.py`（辅以 `grade_files.py` / `grade_analyze.py` / `grade_stats.py`）对每臂每任务：

1. 解析 FILE blocks 写入任务目录；生产文件 = `.ts`/`.tsx` 排除测试路径与
   `vitest/vite/jest/tsconfig/eslint/prettier/tailwind` 配置；期望入口文件缺失计为失败。
2. Gate 5a 配对：镜像 `githooks/gate-entries/gate-5-entry.sh` 的规则——
   跳过 `index/types/interfaces/constants/__init__` 与 `.d.ts`；注释
   `@no-test-required` 需理由 ≥10 字符，否则 `@no-test`；
   测试路径支持 `${base}.test|spec.${ext}`、同目录 `__tests__`、`tests/`、`test/`，
   以及祖先 `__tests__` 下精确名或 `*-${filename}.test|spec.${ext}`。
3. principles：以项目 fixture 为 cwd 运行
   `node src/npm-package/bin/xp-gate.js principles <file>`，统计 `[ERROR]` / `[WARNING]`。
4. 复杂度：`lizard --csv <file>` 中 CCN>10 的函数计数。

判分只看静态门禁指标，不执行生成的测试，也不检查运行时行为。

### 统计

- 配对二分类：McNemar 精确二项双侧检验（discordant 改善 vs 恶化）。
- 配对计数：精确配对置换检验（对 20 个任务差值的 2^20 符号翻转分布求
  `P(|sum| >= observed)`；等价于 15 个非零、全为 -1 方向时 2/2^15 = 6.10e-5），
  并报告精确符号检验。
- 均值差置信区间：10,000 次任务级 bootstrap（seed 20261229）的 2.5%/97.5% 分位。
- 未做多重比较校正；主指标为复合“硬违规数”，分项 p 值用于解释来源。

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
  不含真实仓库上下文、多轮工具调用与运行时测试执行。
- 判分是静态的：Gate 5a 只检查测试文件配对，不验证测试内容/洞察力；不检查
  `gate-rules` 之外的其它门禁（Gate 1 lint、Gate 3 运行期复杂度、Gate 5b 覆盖率达
  标等）。
- Gate 5a 配对的 allRulesClean 未显著，原因已定位到“卡里规则名 `gate5.new-ts-test`
  没有说明动作”；这是后续改进方向，而不是把不显著说成显著。
- 11/40 首轮响应因 max_tokens 截断；已用相同规则对两臂重跑，最终 40/40 完成，
  但截断重跑本身是协议的一部分。
- 规则卡由最小 fixture 生成（不含 JVM/.NET 的 `arch.*` 规则）；结论只适用于
  提示词级规则卡注入，不等同于整个 xp-gate 门禁产品。

## 复现

在工作副本（非 main）或临时目录执行：

```bash
# 1) 生成同一张规则卡（cwd 为 fixture）
cd docs/analysis/gate-rules-card-ab-large/fixture
node <repo-root>/src/npm-package/bin/xp-gate.js gate-rules --card > ../card.txt

# 2) 放置 harness 与任务
mkdir -p /tmp/ab-large && cp ../{tasks.mjs,run.mjs,grade.py,grade_files.py,grade_analyze.py,grade_stats.py,tasks.json,card.txt} /tmp/ab-large/
cd /tmp/ab-large

# 3) 生成两臂响应（需要兼容的模型配置；不要提交密钥）
DELPHI_CONFIG=/path/to/v1-config.json AB_ROOT=/tmp/ab-large \
  node run.mjs --max-tokens 30000 --concurrency 5

# 4) 判分与统计
AB_ROOT=/tmp/ab-large AB_PROJECT=<repo-root>/docs/analysis/gate-rules-card-ab-large/fixture \
  XP_GATE_BIN=<repo-root>/src/npm-package/bin/xp-gate.js \
  python3 grade.py
```

`responses.jsonl` 是本次 40 个最终响应的审计归档（每行一个 `task/arm` 响应 JSON，共 40 行）；
原始响应文件未在仓库内展开为 40 个文件。实验期间首轮截断任务列表：
control `t06,t10,t11,t20`；treatment `t03,t06,t10,t11,t13,t18,t20`。
