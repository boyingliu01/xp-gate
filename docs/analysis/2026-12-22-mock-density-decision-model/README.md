# #539 PoC — Gate 5b mock-density advisory：System One 决策模型离线回放评测

**日期**：2026-12-22
**状态**：负结论（本环境可用的本地小模型未超过 grep 基线；issue 设想的 9B GPU 模型未评测）
**关联**：#539（PoC）、#601（Gate 5d 断言质量）、`githooks/gate-entries/gate-5-entry.sh`（Gate 5b 现状）

---

## 1. 结论先看

| 判定 | 与标注一致率 | 低置信(<0.7)占比 |
|---|---:|---:|
| grep 基线（Gate 5b 现状） | **54.5%** | — |
| 决策模型（embedding 原型，exemplar） | 40.9% | **86.4%** |
| 决策模型（embedding 原型，text） | 40.9% | **100%** |

**决策模型没有超过 grep 基线，且绝大多数样本置信度低于 0.7。** 按 issue 的验收口径，
这属于「不达标 → 记录负结论与失效模式」，因此**不建议**在当前基础上给 Gate 5b 加
`--decision-model` 路径。

同时 grep 基线本身也不可靠：分层一致率 A=100% / B=25% / C=0%，C 档（「应改集成测试」）
在这批样本里一条都识别不出来——30%/50% 阈值在本仓库几乎从不触发（全仓 748 个测试文件里
只有 2 个 >30%、0 个 >50%）。

---

## 2. 环境与模型（重要的限定）

issue 设想的引擎是「台式机 RTX 级 GPU + 9B BF16 模型 + 单 token logits 打分内核」。
**本环境没有 GPU**（无 `nvidia-smi`、无 `/dev/nvidia*`、无 CUDA torch），无法运行 9B 模型。

本次 PoC 用的是本机已缓存的本地模型，CPU 推理，无网络：

| 项 | 值 |
|---|---|
| 模型 | `minishlab/blink-code-16M-int8`（Model2Vec 静态嵌入，16M 参数，int8） |
| 运行时 | `model2vec 0.13.0` + `numpy`（venv 安装；系统 python 无 model2vec） |
| 加载耗时 | ~0.35 s（CPU） |
| 输出 | 256 维 L2 归一化向量 |

它是**代码检索嵌入模型**，不是为「判断 mock 是否合理」训练的生成式 logits 模型。
因此本报告只能证明「这个 16M 嵌入模型不行」，**不能**证明 issue 设想的 9B Choice 模型不行。

---

## 3. 样本集（`samples.jsonl`，22 条）

从 xp-gate 仓库测试文件里按 mock 密度分层抽样，人工（本 agent）按下列 rubric 标注三档：

- **A 合理**：无 mock / 仅 console、process 等边界 spy；真实 fixture；断言验证被测逻辑。
- **B 偏高但可接受**：mock 密度 >10%，但 mock 只落在外部边界（`fs`、`child_process`、
  network、clock）；断言仍验证被测系统的真实行为。
- **C 应改集成测试**：mock 了被测对象自己的协作模块（如 `vi.mock('../analyzer')`、
  `require.cache` 注入 delegate），或 >40% 断言是 mock 调用断言；验证的是 mock 接线。

分布：A=10 / B=8 / C=4。另有 6 个 exemplar 文件（A/B/C 各 2 个）与评测集**不重叠**，
用于 exemplar 原型模式（`exemplars.json`）。

**局限**：标注只有单标注者（agent），没有人工交叉验证；rubric 中「>40% mock 调用断言」
是启发式阈值，不是行业标准。这会让一致率数字本身有噪声，但不改变「模型不如 grep」的
方向性结论。

---

## 4. 决策模型设计（Choice 型，有限候选 + 单次前向 + 概率）

对每个测试文件：

1. 取文件前 8000 字符，经模型一次前向得到向量（L2 归一化）。
2. 三档各有一个原型向量：
   - `text` 模式：三档的自然语言定义（`eval.py` 的 `TEXT_PROTOTYPES`）；
   - `exemplar` 模式：该档 exemplar 文件的向量均值（归一化）。
3. 余弦相似度 `sims[3]` → `softmax(sims / T)`，`T=0.1` → 三档概率；取 argmax，
   `max(prob)` 作为置信度。

这是「System One」的形状（不生成文本、对有限候选集单次前向输出概率），但换成了
**嵌入相似度 + softmax**，不是 issue 设想的单 token logits 打分内核。接口在 `eval.py`
里是模型无关的（`EmbeddingDecisionModel` 只需 `embed(texts) -> vectors`），9B 模型可以
按同一接口替换。

---

## 5. 结果（完整逐条见 `report-exemplar.json` / `report-text.json`）

### grep 基线（Gate 5b 阈值 → 三档映射：>50%→C，>30%→B，其余→A）

| 标注 | 预测 A | 预测 B | 预测 C | 分层一致率 |
|---|---:|---:|---:|---:|
| A（10） | 10 | 0 | 0 | 100% |
| B（8） | 6 | 2 | 0 | 25% |
| C（4） | 4 | 0 | 0 | 0% |

总体 **54.5%**。C 档全部漏判，B 档 6/8 漏判。

### 决策模型（exemplar 原型，T=0.1）

| 标注 | 预测 A | 预测 B | 预测 C | 分层一致率 |
|---|---:|---:|---:|---:|
| A（10） | 2 | 2 | 6 | 20% |
| B（8） | 0 | 3 | 5 | 37.5% |
| C（4） | 0 | 0 | 4 | 100% |

总体 **40.9%**，低置信(<0.7)占比 **86.4%**。

### 决策模型（text 原型，T=0.1）

| 标注 | 预测 A | 预测 B | 预测 C | 分层一致率 |
|---|---:|---:|---:|---:|
| A（10） | 8 | 1 | 1 | 80% |
| B（8） | 6 | 0 | 2 | 0% |
| C（4） | 3 | 0 | 1 | 25% |

总体 **40.9%**，低置信(<0.7)占比 **100%**。

温度扫描（exemplar，T=0.05/0.1/0.2/0.5）一致率均为 40.9%，结论不随温度变化。

---

## 6. 失效模式（为什么不行）

1. **模型语义错位**：`blink-code-16M-int8` 是代码检索嵌入模型，学的是「查询 ↔ 代码」相关性，
   不是「mock 是否合理」这种需要理解意图的判断。三种原型的相似度差距很小（典型 0.4–0.7，
   最大差 0.05–0.15），softmax 自然给出低置信。
2. **exemplar 原型把 A 档吸向 C**：A 档有 6/10 被预测成 C。测试文件之间的通用样板代码
   （`describe/it/expect` 结构）相似度远大于「mock 语义」的差异，C 原型因为包含大量样板
   代码而成为最近邻。
3. **text 原型全压 A**：三档的自然语言描述共享大量词（"test"、"mock"、"behavior"），
   嵌入空间里几乎是同一个点，模型退化成「总选 A」。
4. **grep 基线也不靠谱**：阈值 30%/50% 在本仓库几乎从不触发；它能「猜对」A 档只是因为
   A 档占多数（10/22）。所以「模型 40.9% < grep 54.5%」不是「grep 好」，而是两者都不好。
5. **标注噪声**：单标注者、rubric 含启发式阈值（>40% mock-call 断言）。C 档只有 4 条，
   一条标错就能让分层一致率变化 25%。

---

## 7. 结论与建议

- **不达标**：本环境可用的本地模型（16M 嵌入）没有超过 grep 基线（40.9% vs 54.5%），
  低置信占比 86–100%，按 issue 的通过标准不成立。
- **不建议**给 Gate 5b 增加 `--decision-model` 路径。
- **9B GPU 模型（issue 原设想）仍未评测**：本环境无 GPU，无法取单 token logits；
  本次负结论不能外推到该模型。
- 若要在有 GPU 的机器上继续，可复用 `eval.py` 的样本集、grep 基线、指标与报告格式，
  只需替换 `EmbeddingDecisionModel` 的 `embed()` 为 9B 模型的 logits 打分。
- 若继续改进 grep 基线（低成本方向）：把 C 档的判定从「密度阈值」改成「是否 mock 了
  自有模块 / mock-call 断言占比」，这两条在本次样本上能识别出 C 档（`gate-7`、
  `boy-scout-integration` 等）。

---

## 8. 复现

```bash
# 1) grep 基线（无需模型/依赖）
python3 docs/analysis/2026-12-22-mock-density-decision-model/eval.py

# 2) 决策模型（需要 model2vec + numpy；模型为本地 HF 缓存快照）
python3 -m venv /tmp/m2v-venv
/tmp/m2v-venv/bin/pip install -r docs/analysis/2026-12-22-mock-density-decision-model/requirements.txt
MODEL=$(ls -d ~/.cache/huggingface/hub/models--minishlab--blink-code-16M-int8/snapshots/* | head -1)
/tmp/m2v-venv/bin/python docs/analysis/2026-12-22-mock-density-decision-model/eval.py \
  --model-path "$MODEL" --prototype-mode exemplar \
  --out docs/analysis/2026-12-22-mock-density-decision-model/report-exemplar.json
```

文件清单：

| 文件 | 作用 |
|---|---|
| `eval.py` | 评测脚本（grep 基线 + 可插拔决策模型 + 指标/混淆矩阵） |
| `samples.jsonl` | 22 条标注样本（path / tier / rationale） |
| `exemplars.json` | 6 个 exemplar 文件（与评测集不重叠） |
| `report-exemplar.json` / `report-text.json` | 两次运行的完整结果 |
| `requirements.txt` | 模型侧依赖（model2vec、numpy） |

**复现注意**：`model2vec` 只装在临时 venv 里；系统 python 只能跑 grep-only 模式
（`eval.py` 对 `numpy` 是惰性 import）。模型文件来自本机 HF 缓存，未随仓库分发。
