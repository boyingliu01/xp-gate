/**
 * @test REQ-CHECK-GATE-POLICY
 * @intent Gate policy is the verdict layer: it must distinguish errors from
 *         warnings, apply blocking/warn/report consistently, compare Boy Scout
 *         warnings per check (new baseline schema) or gate-aggregate (legacy
 *         flat baseline) on changed files only, and treat a missing baseline,
 *         missing changed-file context or missing threshold metric as a policy
 *         error rather than a pass. `check --all` applies no policy at all.
 * @covers AC-CHECKPOLICY-01 AC-CHECKPOLICY-02 AC-CHECKPOLICY-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  GatePolicyError,
  evaluateGatePolicy,
  loadBaselineFile,
} = require('../gate-policy.js');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(content) {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-policy-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'baseline.json');
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  } catch (err) {
    throw new Error(`cannot write policy fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function node(check, mode = 'incremental', gate = 'g') {
  return { key: `${check}/${mode}`, check, mode, gate };
}

function result(check, mode, overrides = {}) {
  return {
    check,
    mode,
    status: 'clean',
    errors: 0,
    warnings: 0,
    findings: [],
    duration_ms: 1,
    detail: 'ok',
    ...overrides,
  };
}

function errorResult(check, mode = 'incremental') {
  return result(check, mode, {
    status: 'findings',
    errors: 1,
    findings: [{ file: 'src/a.ts', line: 1, severity: 'error', message: 'bad' }],
  });
}

function warningResult(check, files, mode = 'incremental') {
  const findings = [];
  for (const [file, count] of Object.entries(files)) {
    for (let i = 0; i < count; i += 1) {
      findings.push({ file, line: i + 1, severity: 'warning', message: 'warn' });
    }
  }
  return result(check, mode, {
    status: findings.length > 0 ? 'findings' : 'clean',
    warnings: findings.length,
    findings,
  });
}

function configFor(policy) {
  return {
    version: 1,
    gates: { g: { policy } },
    scenarios: {
      'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      'pre-push': [{ check: 'eslint', mode: 'full', gate: 'g' }],
    },
  };
}

function evaluate(nodes, results, policy, options = {}) {
  return evaluateGatePolicy({
    scenario: options.scenario || 'pre-push',
    plan: { scenario: options.scenario || 'pre-push', nodes },
    results,
    config: options.config === undefined ? configFor(policy) : options.config,
    changedFiles: options.changedFiles,
    baselines: options.baselines,
  });
}

describe('REQ-CHECK-GATE-POLICY verdict layer', () => {
  it('AC-CHECKPOLICY-01: check --all never applies gate policy and exits 0 even with findings', () => {
    const out = evaluateGatePolicy({
      scenario: 'all',
      plan: { scenario: 'all', nodes: [node('tsc', 'full', null)] },
      results: { 'tsc/full': errorResult('tsc', 'full') },
    });
    expect(out.gating).toBe(false);
    expect(out.exitCode).toBe(0);
    expect(out.gates).toEqual({});
    expect(out.failures).toEqual([]);
  });

  it('AC-CHECKPOLICY-01: blocking=block/warn/report maps failures to FAIL/WARN/REPORT and the exit code', () => {
    const failing = { 'tsc/incremental': errorResult('tsc') };
    const block = evaluate([node('tsc')], failing, { blocking: 'block' });
    expect(block.exitCode).toBe(1);
    expect(block.gates.g.status).toBe('FAIL');
    expect(block.failures.some((f) => f.code === 'errors' && f.check === 'tsc')).toBe(true);

    const warn = evaluate([node('tsc')], failing, { blocking: 'warn' });
    expect(warn.exitCode).toBe(0);
    expect(warn.gates.g.status).toBe('WARN');

    const report = evaluate([node('tsc')], failing, { blocking: 'report' });
    expect(report.exitCode).toBe(0);
    expect(report.gates.g.status).toBe('REPORT');

    const clean = evaluate([node('tsc')], { 'tsc/incremental': result('tsc', 'incremental') }, { blocking: 'block' });
    expect(clean.exitCode).toBe(0);
    expect(clean.gates.g.status).toBe('PASS');
  });

  it('AC-CHECKPOLICY-01: a warning-only check is WARN, not PASS, when no Boy Scout baseline applies', () => {
    const out = evaluate(
      [node('complexity')],
      { 'complexity/incremental': warningResult('complexity', { 'src/a.ts': 1 }) },
      { blocking: 'block' },
      {
        config: {
          version: 1,
          gates: { g: { policy: { blocking: 'block' } } },
          scenarios: { 'pre-commit': [{ check: 'complexity', mode: 'incremental', gate: 'g' }], 'pre-push': [] },
        },
        scenario: 'pre-commit',
      },
    );
    expect(out.exitCode).toBe(0);
    expect(out.gates.g.status).toBe('WARN');
    expect(out.failures).toEqual([]);
  });

  it('AC-CHECKPOLICY-01: tool_missing/error statuses fail; not_applicable yields SKIP and missing results are errors', () => {
    const missingTool = evaluate(
      [node('tsc')],
      { 'tsc/incremental': result('tsc', 'incremental', { status: 'tool_missing', detail: 'no tool' }) },
      { blocking: 'block' },
    );
    expect(missingTool.gates.g.status).toBe('FAIL');
    expect(missingTool.failures[0].code).toBe('tool_missing');

    const notApplicable = evaluate(
      [node('eslint')],
      { 'eslint/incremental': result('eslint', 'incremental', { status: 'not_applicable', detail: 'no input' }) },
      { blocking: 'block' },
    );
    expect(notApplicable.gates.g.status).toBe('SKIP');
    expect(notApplicable.exitCode).toBe(0);

    expect(() => evaluateGatePolicy({ scenario: 'pre-push', plan: { nodes: [node('tsc')] }, results: {}, config: configFor({ blocking: 'block' }) })).toThrow(GatePolicyError);
    expect(() => evaluateGatePolicy({ scenario: 'unknown', plan: { nodes: [] }, results: {} })).toThrow(GatePolicyError);
    expect(() => evaluateGatePolicy({ scenario: 'pre-push', plan: { nodes: [] }, results: {} })).toThrow(GatePolicyError);
  });

  it('AC-CHECKPOLICY-02: baseline loader accepts per-check schema and legacy flat schema; invalid/missing files throw', () => {
    const perCheck = loadBaselineFile(tempFile({ version: 1, checks: { eslint: { 'src/a.ts': 2 } } }));
    expect(perCheck).toEqual({ kind: 'per-check', checks: { eslint: { 'src/a.ts': 2 } } });

    const legacy = loadBaselineFile(tempFile({ 'src/a.ts': { totalWarnings: 3 }, 'src/b.ts': 1 }));
    expect(legacy).toEqual({ kind: 'legacy', files: { 'src/a.ts': 3, 'src/b.ts': 1 } });

    expect(() => loadBaselineFile(tempFile('{ bad'))).toThrow(GatePolicyError);
    expect(() => loadBaselineFile(tempFile({ version: 2, checks: {} }))).toThrow(GatePolicyError);
    expect(() => loadBaselineFile(tempFile({ version: 1, checks: { eslint: { 'a.ts': -1 } } }))).toThrow(GatePolicyError);
    expect(() => loadBaselineFile(tempFile({ 'src/a.ts': 'many' }))).toThrow(GatePolicyError);
    expect(() => loadBaselineFile(path.join(os.tmpdir(), 'xp-gate-does-not-exist-baseline.json'))).toThrow(GatePolicyError);
  });

  it('AC-CHECKPOLICY-02: new baseline compares per check on changed files only; missing context or snapshot is an error', () => {
    const policy = { blocking: 'block', boyScout: true, baseline: '.xp-gate/lint-baseline.json' };
    const baselines = {
      g: { kind: 'per-check', checks: { eslint: { 'src/a.ts': 1, 'src/b.ts': 5 }, tsc: { 'src/a.ts': 2 } } },
    };

    const pass = evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }) }, policy, {
      changedFiles: ['src/a.ts'],
      baselines,
    });
    expect(pass.gates.g.status).toBe('PASS');

    const rise = evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/a.ts': 2 }) }, policy, {
      changedFiles: ['src/a.ts'],
      baselines,
    });
    expect(rise.gates.g.status).toBe('FAIL');
    expect(rise.failures.find((f) => f.code === 'boyscout_warning_increase').check).toBe('eslint');

    // Warnings on a file not in the change set do not count; another check's
    // baseline does not cover eslint's warnings.
    const unchanged = evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/b.ts': 9 }) }, policy, {
      changedFiles: ['src/a.ts'],
      baselines,
    });
    expect(unchanged.gates.g.status).toBe('PASS');

    const crossCheck = evaluate([node('tsc')], { 'tsc/incremental': warningResult('tsc', { 'src/a.ts': 1 }) }, policy, {
      changedFiles: ['src/a.ts'],
      baselines,
    });
    expect(crossCheck.gates.g.status).toBe('PASS');
    const crossRise = evaluate([node('tsc')], { 'tsc/incremental': warningResult('tsc', { 'src/a.ts': 3 }) }, policy, {
      changedFiles: ['src/a.ts'],
      baselines: { g: { kind: 'per-check', checks: { tsc: { 'src/a.ts': 1 } } } },
    });
    expect(crossRise.gates.g.status).toBe('FAIL');

    expect(() => evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }) }, policy, {
      baselines,
    })).toThrow(GatePolicyError);
    expect(() => evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }) }, policy, {
      changedFiles: 'src/a.ts',
      baselines,
    })).toThrow(GatePolicyError);
    expect(() => evaluate([node('eslint')], { 'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }) }, policy, {
      changedFiles: ['src/a.ts'],
    })).toThrow(GatePolicyError);
  });

  it('AC-CHECKPOLICY-02: legacy flat baseline is gate-aggregate across the gate checks on changed files', () => {
    const policy = { blocking: 'block', boyScout: true, baseline: '.xp-gate/lint-baseline.json' };
    const baselines = { g: { kind: 'legacy', files: { 'src/a.ts': 2 } } };
    const nodes = [node('eslint'), node('tsc')];

    const pass = evaluate(
      nodes,
      {
        'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }),
        'tsc/incremental': warningResult('tsc', { 'src/a.ts': 1 }),
      },
      policy,
      { changedFiles: ['src/a.ts'], baselines },
    );
    expect(pass.gates.g.status).toBe('PASS');

    const rise = evaluate(
      nodes,
      {
        'eslint/incremental': warningResult('eslint', { 'src/a.ts': 1 }),
        'tsc/incremental': warningResult('tsc', { 'src/a.ts': 2 }),
      },
      policy,
      { changedFiles: ['src/a.ts'], baselines },
    );
    expect(rise.gates.g.status).toBe('FAIL');
    expect(rise.failures.some((f) => f.code === 'boyscout_warning_increase' && f.check === 'gate-aggregate')).toBe(true);
  });

  it('AC-CHECKPOLICY-03: thresholds read numeric metrics on the bound check; missing metrics or bad config fail', () => {
    const minPolicy = { blocking: 'block', thresholds: { coverage: { min: 80 } } };
    const policy = (metrics) => ({
      'coverage/full': result('coverage', 'full', metrics === undefined ? {} : { metrics }),
    });
    expect(evaluate([node('coverage', 'full')], policy({ value: 80 }), minPolicy).gates.g.status).toBe('PASS');
    expect(evaluate([node('coverage', 'full')], policy({ value: 81 }), minPolicy).gates.g.status).toBe('PASS');
    const low = evaluate([node('coverage', 'full')], policy({ value: 79 }), minPolicy);
    expect(low.gates.g.status).toBe('FAIL');
    expect(low.failures[0].code).toBe('threshold_below_min');

    const noMetric = evaluate([node('coverage', 'full')], policy(undefined), minPolicy);
    expect(noMetric.failures[0].code).toBe('threshold_metric_missing');
    const stringMetric = evaluate([node('coverage', 'full')], policy({ value: '80' }), minPolicy);
    expect(stringMetric.failures[0].code).toBe('threshold_metric_missing');

    const maxPolicy = { blocking: 'block', thresholds: { coverage: { max: 10 } } };
    const high = evaluate([node('coverage', 'full')], policy({ value: 11 }), maxPolicy);
    expect(high.failures[0].code).toBe('threshold_above_max');

    const customMetric = { blocking: 'block', thresholds: { coverage: { metric: 'lines', min: 60 } } };
    expect(evaluate([node('coverage', 'full')], policy({ lines: 60 }), customMetric).gates.g.status).toBe('PASS');
    expect(evaluate([node('coverage', 'full')], policy({ value: 60 }), customMetric).failures[0].code).toBe('threshold_metric_missing');

    const warnPolicy = { blocking: 'warn', thresholds: { coverage: { min: 80 } } };
    expect(evaluate([node('coverage', 'full')], policy({ value: 10 }), warnPolicy).gates.g.status).toBe('WARN');

    expect(() => evaluate([node('coverage', 'full')], policy({ value: 80 }), { blocking: 'block', thresholds: { coverage: { limit: 80 } } })).toThrow(GatePolicyError);
    expect(() => evaluate([node('coverage', 'full')], policy({ value: 80 }), { blocking: 'block', thresholds: { coverage: { min: '80' } } })).toThrow(GatePolicyError);
    expect(() => evaluate([node('coverage', 'full')], policy({ value: 80 }), { blocking: 'block', thresholds: { coverage: {} } })).toThrow(GatePolicyError);
  });
});
