/**
 * @test REQ-CHECK-ORCHESTRATOR
 * @intent Build the scenario plan from the three-layer model and execute it:
 *         scenario entries + transitive consumes dependencies, deduplicated by
 *         (check, mode), dependency results passed to consumers, and never
 *         silently reusing a previous run's results. The defects this guards:
 *         same tsc compiled multiple times in one run, and a consumer running
 *         as if a failed dependency had succeeded.
 * @covers AC-CHECKORCH-01 AC-CHECKORCH-02 AC-CHECKORCH-03 AC-CHECKORCH-04 AC-CHECKORCH-05
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CHECK_MODES } = require('../check-catalog.js');
const { CheckPlanError, buildCheckPlan, executeCheckPlan } = require('../check-orchestrator.js');

const CATALOG = {
  tsc: { modes: CHECK_MODES },
  eslint: { modes: CHECK_MODES },
  tests: { modes: CHECK_MODES },
  coverage: {
    modes: CHECK_MODES,
    consumes: [{ check: 'tests', mode: 'same', options: { coverage: true } }],
  },
  'build-integrity': {
    modes: CHECK_MODES,
    consumes: [{ check: 'tsc', mode: 'same' }],
  },
};

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRunDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-orch-'));
  tempDirs.push(dir);
  return dir;
}

/** Read one run file written by executeCheckPlan, reporting which file failed. */
function readRunJson(runDir, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, name), 'utf8'));
  } catch (err) {
    throw new Error(`cannot read run file ${name} in ${runDir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function configWith(preCommit, prePush, extra = {}) {
  return {
    version: 1,
    gates: { g: { policy: { blocking: 'block' } } },
    scenarios: {
      'pre-commit': preCommit || [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      'pre-push': prePush || [{ check: 'tsc', mode: 'full', gate: 'g' }],
    },
    ...extra,
  };
}

function cleanResult(check, mode, overrides = {}) {
  return {
    check,
    mode,
    status: 'clean',
    errors: 0,
    warnings: 0,
    findings: [],
    duration_ms: 3,
    detail: 'ok',
    ...overrides,
  };
}

function findingError(check, mode) {
  return cleanResult(check, mode, {
    status: 'findings',
    errors: 1,
    findings: [{ file: 'src/a.ts', line: 2, severity: 'error', rule: 'TS2322', message: 'bad' }],
  });
}

const { isFallbackToFull, FALLBACK_FULL_PREFIX } = require('../check-orchestrator.js');

describe('REQ-CHECK-ORCHESTRATOR scenario plans and execution', () => {
  it('AC-CHECKORCH-01: --all plans every catalogue check in full mode with no gate, deps before consumers', () => {
    const plan = buildCheckPlan({ scenario: 'all', catalog: CATALOG });
    const keys = plan.nodes.map((n) => n.key);
    expect(new Set(keys)).toEqual(
      new Set(['tsc/full', 'eslint/full', 'tests/full', 'coverage/full', 'build-integrity/full']),
    );
    expect(plan.nodes.every((n) => n.mode === 'full' && n.gate === null)).toBe(true);
    expect(keys.indexOf('tsc/full')).toBeLessThan(keys.indexOf('build-integrity/full'));
    expect(keys.indexOf('tests/full')).toBeLessThan(keys.indexOf('coverage/full'));
    expect(plan.nodes.find((n) => n.key === 'tests/full').options).toEqual({ coverage: true });
  });

  it('AC-CHECKORCH-01: a scenario plan contains only its entries and their transitive consumes dependencies', () => {
    const cfg = configWith(
      [{ check: 'build-integrity', mode: 'full', gate: 'g' }],
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: cfg, catalog: CATALOG });
    expect(plan.nodes.map((n) => n.key)).toEqual(['tsc/full', 'build-integrity/full']);
    const tsc = plan.nodes.find((n) => n.key === 'tsc/full');
    const build = plan.nodes.find((n) => n.key === 'build-integrity/full');
    expect(tsc.gate).toBeNull();
    expect(build.gate).toBe('g');
    expect(build.dependsOn).toEqual(['tsc/full']);
  });

  it('AC-CHECKORCH-01: a dependency already in the scenario keeps its gate and is not duplicated', () => {
    const cfg = configWith(
      [{ check: 'build-integrity', mode: 'full', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: cfg, catalog: CATALOG });
    expect(plan.nodes.map((n) => n.key)).toEqual(['tsc/full', 'build-integrity/full']);
    expect(plan.nodes.find((n) => n.key === 'tsc/full').gate).toBeNull();
    const withTsc = configWith(
      [{ check: 'build-integrity', mode: 'full', gate: 'g' }, { check: 'tsc', mode: 'full', gate: 'g' }],
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
    );
    const plan2 = buildCheckPlan({ scenario: 'pre-commit', config: withTsc, catalog: CATALOG });
    expect(plan2.nodes.map((n) => n.key)).toEqual(['tsc/full', 'build-integrity/full']);
    expect(plan2.nodes.find((n) => n.key === 'tsc/full').gate).toBe('g');
  });

  it('AC-CHECKORCH-01: configured and consumed options merge when compatible; conflicting options fail the plan', () => {
    const ok = configWith(
      [{ check: 'coverage', mode: 'full', gate: 'g' }],
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      { checks: { tests: { options: { coverage: true } } } },
    );
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: ok, catalog: CATALOG });
    expect(plan.nodes.find((n) => n.key === 'tests/full').options).toEqual({ coverage: true });

    const conflict = configWith(
      [{ check: 'coverage', mode: 'full', gate: 'g' }],
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      { checks: { tests: { options: { coverage: false } } } },
    );
    expect(() => buildCheckPlan({ scenario: 'pre-commit', config: conflict, catalog: CATALOG })).toThrow(
      /options conflict/,
    );
  });

  it('AC-CHECKORCH-01: unknown scenario and a missing config for a hook scenario are plan errors', () => {
    expect(() => buildCheckPlan({ scenario: 'unknown', catalog: CATALOG })).toThrow(CheckPlanError);
    expect(() => buildCheckPlan({ scenario: 'pre-commit', catalog: CATALOG })).toThrow(CheckPlanError);
  });

  it('AC-CHECKORCH-02: executes each (check,mode) once, passes dependency results and writes run files', async () => {
    const cfg = configWith(
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }, { check: 'build-integrity', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-push', config: cfg, catalog: CATALOG });
    const calls = [];
    const runner = async (args) => {
      calls.push(args);
      return cleanResult(args.check, args.mode);
    };
    const runDir = makeRunDir();
    const out = await executeCheckPlan(plan, runner, { runDir });

    expect(calls.map((c) => `${c.check}/${c.mode}`)).toEqual(['tsc/full', 'build-integrity/full']);
    expect(calls[1].dependencies['tsc/full'].status).toBe('clean');
    expect(out.invocations['tsc/full']).toBe(1);
    expect(out.invocations['build-integrity/full']).toBe(1);
    expect(fs.existsSync(path.join(runDir, 'tsc_full.json'))).toBe(true);
    expect(fs.existsSync(path.join(runDir, 'build-integrity_full.json'))).toBe(true);
    expect(readRunJson(runDir, 'tsc_full.json').status).toBe('clean');
  });

  it('AC-CHECKORCH-02: an invalid result or a thrown runner becomes an error result and blocks dependents', async () => {
    const cfg = configWith(
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }, { check: 'build-integrity', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-push', config: cfg, catalog: CATALOG });

    const invalidCalls = [];
    const invalidOut = await executeCheckPlan(
      plan,
      async (args) => {
        invalidCalls.push(args.check);
        if (args.check === 'tsc') return { check: 'tsc', mode: 'full', status: 'clean' };
        return cleanResult(args.check, args.mode);
      },
      { runDir: makeRunDir() },
    );
    expect(invalidCalls).toEqual(['tsc']);
    expect(invalidOut.results['tsc/full'].status).toBe('error');
    expect(invalidOut.results['tsc/full'].detail).toMatch(/invalid check result/);
    expect(invalidOut.results['build-integrity/full'].status).toBe('error');
    expect(invalidOut.results['build-integrity/full'].detail).toMatch(/dependency tsc\/full/);
    expect(invalidOut.invocations['build-integrity/full']).toBe(0);

    const throwCalls = [];
    const throwOut = await executeCheckPlan(
      plan,
      async (args) => {
        throwCalls.push(args.check);
        if (args.check === 'tsc') throw new Error('boom');
        return cleanResult(args.check, args.mode);
      },
      { runDir: makeRunDir() },
    );
    expect(throwCalls).toEqual(['tsc']);
    expect(throwOut.results['tsc/full'].status).toBe('error');
    expect(throwOut.results['tsc/full'].detail).toMatch(/boom/);
    expect(throwOut.results['build-integrity/full'].status).toBe('error');
  });

  it('AC-CHECKORCH-03: error/tool_missing/not_applicable dependencies stop consumers; findings do not', async () => {
    const cfg = configWith(
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }, { check: 'build-integrity', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-push', config: cfg, catalog: CATALOG });

    for (const [depStatus, expectedConsumer] of [
      ['error', 'error'],
      ['tool_missing', 'error'],
      ['not_applicable', 'not_applicable'],
    ]) {
      const calls = [];
      const out = await executeCheckPlan(
        plan,
        async (args) => {
          calls.push(args.check);
          if (args.check === 'tsc') return cleanResult('tsc', 'full', { status: depStatus, detail: depStatus });
          return cleanResult(args.check, args.mode);
        },
        { runDir: makeRunDir() },
      );
      expect(calls, depStatus).toEqual(['tsc']);
      expect(out.results['build-integrity/full'].status, depStatus).toBe(expectedConsumer);
      expect(out.invocations['build-integrity/full'], depStatus).toBe(0);
    }

    const calls = [];
    const out = await executeCheckPlan(
      plan,
      async (args) => {
        calls.push(args.check);
        if (args.check === 'tsc') return findingError('tsc', 'full');
        return cleanResult(args.check, args.mode);
      },
      { runDir: makeRunDir() },
    );
    expect(calls).toEqual(['tsc', 'build-integrity']);
    expect(out.results['tsc/full'].status).toBe('findings');
    expect(out.results['build-integrity/full'].status).toBe('clean');
    expect(out.invocations['build-integrity/full']).toBe(1);
  });

  it('AC-CHECKORCH-04: tsc consumers receive the shared tsc result file, non-consumers do not', async () => {
    const cfg = configWith(
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }, { check: 'build-integrity', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-push', config: cfg, catalog: CATALOG });
    const env = [];
    await executeCheckPlan(
      plan,
      async (args) => {
        env.push({ check: args.check, shared: args.sharedResultEnv || null });
        return cleanResult(args.check, args.mode);
      },
      { runDir: makeRunDir() },
    );
    const tsc = env.find((e) => e.check === 'tsc');
    const consumer = env.find((e) => e.check === 'build-integrity');
    expect(tsc.shared.name).toBe('XP_GATE_TSC_RESULT');
    expect(consumer.shared.name).toBe('XP_GATE_TSC_RESULT');
    expect(consumer.shared.file).toMatch(/tsc_full\.json$/);
    expect(tsc.shared.file).toBe(consumer.shared.file);
  });

  it('AC-CHECKORCH-05: an incremental fallback to full is marked by fallback=full prefix (never silent)', () => {
    expect(FALLBACK_FULL_PREFIX).toBe('fallback=full');
    expect(isFallbackToFull({ detail: 'fallback=full: incremental cache missing' })).toBe(true);
    expect(isFallbackToFull({ detail: 'fallback=full' })).toBe(true);
    expect(isFallbackToFull({ detail: 'ok' })).toBe(false);
    expect(isFallbackToFull(null)).toBe(false);
  });

  it('AC-CHECKORCH-03: a new run recomputes every check (no cross-run result reuse)', async () => {
    const cfg = configWith(
      [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      [{ check: 'tsc', mode: 'full', gate: 'g' }, { check: 'build-integrity', mode: 'full', gate: 'g' }],
    );
    const plan = buildCheckPlan({ scenario: 'pre-push', config: cfg, catalog: CATALOG });
    let calls = 0;
    const runner = async (args) => {
      calls += 1;
      return cleanResult(args.check, args.mode);
    };

    const first = await executeCheckPlan(plan, runner, { runDir: makeRunDir() });
    const second = await executeCheckPlan(plan, runner, { runDir: makeRunDir() });
    expect(first.invocations['tsc/full']).toBe(1);
    expect(second.invocations['tsc/full']).toBe(1);
    expect(first.invocations['build-integrity/full']).toBe(1);
    expect(second.invocations['build-integrity/full']).toBe(1);
    expect(calls).toBe(4);
  });
});
