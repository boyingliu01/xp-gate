/**
 * @test REQ-652 BUILD 阶段的门禁清单必须从真相源生成，而非手抄
 * @intent #652 的实证是：BUILD 阶段生成代码时，模型对 Boy Scout / CCN / jscpd /
 *         archlint 完全不可知——不是"知道却不遵守"，是**根本不知道规则存在**。
 *         后果是 27% 的门禁失败属于静态规则违规，即唯一 100% 可在生成前规避的类别。
 *
 *         补一页手写的阈值表能解决今天的问题，但会制造明天的问题：`.principlesrc`
 *         里 `long-function` 是 50、`deep-nesting` 是 4，一旦有人调成 60/5，那一页
 *         手抄的表就开始说谎。**一个说谎的自检清单比没有清单更糟**——它会让人按错的
 *         规则写代码，然后在提交时被告知另一套。
 *
 *         所以这个清单必须从配置文件生成。真相源有几个就在几个里读，不复制。
 * @covers AC-652-01, AC-652-02, AC-652-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectGateRules } = require('../gate-rules');

const REPO = path.join(__dirname, '..', '..', '..', '..');

describe('BUILD 阶段门禁清单 (#652)', () => {
  it('AC-652-01: 从 .principlesrc 读出真实阈值，不是写死的数字', () => {
    const rules = collectGateRules({ cwd: REPO });
    const longFn = rules.find((r) => r.id === 'clean-code.long-function');
    const nesting = rules.find((r) => r.id === 'clean-code.deep-nesting');
    expect(longFn).toBeDefined();
    expect(nesting).toBeDefined();
    // The value must come from the config file. Reading .principlesrc here keeps the
    // test honest: if the config changes and the generator does not follow, this fails.
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO, '.principlesrc'), 'utf8'));
    expect(longFn.threshold).toBe(cfg.rules['clean-code']['long-function'].threshold);
    expect(nesting.threshold).toBe(cfg.rules['clean-code']['deep-nesting'].threshold);
  });

  it('AC-652-02: 覆盖会阻断提交的每一类规则，而不只是 principles', () => {
    const rules = collectGateRules({ cwd: REPO });
    const sources = new Set(rules.map((r) => r.source));
    // #652 named exactly these four as absent from BUILD docs.
    for (const required of ['principles', 'ccn', 'jscpd', 'boy-scout']) {
      expect(sources).toContain(required);
    }
  });

  it('AC-652-03: 生成结果可渲染成一份自检清单，含阈值与出处', () => {
    const rules = collectGateRules({ cwd: REPO });
    for (const rule of rules) {
      expect(typeof rule.id).toBe('string');
      expect(typeof rule.source).toBe('string');
      // Without the evidence pointer, "the threshold is 50" cannot be checked or
      // argued with -- it is indistinguishable from a guess.
      expect(typeof rule.evidence).toBe('string');
      expect(rule.evidence).not.toBe('');
      expect(['block', 'warn', 'info']).toContain(rule.severity);
    }
  });
});

/**
 * @test REQ-609
 * @intent 指南 §19 / #609 要求统一规则编号，供例外与审计引用。编号必须稳定
 *         （两次生成一致）、唯一（不同规则不同号）、格式固定 XPG-<CAT>-<NNN>。
 * @covers AC-609-04
 */
describe('gate-rules 统一规则编号 (#609 §19)', () => {
  it('AC-609-04: 每条规则有稳定、唯一、格式正确的 XPG 编号', () => {
    const rules = collectGateRules({ cwd: REPO });
    const numbers = rules.map((r) => r.ruleNumber);
    // 稳定：重复调用产生完全相同的编号集合。
    expect(collectGateRules({ cwd: REPO }).map((r) => r.ruleNumber)).toEqual(numbers);
    // 唯一：没有两条规则共用编号。
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const rule of rules) {
      expect(rule.ruleNumber).toMatch(/^XPG-[A-Z]+-\d{3}$/);
    }
    // 已知规则编号固定，防止未来重构漂移（例外/审计会引用这些值）。
    expect(rules.find((r) => r.id === 'ccn.block').ruleNumber).toBe('XPG-CCN-010');
    expect(rules.find((r) => r.id === 'clean-code.long-function').ruleNumber).toBe('XPG-CC-005');
  });

  it('AC-609-04: 渲染的清单含编号列', () => {
    const { renderGateRules } = require('../gate-rules');
    const md = renderGateRules(collectGateRules({ cwd: REPO }));
    expect(md).toContain('| Rule | Number | Severity | Limit | Evidence |');
    expect(md).toMatch(/XPG-CCN-010/);
  });

  it('AC-609-04: 大量未知规则也不会碰撞（确定性排序 + 保留段）', () => {
    const synthetic = Array.from({ length: 500 }, (_, i) => ({
      id: `clean-code.synthetic-${String(i).padStart(4, '0')}`,
      source: 'principles', severity: 'warn', threshold: null, evidence: 'test',
    }));
    const { assignRuleNumbers } = require('../gate-rules');
    assignRuleNumbers(synthetic);
    const numbers = synthetic.map((r) => r.ruleNumber);
    expect(new Set(numbers).size).toBe(numbers.length); // no collisions
    for (const n of numbers) expect(n).toMatch(/^XPG-CC-\d{3}$/);
    const before = numbers.slice();
    assignRuleNumbers(synthetic);
    expect(synthetic.map((r) => r.ruleNumber)).toEqual(before); // stable
  });

  it('AC-609-04: 编号空间耗尽时明确报错，不静默产出重复或畸形编号', () => {
    const { assignRuleNumbers } = require('../gate-rules');
    const tooMany = Array.from({ length: 1100 }, (_, i) => ({
      id: `clean-code.over-${String(i).padStart(4, '0')}`,
      source: 'principles', severity: 'warn', threshold: null, evidence: 'test',
    }));
    expect(() => assignRuleNumbers(tooMany)).toThrow(/exhausted/);
  });

  it('AC-609-06: 真实策展表加载通过校验（每类别独立 001-010，全局唯一）', () => {
    const { RULE_NUMBERS, validateRuleNumbers } = require('../gate-rules');
    // require 时已运行 validateRuleNumbers；这里显式断言真实表合法，反驳
    // "18 条塞进 10 个槽位" 的误读：编号含类别前缀，XPG-CC-001 与 XPG-SOLID-001 不同。
    expect(Object.keys(RULE_NUMBERS).length).toBe(26);
    expect(() => validateRuleNumbers(RULE_NUMBERS)).not.toThrow();
    const numbers = Object.values(RULE_NUMBERS);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const n of numbers) {
      const suffix = Number(n.slice(n.lastIndexOf('-') + 1));
      expect(suffix).toBeGreaterThanOrEqual(1);
      expect(suffix).toBeLessThanOrEqual(10);
    }
  });

  it('AC-609-06: 策展的编号表本身合法（无重复/格式/保留段重叠）', () => {
    const { validateRuleNumbers } = require('../gate-rules');
    // 当前表通过校验（require 时已断言，这里显式再验）。
    expect(validateRuleNumbers({
      'x.y': 'XPG-CC-001',
      'a.b': 'XPG-CCN-010',
    })).toBe(true);
    // 反证：重复编号被拒。
    expect(() => validateRuleNumbers({
      'x.y': 'XPG-CC-001',
      'a.b': 'XPG-CC-001',
    })).toThrow(/duplicated/);
    // 反证：畸形编号被拒。
    expect(() => validateRuleNumbers({ 'x.y': 'bad-number' })).toThrow(/malformed/);
    // 反证：编号落在生成保留段之外被拒（011+ 属于生成）
    expect(() => validateRuleNumbers({ 'x.y': 'XPG-CC-099' })).toThrow(/outside/);
  });
});

/**
 * @test REQ-652 BUILD 阶段的门禁清单必须覆盖会阻断提交的覆盖率、测试配对与镜像规则
 * @intent 历史会话显示覆盖率、Gate 5a 新文件无测试、镜像同步是真实阻断来源；只列
 *         principles/CCN 的清单仍会漏掉这些规则，模型因此在提交/推送时才被打回。
 * @covers AC-652-02
 */
describe('gate-rules 覆盖阻断规则扩展 (#652)', () => {
  it('AC-652-02: 覆盖率、测试配对、注解、镜像规则均出现在真实仓库清单中', () => {
    const { collectGateRules } = require('../gate-rules');
    const ids = collectGateRules({ cwd: REPO }).map((r) => r.id);
    for (const id of [
      'coverage.floor',
      'gate5.new-ts-test',
      'test.required-annotations',
      'mirror.sync',
    ]) {
      expect(ids).toContain(id);
    }
  });

  it('AC-652-02: 覆盖率阈值来自项目的 vitest 配置，不是写死的数字', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { collectGateRules } = require('../gate-rules');
    const rules = collectGateRules({ cwd: REPO });
    const floor = rules.find((r) => r.id === 'coverage.floor');
    const diffLines = rules.find((r) => r.id === 'coverage.diff-lines');
    const vitest = fs.readFileSync(path.join(REPO, 'vitest.config.ts'), 'utf8');
    const decl = vitest.match(/thresholds:\s*\{[\s\S]*?lines\s*:\s*(\d+)/);
    expect(decl).not.toBeNull();
    expect(floor.threshold).toBe(Number(decl[1]));
    expect(diffLines.threshold).toBe(90);
    expect(floor.ruleNumber).toMatch(/^XPG-COV-\d{3}$/);
  });

  it('AC-652-03: --card 可渲染成短版阈值卡并含出处', () => {
    const { collectGateRules, renderGateRulesCard } = require('../gate-rules');
    const card = renderGateRulesCard(collectGateRules({ cwd: REPO }));
    expect(card).toContain('XPG-CCN-010');
    expect(card).toContain('XPG-COV-001');
    expect(card).toContain('出处:');
    expect(card.length).toBeLessThan(6000);
  });
});

/**
 * @test REQ-652 BUILD 阶段的门禁清单必须只声明当前仓库真正存在的规则
 * @intent 规则卡会被复制到任意使用者项目；在缺少 vitest.config.ts /
 *         githooks/gate-entries/ / 镜像脚本的项目里，不能凭空宣称覆盖率、
 *         Gate 5a 或镜像纪律规则存在。
 * @covers AC-652-02
 */
describe('gate-rules 覆盖率与条件规则 (#652)', () => {
  function withTempRepo(files, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-'));
    try {
      for (const [rel, content] of Object.entries(files)) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf8');
      }
      return fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('AC-652-02: 无声明阈值时 coverage.floor 退回 hook 的 80 默认值，不声明未安装的 gate5 / mirror 规则', () => {
    const { collectGateRules, renderGateRulesCard } = require('../gate-rules');
    withTempRepo({ '.principlesrc': '{"rules":{"clean-code":{"long-function":{"enabled":true,"threshold":50,"severity":"error"}}}}' }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const ids = rules.map((r) => r.id);
      const floor = rules.find((r) => r.id === 'coverage.floor');
      expect(floor.threshold).toBe(80);
      expect(floor.evidence).toContain('default 80');
      expect(ids).not.toContain('coverage.diff-lines');
      expect(ids).not.toContain('gate5.new-ts-test');
      expect(ids).not.toContain('mirror.sync');
      const card = renderGateRulesCard(rules);
      expect(card).not.toContain('sync-package-content.js');
      expect(card).not.toContain('Gate 5a');
    });
  });

  it('AC-652-02: test-profile.yaml 覆盖 diff 阈值，首个别名生效且支持引号', () => {
    const { collectGateRules } = require('../gate-rules');
    const entry = [
      'DIFF_COV_LINE_T=$(diff_coverage_threshold diff_coverage_lines 90)',
      'DIFF_COV_BRANCH_T=$(diff_coverage_threshold diff_coverage_branches 85)',
      'CRITICAL_LINE_T=$(diff_coverage_threshold diff_coverage_critical_lines 95)',
      'CRITICAL_BRANCH_T=$(diff_coverage_threshold diff_coverage_critical_branches 90)',
    ].join('\n');
    const profile = [
      'diff_coverage_lines: "75"',
      'diff_coverage_lines: 80',
      "diff_coverage_branches: '70'",
      '# diff_coverage_critical_lines: 50',
      'diff_coverage_critical_branches: 80%',
    ].join('\n');
    withTempRepo({ 'githooks/gate-entries/gate-5-entry.sh': entry, '.xp-gate/test-profile.yaml': profile }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
      expect(byId['coverage.diff-lines'].threshold).toBe(75);
      expect(byId['coverage.diff-branches'].threshold).toBe(70);
      expect(byId['coverage.critical-lines'].threshold).toBe(95);
      expect(byId['coverage.critical-branches'].threshold).toBe(90);
      expect(byId['coverage.floor'].threshold).toBe(80);
    });
  });

  it('AC-652-02: 注释中的 thresholds 引用不会冒充真实 vitest 阈值', () => {
    const { collectGateRules } = require('../gate-rules');
    const vitest = [
      '// thresholds: { lines: 10 }',
      'export default { test: { coverage: { thresholds: {',
      '  lines: 86,',
      '} } } }',
    ].join('\n');
    withTempRepo({ 'vitest.config.ts': vitest }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const floor = rules.find((r) => r.id === 'coverage.floor');
      expect(floor).toBeDefined();
      expect(floor.threshold).toBe(86);
      expect(floor.evidence).toBe('vitest.config.ts coverage.thresholds.lines');
    });
  });
});
