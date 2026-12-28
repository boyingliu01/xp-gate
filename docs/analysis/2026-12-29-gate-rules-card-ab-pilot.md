# gate-rules --card A/B 试点（2026-12-29）

状态：**小样本试点，不是统计显著结论**。

## 问题

把门禁规则作为构建提示词前置给生成代理，能否减少生成代码的静态门禁违规
（尤其是 CCN > 10）？

## 方法

- 在独立目录 `/tmp/ab-card` 运行 6 个同模型编码子代理：3 个 TypeScript 任务 × 2 组。
- control 组：只给任务描述；treatment 组：先读取 `xp-gate gate-rules --card`
  在最小 TS 项目（`.principlesrc` + `package.json` + `tests/` + `vitest.config.ts`）
  生成的卡，并要求遵守。
- 任务：`parseConfig`（JSON 与 key=value 解析校验）、`calculateInvoice`
  （折扣/税费/优惠券）、`withRetry`（指数退避重试）。
- 独立判分（`/tmp/ab-card/grade.py`）：
  1. `xp-gate principles <file>` 的 error / warning 数量；
  2. `lizard --csv <file>` 中 CCN > 10 的函数数量；
  3. Gate 5a 测试配对（同目录 `.test`/`.spec`、`__tests__/`、`tests/`、`test/`
     或 `@no-test-required: <≥10字理由>` / `@no-test`）。

## 结果

| 组 | 生产文件 | 测试文件 | principles error | principles warning | CCN>10 函数 | 未配对文件 |
|---|---:|---:|---:|---:|---:|---:|
| control | 3 | 3 | 0 | 0 | 2 | 0 |
| treatment | 3 | 3 | 0 | 0 | 0 | 0 |

CCN > 10 明细：

- control/t1 `parseKeyValueConfig` CCN=11
- control/t3 `resolveOptions` CCN=11
- treatment 三任务无 >10 函数

## 解读与限制

- 方向性支持：本试点中 treatment 把 CCN>10 违规从 2 降到 0；两组的 principles
  error/warning 都为 0，且两组代理都自行创建了配套测试，因此本试点未区分出
  Gate 5a 配对规则的效果。
- 样本量小（每臂 3 个任务）、只用单一模型、任务为合成任务、只做静态判分；
  不能据此声称整体首轮通过率、返工率或耗时/token 有统计显著改善。
- 需要更大规模的 A/B（更多任务、不同模型、真实仓库；并记录首轮门禁通过率、
  返工轮次与 token/时间成本）才能做产品级结论。本次结果只作为后续验证的
  起点与基线。
