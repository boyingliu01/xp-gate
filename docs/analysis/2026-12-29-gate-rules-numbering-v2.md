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

`RULE_NUMBERS` 现在覆盖全部 46 条规则（含此前按生成段分配的 20 条默认规则）：

- `clean-code.many-exports` → `XPG-CC-011`
- `arch.*` 19 条 → `XPG-ARCH-011` … `XPG-ARCH-029`（按 id 字母序，与 0.41.159
  在存在完整 arch 规则集时生成的结果相同）

它们只是在表中 pin 住，不再受后续新增规则影响。

## 兼容性与迁移

- 本仓库（`.xp-gate/`、`docs/`、`specification.yaml`）不包含对旧生成段
  `XPG-*` 编号的审计/例外引用（唯一出现在 `docs/ai-unit-test-guide-comparison.md`
  的 `XPG-COV-001` 属于 curated，未变）。
- 自定义 `.principlesrc` 规则此前若落在 `011-099`，升级后可能移动到
  `100-999`；由于旧映射依赖用户私有规则表，无法静态生成迁移表，请以新版
  `xp-gate gate-rules` / `--json` 输出为准并更新引用。
- 内置默认规则在 0.41.159 并没有进入规则清单（当时只输出用户 `.principlesrc`
  规则），因此不存在旧内置编号到新内置编号的冲突；本表仅处理用户自定义规则
  与新增内置默认规则共享编号段的情况。
