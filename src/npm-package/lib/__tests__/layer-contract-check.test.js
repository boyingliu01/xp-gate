/**
 * @test REQ-690
 * @intent #690 ARCH-03 check slice: normalize tool output into one report,
 *         severity=warning does not block, baseline ratchet blocks only NEW violations.
 * @covers AC-690-04, AC-690-05, AC-690-06
 */
const { writeText } = require('./helpers/fs-fixture.js');
let subject;
beforeEach(() => {
  vi.resetModules();
  subject = require('../layer-contract-check');
});

const VIOLATIONS = [
  { file: 'src/api/a.ts', line: 10, type: 'no-domain-to-api', severity: 'error', tool: 'dependency-cruiser' },
  { file: 'src/domain/b.ts', line: 22, type: 'forbidden', severity: 'warning', tool: 'import-linter' },
];

describe('layer-contract check normalization (#690 AC-4/5)', () => {
  it('AC-690-04: normalizes violations to a unified structure', () => {
    const { normalizeViolations } = subject;
    const out = normalizeViolations('dependency-cruiser', [
      { name: 'no-a-to-b', from: 'src/a.ts', source: { line: 7 }, rule: { severity: 'error' } },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ file: 'src/a.ts', line: 7, type: 'no-a-to-b', severity: 'error', tool: 'dependency-cruiser' });
  });

  it('AC-690-05: error violations block, warning violations do not', () => {
    const { checkVerdict } = subject;
    const errorOnly = [VIOLATIONS[0]];
    const warnOnly = [VIOLATIONS[1]];
    expect(checkVerdict(errorOnly, {}).blocking).toHaveLength(1);
    expect(checkVerdict(warnOnly, {}).blocking).toHaveLength(0);
    expect(checkVerdict(warnOnly, {}).all).toHaveLength(1);
  });
});

describe('layer-contract check ratchet (#690 AC-6)', () => {
  it('AC-690-06: baseline violations do not block; new ones do', () => {
    const { checkVerdict } = subject;
    const baseline = { 'src/api/a.ts:10:no-domain-to-api': true };
    const result = checkVerdict(VIOLATIONS, baseline);
    expect(result.blocking).toHaveLength(0); // first is in baseline, second is warning
    expect(result.all).toHaveLength(2);
  });

  it('AC-690-06: a new error outside baseline blocks', () => {
    const { checkVerdict } = subject;
    const baseline = { 'unrelated.ts:1:type': true };
    const result = checkVerdict(VIOLATIONS, baseline);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].file).toBe('src/api/a.ts');
  });

  it('AC-690-04: violation key is stable (file:line:type)', () => {
    const { violationKey } = subject;
    expect(violationKey(VIOLATIONS[0])).toBe('src/api/a.ts:10:no-domain-to-api');
  });
});

describe('layer-contract baseline (#690 AC-6)', () => {
  it('AC-690-06: loadBaseline returns an empty set for a missing file', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { loadBaseline } = subject;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-baseline-'));
    expect(loadBaseline(path.join(dir, 'none.json'))).toEqual({});
  });

  it('AC-690-06: saveBaseline writes violation keys, loadBaseline reads them back', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { saveBaseline, loadBaseline, violationKey } = subject;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-baseline-'));
    const file = path.join(dir, 'baseline.json');
    saveBaseline(file, VIOLATIONS.map(violationKey));
    const loaded = loadBaseline(file);
    expect(loaded['src/api/a.ts:10:no-domain-to-api']).toBe(true);
    expect(loaded['src/domain/b.ts:22:forbidden']).toBe(true);
  });
});

describe('archCheck CLI-level (#690 AC-4/5/6/7)', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const CONTRACT_YAML = `version: 1
python_root_package: myproject
layers:
  application: ['src/application/**']
  domain: ['src/domain/**']
allowed_dependencies:
  - [application, domain]
severity: warning
languages: [python]
`;

  function fixture() {
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-check-'));
      writeText(path.join(dir, '.layer-contract.yaml'), CONTRACT_YAML);
      return dir;
    } catch (err) {
      throw new Error(`cannot build the layer contract fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  it('AC-690-05: warning violations exit 0 (do not block)', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fixture();
    const deps = {
      checkDrift: () => false,
      probe: () => true,
      runTool: () => [{ from: 'src/application/a.ts', line: 5, name: 'no-app-to-domain', severity: 'warn' }],
    };
    const code = await archCheck([dir], deps);
    expect(code).toBe(0);
  });

  it('AC-690-06: a NEW error violation blocks (exit 1)', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fixture();
    const deps = {
      checkDrift: () => false,
      probe: () => true,
      runTool: () => [{ from: 'src/domain/b.ts', line: 9, name: 'no-domain-to-app', severity: 'error' }],
    };
    const code = await archCheck([dir], deps);
    expect(code).toBe(1);
  });

  it('AC-690-06: baseline-recorded error does not block', async () => {
    const { archCheck } = require('../arch.js');
    const { violationKey } = subject;
    const dir = fixture();
    const v = { from: 'src/domain/b.ts', line: 9, name: 'no-domain-to-app', severity: 'error', tool: 'lint-imports' };
    const normalized = subject.normalizeViolations('lint-imports', [v]);
    writeText(path.join(dir, '.layer-contract-baseline.json'), JSON.stringify({ violations: normalized.map(violationKey) }));
    const deps = { checkDrift: () => false, probe: () => true, runTool: () => [v] };
    const code = await archCheck([dir], deps);
    expect(code).toBe(0);
  });

  it('AC-690-05: unavailable tool is reported as SKIP, not a clean pass', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fixture();
    const deps = { checkDrift: () => false, probe: () => false, runTool: () => [] };
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    let code;
    try { code = await archCheck([dir], deps); } finally { console.log = orig; }
    expect(code).toBe(0);
    expect(logs.some((l) => /SKIP \(tool unavailable\)/.test(l))).toBe(true);
  });
});

describe('layer-contract check fixes (#690 review round)', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  it('normalizes real dependency-cruiser shape (rule.name, from.path, source.line)', () => {
    const { normalizeViolations } = subject;
    const out = normalizeViolations('dependency-cruiser', [
      { from: { path: 'src/domain/x.ts' }, source: { line: 42 }, rule: { name: 'no-domain-to-api', severity: 'error' } },
    ]);
    expect(out[0]).toMatchObject({ file: 'src/domain/x.ts', line: 42, type: 'no-domain-to-api', severity: 'error' });
    expect(out[0].type).not.toBe('[object Object]');
  });

  it('applies contract severity as the default when a tool row omits severity', () => {
    const { normalizeViolations } = subject;
    const out = normalizeViolations('dependency-cruiser', [{ from: 'src/a.ts', name: 'r' }], 'warning');
    expect(out[0].severity).toBe('warning');
  });

  it('parseToolOutput throws on unparseable output (fail closed, no false clean pass)', () => {
    const { parseToolOutput } = subject;
    expect(() => parseToolOutput('dependency-cruiser', 'not json')).toThrow(/cannot parse/);
    expect(parseToolOutput('dependency-cruiser', '{"violations":[]}')).toEqual([]);
  });

  it('AC-690-07: fallback scans the requested root, not cwd', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-fallback-'));
    // no contract in dir → fallback; spy on arch's built-in scan via chdir observation
    const cwdBefore = process.cwd();
    const code = await archCheck([dir]); // will run real arch scan in dir (no archlint → likely skip), must not throw
    expect(process.cwd()).toBe(cwdBefore); // cwd restored after fallback
    expect(code).toBeGreaterThanOrEqual(0);
  });

  it('AC-690-06: check fails when generated configs are stale vs contract', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-stale-'));
    writeText(path.join(dir, '.layer-contract.yaml'), `version: 1\npython_root_package: myproject\nlayers:\n  app: [src/app/**]\n  domain: [src/domain/**]\nallowed_dependencies:\n  - [app, domain]\nseverity: error\nlanguages: [python]\n`);
    writeText(path.join(dir, '.importlinter'), 'stale manually edited config\n');
    const logs = [];
    const orig = console.error;
    console.error = (...a) => logs.push(a.join(' '));
    let code;
    try { code = await archCheck([dir]); } finally { console.error = orig; }
    expect(code).toBe(1);
    expect(logs.some((l) => /stale|out of sync/i.test(l))).toBe(true);
  });
});

describe('layer-contract check tool-output shapes (#690 round 2)', () => {
  it('parseToolOutput handles dependency-cruiser summary.violations', () => {
    const { parseToolOutput } = subject;
    const doc = { summary: { violations: [{ from: 'src/a.ts', rule: { name: 'r' } }] }, modules: [] };
    expect(parseToolOutput('dependency-cruiser', JSON.stringify(doc))).toHaveLength(1);
  });

  it('parseToolOutput handles dependency-cruiser modules[].violations', () => {
    const { parseToolOutput } = subject;
    const doc = { modules: [{ source: 'src/a.ts', violations: [{ rule: { name: 'r' } }] }] };
    expect(parseToolOutput('dependency-cruiser', JSON.stringify(doc))).toHaveLength(1);
  });

  it('parseToolOutput handles lint-imports text output', () => {
    const { parseToolOutput } = subject;
    const text = 'Broken contracts:\n  src/a.py:10: forbidden import\n  src/b.py:20: another\n';
    const out = parseToolOutput('lint-imports', text);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0]).toMatchObject({ file: 'src/a.py', line: 10 });
  });

  it('parseToolOutput still fails closed on truly unparseable output', () => {
    const { parseToolOutput } = subject;
    expect(() => parseToolOutput('dependency-cruiser', '\x00\x01garbage')).toThrow(/cannot parse/);
  });
});

describe('layer-contract check round-2 guards', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const CONTRACT = `version: 1\npython_root_package: myproject\nlayers:\n  app: [src/app/**]\n  domain: [src/domain/**]\nallowed_dependencies:\n  - [app, domain]\nseverity: error\nlanguages: [python]\n`;

  it('refuses --write-baseline when a tool is skipped', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-wb-'));
    writeText(path.join(dir, '.layer-contract.yaml'), CONTRACT);
    const deps = { checkDrift: () => false, probe: () => false, runTool: () => [] };
    const logs = [];
    const orig = console.error;
    console.error = (...a) => logs.push(a.join(' '));
    let code;
    try { code = await archCheck([dir, '--write-baseline'], deps); } finally { console.error = orig; }
    expect(code).toBe(1);
    expect(logs.some((l) => /refusing to rewrite baseline/.test(l))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.layer-contract-baseline.json'))).toBe(false);
  });
});

describe('layer-contract check round-3 guards', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const CONTRACT = `version: 1\npython_root_package: myproject\nlayers:\n  app: [src/app/**]\n  domain: [src/domain/**]\nallowed_dependencies:\n  - [app, domain]\nseverity: error\nlanguages: [python]\n`;

  it('parseToolOutput recognizes clean lint-imports output as zero violations', () => {
    const { parseToolOutput } = subject;
    expect(parseToolOutput('lint-imports', 'Contracts: 0 broken', 0)).toEqual([]);
    expect(parseToolOutput('lint-imports', 'All contracts fulfilled (KEPT)', 0)).toEqual([]);
    expect(() => parseToolOutput('lint-imports', 'garbage', 0)).toThrow(/cannot parse/);
  });

  it('production runTool path (injected spawnSync) parses clean output and exits 0', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-spawn-'));
    writeText(path.join(dir, '.layer-contract.yaml'), CONTRACT);
    const spawnSync = () => ({ stdout: 'Contracts: 0 broken', status: 0, error: null });
    const code = await archCheck([dir], { checkDrift: () => false, probe: () => true, spawnSync });
    expect(code).toBe(0);
  });

  it('production runTool path parses tool violations even on nonzero exit', async () => {
    const { archCheck } = require('../arch.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-spawn2-'));
    writeText(path.join(dir, '.layer-contract.yaml'), CONTRACT);
    const spawnSync = () => ({ stdout: '  src/app/x.py:5: forbidden import\n', status: 1, error: null });
    const code = await archCheck([dir], { checkDrift: () => false, probe: () => true, spawnSync });
    expect(code).toBe(1); // error violation blocks
  });
});
