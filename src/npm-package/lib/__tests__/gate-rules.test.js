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
const { execFileSync } = require('node:child_process');
const { collectGateRules } = require('../gate-rules');

const REPO = path.join(__dirname, '..', '..', '..', '..');

describe('BUILD 阶段门禁清单 (#652)', () => {
  it('AC-652-01: 从 .principlesrc 读出真实阈值，不是写死的数字', () => {
    const rules = collectGateRules({ cwd: REPO });
    const longFn = rules.find((r) => r.id === 'clean-code.long-function');
    const nesting = rules.find((r) => r.id === 'clean-code.deep-nesting');
    expect(longFn.severity).toBe('block');
    expect(nesting.severity).toBe('block');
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

  it('AC-652-03: --card 等价物渲染为含阈值与出处的短版卡', () => {
    const { renderGateRulesCard } = require('../gate-rules');
    const card = renderGateRulesCard(collectGateRules({ cwd: REPO }));
    expect(card).toContain('XPG-CCN-010');
    expect(card).toContain('clean-code.long-function');
    expect(card).toContain('出处:');
    expect(Buffer.byteLength(card, 'utf8')).toBeLessThan(8000);
    const srp = collectGateRules({ cwd: REPO }).find((r) => r.id === 'solid.srp');
    expect(srp.threshold).toBe(15);
  });

  it('AC-652-03: CLI --card 走分发路径，且 --card 与 --json 互斥', () => {
    const cli = path.join(__dirname, '..', '..', 'bin', 'xp-gate.js');
    const out = execFileSync(process.execPath, [cli, 'gate-rules', '--card'], { cwd: REPO, encoding: 'utf8' });
    expect(out).toContain('XPG-CCN-010');
    expect(out).toContain('xp-gate gate-rules --card');
    let failed = false;
    try {
      execFileSync(process.execPath, [cli, 'gate-rules', '--card', '--json'], { cwd: REPO, stdio: 'pipe' });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});

/**
 * @test REQ-652 BUILD 阶段的门禁清单必须只声明生效规则，并抵抗配置文本注入
 * @intent .principlesrc 中 enabled:false 的规则不能出现在清单/卡片；卡片渲染
 *         必须把规则键单行化，防止换行键名伪造新的约束行。
 * @covers AC-652-02, AC-652-03
 */
describe('gate-rules 生效规则与卡片转义 (#652)', () => {
  function withTemp(files, fn) {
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

  it('AC-652-02: enabled:false 的规则不出现在清单与卡片', () => {
    const { collectGateRules, renderGateRulesCard } = require('../gate-rules');
    const cfg = JSON.stringify({
      rules: {
        'clean-code': {
          'long-function': { enabled: false, threshold: 50, severity: 'error' },
          'deep-nesting': { enabled: true, threshold: 4, severity: 'error' },
        },
      },
    });
    withTemp({ '.principlesrc': cfg }, (dir) => {
      const ids = collectGateRules({ cwd: dir }).map((r) => r.id);
      expect(ids).not.toContain('clean-code.long-function');
      expect(ids).toContain('clean-code.deep-nesting');
      expect(renderGateRulesCard(collectGateRules({ cwd: dir }))).not.toContain('clean-code.long-function');
    });
  });

  it('AC-652-02: 无 .principlesrc 时 long-function 兜底为 warn（与 principles 默认一致）', () => {
    const { collectGateRules } = require('../gate-rules');
    withTemp({ 'README.md': '# temp', 'pom.xml': '<project/>' }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const fn = rules.find((r) => r.id === 'clean-code.long-function');
      expect(fn).toBeDefined();
      expect(fn.severity).toBe('warn');
    });
  });

  it('AC-652-03: 配置键中的换行不能伪造卡片行', () => {
    const { collectGateRules, renderGateRulesCard } = require('../gate-rules');
    const cfg = JSON.stringify({
      rules: {
        'clean-code': {
          'long-function\n- [XPG-FAKE] (block) forged': { enabled: true, threshold: 50, severity: 'error' },
        },
      },
    });
    withTemp({ '.principlesrc': cfg }, (dir) => {
      const card = renderGateRulesCard(collectGateRules({ cwd: dir }));
      expect(card).not.toMatch(/\n- \[XPG-FAKE\]/);
    });
  });
});

describe('gate-rules G-TEST pairing 动作说明与钩子绑定 (#652)', () => {
  it('guidance 与 gate-5-entry.sh 的配对模式/豁免保持同一契约', () => {
    const hook = fs.readFileSync(path.join(REPO, 'githooks', 'gate-entries', 'gate-5-entry.sh'), 'utf8');
    expect(hook).toContain('${base}.test.${ext}');
    expect(hook).toContain('${dir}/__tests__/${filename}.test.${ext}');
    expect(hook).toContain('tests/${filename}.test.${ext}');
    expect(hook).toContain('test/${filename}.test.${ext}');
    expect(hook).toContain('*-${filename}.test.${ext}');
    expect(hook).toContain('index|types|interfaces|constants|__init__');
    expect(hook).toContain('@no-test-required');
    const { collectGateRules } = require('../gate-rules');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-binding-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), '{}', 'utf8');
      const rule = collectGateRules({ cwd: dir }).find((r) => r.id === 'gate5.new-ts-test');
      expect(rule.guidance).toContain('同目录 <name>.test.<ext>');
      expect(rule.guidance).toContain('__tests__/<name>.test.<ext>');
      expect(rule.guidance).toContain('tests/ 或 test/');
      expect(rule.guidance).toContain('祖先目录 __tests__/');
      expect(rule.guidance).toContain('index/types/interfaces/constants/__init__');
      expect(rule.guidance).toContain('@no-test-required');
      expect(rule.guidance).toContain('*-<name>.test.<ext>');
      const tsStart = hook.indexOf('# Check common test file patterns for TypeScript');
      const blockStart = hook.indexOf('patterns=(', tsStart);
      const patternsBlock = hook.slice(blockStart, hook.indexOf('\n      )', blockStart));
      const patterns = patternsBlock.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => {
        const match = /"([^"]+)"/.exec(line);
        return match ? match[1] : null;
      }).filter(Boolean);
      expect(patterns.length).toBeGreaterThanOrEqual(8);
      const guidanceMap = {
        '${base}.test.${ext}': '同目录 <name>.test.<ext>',
        '${base}.spec.${ext}': '<name>.spec.<ext>',
        '${dir}/__tests__/${filename}.test.${ext}': '__tests__/<name>.test.<ext>',
        '${dir}/__tests__/${filename}.spec.${ext}': '__tests__/<name>.test.<ext> 或 .spec.<ext>',
        'tests/${filename}.test.${ext}': 'tests/ 或 test/',
        'tests/${filename}.spec.${ext}': 'tests/ 或 test/',
        'test/${filename}.test.${ext}': 'tests/ 或 test/',
        'test/${filename}.spec.${ext}': 'tests/ 或 test/',
      };
      for (const pattern of patterns) {
        expect(guidanceMap[pattern], pattern).toBeDefined();
        expect(rule.guidance).toContain(guidanceMap[pattern]);
      }
      fs.writeFileSync(path.join(dir, 'specification.yaml'), 'requirements: []\n', 'utf8');
      const withSpec = collectGateRules({ cwd: dir }).find((r) => r.id === 'test.required-annotations');
      expect(withSpec).toBeDefined();
      expect(withSpec.guidance).toContain('@test REQ-XXX');
      expect(withSpec.guidance).toContain('req-ids.json');
      expect(withSpec.guidance).toContain('BLOCK');
      expect(withSpec.guidance).toContain('非阻断');
      const gate5c = fs.readFileSync(path.join(REPO, 'githooks', 'lib', 'gate-5c-alignment.sh'), 'utf8');
      expect(gate5c).toContain('@test[[:space:]]+REQ-');
      expect(gate5c).toContain('specification.yaml');
      expect(gate5c).toContain('commit BLOCKED');
      expect(gate5c).toContain('This is non-blocking');
      expect(gate5c).toContain('GATE_5C_STATUS="BLOCK"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gate-rules G-TEST pairing 动作说明 (#652)', () => {
  it('卡片把 gate5.new-ts-test 渲染成可执行要求', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-guidance-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), '{}', 'utf8');
      const rules = collectGateRules({ cwd: dir });
      const rule = rules.find((r) => r.id === 'gate5.new-ts-test');
      expect(rule).toBeDefined();
      expect(rule.guidance).toContain('必须配同名测试');
      const { renderGateRulesCard } = require('../gate-rules');
      const card = renderGateRulesCard(rules);
      expect(card).toContain('新增生产 .ts/.tsx 文件必须配同名测试');
      expect(card).toContain('↳ 必须:');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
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
    // Newly catalogued defaults are pinned too (insertion order cannot renumber them).
    const { RULE_NUMBERS } = require('../gate-rules');
    expect(RULE_NUMBERS['arch.controller']).toBe('XPG-ARCH-012');
    expect(RULE_NUMBERS['clean-code.many-exports']).toBe('XPG-CC-011');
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
    expect(Object.keys(RULE_NUMBERS).length).toBe(44);
    expect(() => validateRuleNumbers(RULE_NUMBERS)).not.toThrow();
    const numbers = Object.values(RULE_NUMBERS);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const n of numbers) {
      const suffix = Number(n.slice(n.lastIndexOf('-') + 1));
      expect(suffix).toBeGreaterThanOrEqual(1);
      expect(suffix).toBeLessThanOrEqual(99);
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
    expect(() => validateRuleNumbers({ 'x.y': 'XPG-CC-000' })).toThrow(/outside/);
    expect(() => validateRuleNumbers({ 'x.y': 'XPG-CC-100' })).toThrow(/outside/);
  });
});


/**
 * @test REQ-652 BUILD 阶段的门禁清单必须覆盖覆盖率、G-TEST pairing/5c 与镜像规则，并与内置默认对齐
 * @intent 规则清单必须从 code/config 真相源派生：principles 默认值与 config.ts 一致，
 *         coverage 阈值镜像钩子的解析优先级，G-TEST pairing/5c 只在钩子真正启用时声明。
 * @covers AC-652-02, AC-652-03
 */
describe('gate-rules 扩展规则与默认对齐 (#652)', () => {
  function withTemp(files, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-ext-'));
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

  it('AC-652-02: 无 .principlesrc 时内置默认与 config.ts getDefaultConfig 一致（含 arch/many-exports）', async () => {
    const { getDefaultConfig } = await import('../../../principles/config.ts');
    const defaults = getDefaultConfig();
    withTemp({ 'README.md': '# temp', 'pom.xml': '<project/>' }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const map = new Map(rules.map((r) => [r.id, r]));
      const expectedIds = new Set();
      for (const [group, groupRules] of Object.entries(defaults.rules)) {
        for (const [name, cfg] of Object.entries(groupRules)) {
          if (cfg.enabled === false) continue;
          const id = `${group}.${name}`;
          expectedIds.add(id);
          const got = map.get(id);
          expect(got, id).toBeDefined();
          const expectedSev = cfg.severity === 'error' ? 'block' : cfg.severity === 'warning' ? 'warn' : cfg.severity;
          expect(got.severity).toBe(expectedSev);
          const expectedThreshold = typeof cfg.threshold === 'number'
            ? cfg.threshold
            : (typeof cfg.methodThreshold === 'number' ? cfg.methodThreshold : null);
          expect(got.threshold).toBe(expectedThreshold);
        }
      }
      // Bidirectional: no extra or stale principles ids beyond config.ts defaults.
      const actualIds = rules.filter((r) => r.source === 'principles').map((r) => r.id);
      expect(new Set(actualIds)).toEqual(expectedIds);
    });
  });

  it('AC-652-02: 非法 severity 保留默认严重度', () => {
    const cfg = JSON.stringify({ rules: { 'clean-code': { 'long-function': { severity: 'Error', threshold: 50 } } } });
    withTemp({ '.principlesrc': cfg }, (dir) => {
      const rule = collectGateRules({ cwd: dir }).find((r) => r.id === 'clean-code.long-function');
      expect(rule.severity).toBe('warn');
      expect(rule.threshold).toBe(50);
      expect(rule.evidence).toContain('.principlesrc');
    });
  });

  it('AC-652-02: 有 manifest 与测试时从 vitest 读取覆盖率地板（86）', () => {
    const vitest = [
      'export default { test: { coverage: { thresholds: {',
      '  lines: 86,',
      '} } } }',
    ].join('\n');
    withTemp({
      'package.json': '{}',
      'vitest.config.ts': vitest,
      'tests/sample.test.js': 'test("x", () => {});',
    }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const floor = rules.find((r) => r.id === 'coverage.floor');
      expect(floor.threshold).toBe(86);
      expect(floor.evidence).toBe('vitest.config.ts coverage.thresholds.lines');
      const diffLines = rules.find((r) => r.id === 'coverage.diff-lines');
      expect(diffLines.threshold).toBe(90);
    });
  });

  it('AC-652-02: test-profile.yaml 首个别名生效、引号可读、非法值回落钩子默认', () => {
    const profile = [
      'diff_coverage_lines: "75"',
      'diff_coverage_lines: 80',
      "diff_coverage_branches: '70'",
      'diff_coverage_critical_lines: 95 # comment',
      'diff_coverage_critical_branches: 80%',
    ].join('\n');
    withTemp({
      'package.json': '{}',
      'tests/sample.test.js': 'test("x", () => {});',
      '.xp-gate/test-profile.yaml': profile,
    }, (dir) => {
      const rules = collectGateRules({ cwd: dir });
      const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
      expect(byId['coverage.diff-lines'].threshold).toBe(75);
      expect(byId['coverage.diff-branches'].threshold).toBe(70);
      // 行内注释让 shell 的清理结果含非 [0-9.] 字符 -> 回落调用默认 95
      expect(byId['coverage.critical-lines'].threshold).toBe(95);
      expect(byId['coverage.critical-branches'].threshold).toBe(90);
      expect(byId['coverage.critical-branches'].evidence).toContain('ignored by hook');
    });
  });

  it('AC-652-02: pyproject fail_under 非整数按钩子回落 80，整数照读', () => {
    withTemp({
      'pyproject.toml': '[tool.coverage.report]\nfail_under = 85.5\n',
      'tests/test_a.py': 'def test_a(): pass\n',
    }, (dir) => {
      const floor = collectGateRules({ cwd: dir }).find((r) => r.id === 'coverage.floor');
      expect(floor.threshold).toBe(80);
      expect(floor.evidence).toContain('default 80');
    });
    withTemp({
      'pyproject.toml': '[tool.coverage.report]\nfail_under = 82\n',
      'tests/test_a.py': 'def test_a(): pass\n',
    }, (dir) => {
      const floor = collectGateRules({ cwd: dir }).find((r) => r.id === 'coverage.floor');
      expect(floor.threshold).toBe(82);
      expect(floor.evidence).toContain('pyproject.toml');
    });
  });

  it('AC-652-02: 无覆盖率/Node/规格信号时不声明 coverage/gate5，有信号时来自 hook 源码', () => {
    withTemp({ '.principlesrc': '{}' }, (dir) => {
      const ids = collectGateRules({ cwd: dir }).map((r) => r.id);
      expect(ids).not.toContain('coverage.floor');
      expect(ids).not.toContain('coverage.diff-lines');
      expect(ids).not.toContain('gate5.new-ts-test');
      expect(ids).not.toContain('test.required-annotations');
      expect(ids).not.toContain('mirror.sync');
    });
    withTemp({
      'package.json': '{}',
      'tests/sample.test.js': 'test("x", () => {});',
      'specification.yaml': 'specification:\n  requirements: []\n',
    }, (dir) => {
      const byId = Object.fromEntries(collectGateRules({ cwd: dir }).map((r) => [r.id, r]));
      expect(byId['coverage.floor'].threshold).toBe(80);
      expect(byId['coverage.floor'].evidence).toContain('default 80');
      expect(byId['coverage.floor'].evidence).toContain('xp-gate package hooks');
      expect(byId['coverage.diff-lines'].threshold).toBe(90);
      expect(byId['gate5.new-ts-test']).toBeDefined();
      expect(byId['test.required-annotations']).toBeDefined();
      expect(byId['mirror.sync']).toBeUndefined();
    });
  });

  it('AC-652-02: 本仓库声明 mirror.sync，且 hook 规则出处指向项目 githooks/', () => {
    const rules = collectGateRules({ cwd: REPO });
    const mirror = rules.find((r) => r.id === 'mirror.sync');
    expect(mirror).toBeDefined();
    expect(rules.find((r) => r.id === 'coverage.diff-lines').evidence).toContain('githooks/gate-entries/gate-5-entry.sh');
  });
});


/**
 * @test REQ-652 principles 配置解析与 config.ts 同源语义
 * @intent .principlesrc 从 git toplevel 解析（与 config.ts 一致）；存在但不可解析时报错而非静默回落默认值。
 * @covers AC-652-01, AC-652-02
 */
describe('gate-rules principles 配置解析 (#652)', () => {
  function withTemp(files, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-cfg-'));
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

  it('AC-652-01: 从子目录运行时读取 git toplevel 的 .principlesrc', () => {
    const cfg = JSON.stringify({ rules: { 'clean-code': { 'long-function': { severity: 'error', threshold: 61 } } } });
    withTemp({ '.principlesrc': cfg, 'sub/dir/.keep': '' }, (dir) => {
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
      const rule = collectGateRules({ cwd: path.join(dir, 'sub', 'dir') }).find((r) => r.id === 'clean-code.long-function');
      expect(rule.severity).toBe('block');
      expect(rule.threshold).toBe(61);
      expect(rule.evidence).toContain('.principlesrc');
    });
  });

  it('AC-652-01: 存在但不可解析的 .principlesrc 明确报错', () => {
    withTemp({ '.principlesrc': '{broken' }, (dir) => {
      expect(() => collectGateRules({ cwd: dir })).toThrow(/cannot use the config/);
    });
  });
});


/**
 * @test REQ-652 默认规则表必须由独立校验守护
 * @intent default-rules.json 是 principles 引擎与 gate-rules 的共同真相源；校验器
 *         必须拒绝非法 severity/阈值/键形状，而不是静默接受（否则默认值可被拼错）。
 * @covers AC-652-01, AC-652-02
 */
describe('default-rules.json 独立校验 (#652)', () => {
  it('severity 词表、阈值类型与组形状受独立断言守护', async () => {
    const { validateDefaultRules } = await import('../../../principles/config.ts');
    const raw = JSON.parse(fs.readFileSync(path.join(REPO, 'src', 'principles', 'default-rules.json'), 'utf8'));
    expect(() => validateDefaultRules(raw)).not.toThrow();
    for (const group of ['clean-code', 'solid', 'arch']) {
      expect(Object.keys(raw[group]).length).toBeGreaterThan(0);
      for (const rule of Object.values(raw[group])) {
        expect(['error', 'warning', 'info']).toContain(rule.severity);
        expect(typeof rule.enabled).toBe('boolean');
        for (const key of ['threshold', 'methodThreshold']) {
          if (rule[key] !== undefined) expect(typeof rule[key]).toBe('number');
        }
      }
    }
    const badSeverity = { ...raw, arch: { ...raw.arch, controller: { ...raw.arch.controller, severity: 'Error' } } };
    expect(() => validateDefaultRules(badSeverity)).toThrow(/severity/);
    const badThreshold = {
      ...raw,
      'clean-code': { ...raw['clean-code'], 'long-function': { ...raw['clean-code']['long-function'], threshold: '50' } },
    };
    expect(() => validateDefaultRules(badThreshold)).toThrow(/threshold/);
  });
});


/**
 * @test REQ-652 coverage 地板必须与 pre-commit 的 shell 解析器交叉一致
 * @intent gate-rules 在 JS 侧复刻了 _resolve_coverage_threshold 的优先级链；用真实
 *         githooks/pre-commit 函数在相同 fixture 上取值，与 collectGateRules 比较，
 *         防止两边阈值漂移（仅 POSIX；Windows 无 bash 时跳过）。
 * @covers AC-652-02
 */
describe('coverage.floor 与 pre-commit shell 解析交叉校验 (#652)', () => {
  function withTemp(files, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-cov-'));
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

  function shellFloor(dir) {
    const hook = fs.readFileSync(path.join(REPO, 'githooks', 'pre-commit'), 'utf8');
    const match = hook.match(/_resolve_coverage_threshold\(\) \{[\s\S]*?\n\}/);
    if (!match) throw new Error('_resolve_coverage_threshold not found in pre-commit');
    return execFileSync('bash', ['-c', `${match[0]}\n_resolve_coverage_threshold`], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  it('pyproject / .coveragerc / vitest / default 四类 fixture 与 shell 解析一致', () => {
    if (process.platform === 'win32') return;
    const fixtures = [
      { 'pyproject.toml': '[tool.coverage.report]\nfail_under = 82\n', 'tests/test_a.py': 'def test_a(): pass\n' },
      { '.coveragerc': '[report]\nfail_under = 70\n', 'tests/test_a.py': 'def test_a(): pass\n' },
      { 'package.json': '{}', 'vitest.config.ts': 'export default { test: { coverage: { thresholds: {\n  lines: 88,\n} } } }\n', 'tests/a.test.js': 'test("x", () => {});' },
      { 'package.json': '{}', 'tests/a.test.js': 'test("x", () => {});' },
    ];
    for (const files of fixtures) {
      withTemp(files, (dir) => {
        const floor = collectGateRules({ cwd: dir }).find((r) => r.id === 'coverage.floor');
        expect(floor).toBeDefined();
        expect(floor.threshold).toBe(Number(shellFloor(dir)));
      });
    }
  });
});


/**
 * @test REQ-652 配置非法值与根目录 pytest 布局的回归守护
 * @intent 非法 .principlesrc 值不得让标准出处声称配置已生效；git 仓库根目录
 *         test_*.py 必须被识别为测试信号以声明 coverage.diff-* 规则。
 * @covers AC-652-02
 */
describe('gate-rules 配置值与测试信号边界 (#652)', () => {
  function withTemp(files, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rules-edge-'));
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

  it('非法 severity-only 配置不被标为 .principlesrc 已合并', () => {
    const cfg = JSON.stringify({ rules: { 'clean-code': { 'long-function': { severity: 'Error' } } } });
    withTemp({ '.principlesrc': cfg }, (dir) => {
      const rule = collectGateRules({ cwd: dir }).find((r) => r.id === 'clean-code.long-function');
      expect(rule.severity).toBe('warn');
      expect(rule.evidence).not.toContain('.principlesrc');
      expect(rule.evidence).toContain('built-in default');
    });
  });

  it('根目录 test_*.py 触发 coverage 规则声明', () => {
    withTemp({ 'package.json': '{}', 'test_parse.py': 'def test_x():\n    pass\n' }, (dir) => {
      const ids = collectGateRules({ cwd: dir }).map((r) => r.id);
      expect(ids).toContain('coverage.diff-lines');
      expect(ids).toContain('coverage.floor');
    });
  });
});
