/**
 * @test REQ-CHECK-ALL-REPORT
 * @intent `xp-gate check --all` is a full report: every registered check runs in
 *         full mode (including execution-capable and push-only gates), no gate
 *         policy is applied, exit is 0, and `--json` emits one parseable
 *         inventory document on stdout with stable finding ids. `--exclude`
 *         removes checks explicitly and every exclusion carries a reason.
 * @covers AC-CHECKALL-04 AC-CHECKALL-05 AC-CHECKALL-06
 */
'use strict';

const checkModule = require('../check.js');
const gateRunner = require('../gate-runner.js');

const { GATE_REGISTRY } = gateRunner;
let ORIGINAL_REGISTRY;

beforeAll(() => {
  ORIGINAL_REGISTRY = { ...GATE_REGISTRY };
});
afterEach(() => {
  for (const id of Object.keys(GATE_REGISTRY)) delete GATE_REGISTRY[id];
  Object.assign(GATE_REGISTRY, ORIGINAL_REGISTRY);
  vi.restoreAllMocks();
});

function replaceRegistry(next) {
  for (const id of Object.keys(GATE_REGISTRY)) delete GATE_REGISTRY[id];
  Object.assign(GATE_REGISTRY, next);
}

function stubGate(code, extra = {}) {
  return {
    name: 'stub gate',
    description: 'test double',
    aliases: [],
    run: () => code,
    ...extra,
  };
}

async function runJson(target, opts = {}) {
  let captured = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    captured += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await checkModule.checkAllGates(target, { json: true, ...opts });
  return { code, stdout: captured, report: JSON.parse(captured) };
}

describe('REQ-CHECK-ALL-REPORT check --all inventory', () => {
  it('AC-CHECKALL-05: --json emits one parseable document with stable finding ids', async () => {
    replaceRegistry({ 2: stubGate(1), 3: stubGate(0) });
    const { code, report } = await runJson('.');
    expect(code).toBe(0);
    expect(report.schemaVersion).toBe(2);
    expect(report.scenario).toBe('all');
    expect(report.gating).toBe(false);
    expect(report.exitCode).toBe(0);
    expect(report.summary).toMatchObject({ passed: 1, failed: 1, total: 2 });
    const duplicate = report.checks.find((c) => c.check === 'duplicate-code');
    expect(duplicate).toMatchObject({ mode: 'full', gate: 'G-DUPLICATE', status: 'findings', errors: 1 });
    expect(duplicate.findings.length).toBe(1);
    const finding = duplicate.findings[0];
    expect(finding).toMatchObject({ file: '.xp-gate/result/2', severity: 'error', rule: 'gate' });
    expect(typeof finding.id).toBe('string');
    expect(finding.id).toContain('duplicate-code:.xp-gate/result/2');
    // Same input serializes to the same stable id.
    const again = await runJson('.');
    expect(again.report.checks.find((c) => c.check === 'duplicate-code').findings[0].id).toBe(finding.id);
  });

  it('AC-CHECKALL-04: execution-capable gates run in --all and statuses stay distinct', async () => {
    const vocab = require('../gate-vocabulary.js');
    const calls = [];
    replaceRegistry({
      5: stubGate(0, { run: (_target, opts) => { calls.push(opts && opts.scope); return 0; } }),
      2: stubGate(vocab.TABLE.NOT_CHECKED.exitCode),
      3: stubGate(vocab.TABLE.ERROR.exitCode),
    });
    const { code, report } = await runJson('.');
    expect(code).toBe(0);
    // G-TEST/G-COVERAGE has two checks (tests + coverage); both ran without an allow flag.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((scope) => scope === 'all')).toBe(true);
    const byStatus = Object.fromEntries(report.checks.map((c) => [c.check, c.status]));
    expect(byStatus['duplicate-code']).toBe('tool_missing');
    expect(byStatus['complexity']).toBe('error');
    expect(report.summary.notChecked).toBe(1);
    expect(report.summary.failed).toBe(1);
  });

  it('a non-zero gate exit is never downgraded to not_applicable by a stale status', async () => {
    const fs = require('fs');
    replaceRegistry({
      2: stubGate(0, {
        run: () => {
          const file = process.env.XP_GATE_STATUS_FILE;
          if (file) fs.writeFileSync(file, 'SKIP');
          return 1;
        },
      }),
    });
    const { report } = await runJson('.');
    const entry = report.checks.find((c) => c.check === 'duplicate-code');
    expect(entry.status).toBe('findings');
    expect(entry.errors).toBe(1);
    expect(report.summary.notApplicable).toBe(0);
  });

  it('gates whose full scope is none are listed as skipped, never executed', async () => {
    replaceRegistry({ UI: stubGate(0) });
    const { report } = await runJson('.');
    expect(report.checks).toEqual([]);
    expect(report.summary.total).toBe(1);
    expect(report.summary.skipped).toBe(1);
    expect(report.skipped).toEqual([
      { gate: 'UI', why: 'the full scenario does not run this gate (declared full scope: none)' },
    ]);
  });

  it('AC-CHECKALL-06: --exclude drops the named check and records why', async () => {
    replaceRegistry({ 2: stubGate(0), 3: stubGate(0) });
    const { code, report } = await runJson('.', { exclude: ['duplicate-code'] });
    expect(code).toBe(0);
    expect(report.checks.map((c) => c.check)).toEqual(['complexity']);
    expect(report.excluded).toEqual([
      { check: 'duplicate-code', gate: 'G-DUPLICATE', reason: 'excluded by --exclude' },
    ]);
  });

  it('AC-CHECKALL-06: excluding a consumed dependency also excludes its consumer with a reason', async () => {
    replaceRegistry({ 5: stubGate(0) });
    const { code, report } = await runJson('.', { exclude: ['tests'] });
    expect(code).toBe(0);
    expect(report.checks).toEqual([]);
    const reasons = Object.fromEntries(report.excluded.map((e) => [e.check, e.reason]));
    expect(reasons.tests).toBe('excluded by --exclude');
    expect(reasons.coverage).toBe('requires excluded check tests');
  });

  it('AC-CHECKALL-06: --exclude accepts G-* ids and drops dependent consumers with reasons', async () => {
    replaceRegistry({ 5: stubGate(0), 3: stubGate(0) });
    const { code, report } = await runJson('.', { exclude: ['G-TEST', 'G-CCN'] });
    expect(code).toBe(0);
    expect(report.checks).toEqual([]);
    const reasons = Object.fromEntries(report.excluded.map((e) => [e.check, e.reason]));
    expect(reasons.tests).toBe('excluded by --exclude');
    expect(reasons.coverage).toBe('requires excluded check tests');
    expect(reasons.complexity).toBe('excluded by --exclude');
  });

  it('AC-CHECKALL-06: --exclude accepts legacy numeric and alias gate tokens', async () => {
    replaceRegistry({ 2: stubGate(0), 3: stubGate(0), 5: stubGate(0) });
    for (const token of ['3', 'ccn']) {
      const { code, report } = await runJson('.', { exclude: [token] });
      expect(code).toBe(0);
      const checks = report.checks.map((c) => c.check);
      expect(checks).not.toContain('complexity');
      expect(checks).toContain('duplicate-code');
    }
    const { report: five } = await runJson('.', { exclude: ['5'] });
    const checks = five.checks.map((c) => c.check);
    expect(checks).not.toContain('tests');
    expect(checks).not.toContain('coverage');
    expect(checks).toContain('duplicate-code');
  });

  it('AC-CHECKALL-06: excluding a canonical gate id does not expand to sibling gates in the same row', async () => {
    replaceRegistry({ 5: stubGate(0) });
    for (const token of ['G-COVERAGE', 'g-coverage']) {
      const { report } = await runJson('.', { exclude: [token] });
      expect(report.checks.map((c) => c.check)).toEqual(['tests']);
      expect(report.excluded).toContainEqual({
        check: 'coverage', gate: 'G-COVERAGE', reason: 'excluded by --exclude',
      });
    }
    for (const token of ['G-TEST', 'g-test']) {
      const { report } = await runJson('.', { exclude: [token] });
      expect(report.checks).toEqual([]);
      const coverage = report.excluded.find((e) => e.check === 'coverage');
      expect(coverage.reason).toBe('requires excluded check tests');
    }
  });

  it('AC-CHECKALL-06: an unknown --exclude entry fails loudly with exit 1', async () => {
    replaceRegistry({ 2: stubGate(0) });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await checkModule.checkAllGates('.', { exclude: ['not-a-check'] });
    expect(code).toBe(1);
  });

  it('AC-CHECKALL-05: parseCheckArgs reads --json and --exclude in both shapes', () => {
    expect(checkModule.parseCheckArgs(['--all', '--json'])).toMatchObject({ all: true, json: true });
    expect(checkModule.parseCheckArgs(['--all', '--exclude', 'tests, coverage'])).toMatchObject({
      exclude: ['tests', 'coverage'],
    });
    expect(checkModule.parseCheckArgs(['--all', '--exclude=eslint']).exclude).toEqual(['eslint']);
  });

  it('policy mode: check --all runs checks with raw policy mode and restores the env', async () => {
    const previous = process.env.XP_GATE_POLICY_MODE;
    let seen = null;
    process.env.XP_GATE_POLICY_MODE = 'on';
    replaceRegistry({
      2: stubGate(0, { run: () => { seen = process.env.XP_GATE_POLICY_MODE; return 0; } }),
    });
    await runJson('.');
    expect(seen).toBe('off');
    expect(process.env.XP_GATE_POLICY_MODE).toBe('on');
    if (previous === undefined) delete process.env.XP_GATE_POLICY_MODE;
    else process.env.XP_GATE_POLICY_MODE = previous;
  });

  it('a stale findings file cannot mask a non-warning/failure gate exit', async () => {
    replaceRegistry({
      2: stubGate(99, {
        run: () => {
          const file = process.env.XP_GATE_FINDINGS_FILE;
          if (file) require('node:fs').writeFileSync(file, JSON.stringify([
            { file: 'stale.js', severity: 'warning', message: 'stale finding' },
          ]));
          return 99;
        },
      }),
    });
    const { report } = await runJson('.');
    const entry = report.checks.find((c) => c.check === 'duplicate-code');
    expect(entry.status).toBe('error');
    expect(entry.detail).toContain('99');
    expect(report.complete).toBe(false);
    expect(report.incompleteChecks).toContainEqual({ check: 'duplicate-code', status: 'error' });
  });
});
