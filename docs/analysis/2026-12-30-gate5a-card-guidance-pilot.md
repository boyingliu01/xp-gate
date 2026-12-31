# Gate 5a 规则卡动作说明小样本验证（2026-12-30）

## 目的

验证给 `gate-rules --card` 的 `gate5.new-ts-test`（及 `test.required-annotations`）
增加动作级说明后，能否让模型稳定创建配套测试，从而让 Gate 5a 的测试配对真正生效。

## 方法

- 使用与大规模 A/B 相同的 10 个任务子集（`t01`–`t10`），同模型
  `deepseek-v4.1-flash`、`temperature=0`、输出 FILE block 协议。
- control：不注入规则卡；treatment：注入最终版 `gate-rules --card`（两臂同批运行）
  （3,730 → 4,356 字节，sha256
  `3a8fe1c4d4a6f209cbe63ed5d7a325f4b9fb42da4f446a6e0f121bfddafb83d5`，含 Gate 5a
  `↳ 必须` 动作说明；该 fixture 无 specification.yaml，因此归档卡片不含 5c
  `@test REQ-XXX` 行，5c 动作说明只在存在 specification.yaml 的仓库渲染）。
- 判分沿用 `benchmarks/gate-rules-card-ab-large` 的静态判分器（Gate 5a 配对、
  principles、CCN>10、导出符号校验）；5c `@test REQ-XXX` 文案由规则卡与
  `gate-5c-alignment.sh` 的契约测试覆盖（该 fixture 无 specification.yaml，
  试点卡片不含 5c 行）。两臂各 10 次调用均使用 `max_tokens=50000`，
  同一批次运行并全部一次完成；最终 20/20 `finish_reason=stop`，期望文件与导出符号均存在。
- 所有工件（卡片、任务、逐任务结果、汇总、原始响应）归档于
  `benchmarks/gate5a-card-guidance-pilot/`。

## 结果

| 指标 | control | treatment | 检验 |
|---|---:|---:|---|
| Gate 5a 测试配对通过 | 0/10 | **10/10** | McNemar 精确 p=0.00195 |
| 全部规则同时干净 | 0/10 | **10/10** | McNemar 精确 p=0.00195 |
| principles clean | 9/10 | 10/10 | p=1.0 |
| CCN clean | 6/10 | 10/10 | p=0.125 |
| 硬违规总数 | 17 | **0** | 均值差 -1.70，配对置换 p=0.00195 |
| 排除 Gate 5a 后的硬违规 | 7 | 0 | signTest 精确 p=0.125（4 改善/6 持平），不显著 |
| 实际创建测试文件数 | 0 | 10 | — |
| `@no-test-required` / `@no-test` 注解数 | 0 | 0 | — |

注：两臂在同一批次生成（原始响应已归档）。硬违规 17 条中有 10 条是 Gate 5a 未配对，
因此总体显著性主要由配对行为驱动；排除配对项后的 7→0 并不显著（p=0.125），
不能单独归因于非配对规则。

成本（仅最终成功响应，10 次合计）：prompt tokens 1,640 → 15,970（均值 164 → 1,597，
与约 4.4KB 卡片 ≈1.3k tokens/任务一致）；completion tokens 58,599 → 145,398（+148.1%，
其中 reasoning 46,956 → 120,949）；平均耗时 26.6s → 59.1s（+122.1%）。卡片本身只增加
约 626 字节（相比原 3,730 字节版本），主要成本仍是模型为遵循规则而增加的 reasoning。

## 结论与限制

- 在本小样本中，动作级说明把 Gate 5a 配对从 0/10 提升到 10/10，同时硬违规
  17→0；排除配对项后的 7→0 不显著（p=0.125）。所有 treatment 建立的是实际测试文件
  （0 条 `@no-test` 豁免），方向性效果明确。成本增量明显（token/耗时上升）。
- 样本仅 10 个合成任务、单模型、单次生成、静态判分；没有等长安慰剂对照，
  不能据此给出跨模型/真实仓库的统计显著总体结论。
- 本试点工件独立存放于 `benchmarks/gate5a-card-guidance-pilot/`；大规模 A/B 的
  `benchmarks/gate-rules-card-ab-large/` 保持为 0.41.162 历史实验（旧卡 3,730 字节），
  两套 audit 链不要混用。
