# gate-rules 规则编号方案 v2（0.41.160）

## 变更

- v1（≤0.41.159）：每个类别的 curated 编号保留 `001-010`；未 pin 规则按 id
  排序从 `011` 起生成。
- v2（0.41.160）：curated 编号区间扩为 `001-099`，未 pin 规则的生成区间改为
  `100-999`，两段不再重叠（由 `validateRuleNumbers` 与
  `FIRST_GENERATED_RULE_NUMBER = 100` 保证）。
- `gate-rules --json` 的每条规则带 `ruleNumberScheme: "v2"`；`--card` 头部写明
  编号方案与迁移说明位置。

## 内置默认规则的固定编号

`RULE_NUMBERS` 现有 46 条 curated 规则（含此前按生成段分配的 20 条默认规则）：

- `clean-code.many-exports` → `XPG-CC-011`
- `arch.*` 19 条 → `XPG-ARCH-011` … `XPG-ARCH-029`（按 id 字母序，与 0.41.159
  在存在完整 arch 规则集时生成的结果相同）

它们只是在表中 pin 住，不再受后续新增规则影响。

## 兼容性与迁移

- 本仓库（`.xp-gate/`、`docs/`、`specification.yaml`）不包含对旧规则编号的
  审计/例外引用；`docs/ai-unit-test-guide-comparison.md` 只把 `XPG-COV-001`
  作为示例提及，该编号是 0.41.160 **新增的 curated 规则号**，不是旧编号复用。
- `gate-rules` 只输出内置默认规则 id：未知 `.principlesrc` 规则键在
  `principles/config.ts` 与 `gate-rules` 中都被忽略（不生成、不迁移编号）。
  因此本次编号区间重划不会让任何已存在的自定义规则号消失或改指。
- 未来新增的未 pin 内置默认规则会落在 `100-999` 生成段；若需要长期引用，
  应同时把其 id 与编号加入 `RULE_NUMBERS`。
