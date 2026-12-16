/**
 * @test REQ-CHECK-SCENARIO
 * @intent The scenario runner is the single service joining config, plan,
 *         execution and gate policy. `check --all` must run every check x full
 *         without config and without gate policy (exit 0 even with findings);
 *         hook scenarios must load config from the repo when not provided, load
 *         Boy Scout baselines before running any check, and surface policy
 *         errors before a partial run.
 * @covers AC-CHECKSCENARIO-01 AC-CHECKSCENARIO-02 AC-CHECKSCENARIO-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CHECK_MODES } = require('../check-catalog.js');
const { GatePolicyError } = require('../gate-policy.js');
const { CheckPlanError } = require('../check-orchestrator.js');
const { runCheckScenario } = require('../check-scenario.js');

const CATALOG = {
  tsc: { modes: CHECK_MODES },
  eslint: { modes: CHECK_MODES },
  'build-integrity': {
    modes: CHECK_MODES,
    consumes: [{ check: 'tsc', mode: 'same' }],
  },
};

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-scenario-'));
  tempDirs.push(dir);
  return dir;
}

function hookConfig(policyOverrides = {}) {
  return {
    version: 1,
    gates: { g: { policy: { blocking: 'block', ...policyOverrides } } },
    scenarios: {
      'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
      'pre-push': [
        { check: 'tsc', mode: 'full', gate: 'g' },
        { check: 'build-integrity', mode: 'full', gate: 'g' },
      ],
    },
  };
}

function cleanResult(check, mode) {
  return {
    check,
    mode,
    status: 'clean',
    errors: 0,
    warnings: 0,
    findings: [],
    duration_ms: 1,
    detail: 'ok',
  };
}

function errorResult(check, mode) {
  return {
    check,
    mode,
    status: 'findings',
    errors: 1,
    warnings: 0,
    findings: [{ file: 'src/a.ts', line: 1, severity: 'error', message: 'bad' }],
    duration_ms: 1,
    detail: 'bad',
  };
}

function warningResult(check, mode, file, count) {
  return {
    check,
    mode,
    status: 'findings',
    errors: 0,
    warnings: count,
    findings: Array.from({ length: count }, (_, index) => ({
      file,
      line: index + 1,
      severity: 'warning',
      message: 'warn',
    })),
    duration_ms: 1,
    detail: 'warn',
  };
}

describe('REQ-CHECK-SCENARIO scenario service', () => {
  it('AC-CHECKSCENARIO-01: --all needs no config and applies no gate policy even with findings', async () => {
    const calls = [];
    const runner = async (args) => {
      calls.push(`${args.check}/${args.mode}`);
      if (args.check === 'eslint') return errorResult('eslint', 'full');
      return cleanResult(args.check, args.mode);
    };
    const out = await runCheckScenario({ scenario: 'all', catalog: CATALOG, runner });

    expect(calls.sort()).toEqual(['build-integrity/full', 'eslint/full', 'tsc/full']);
    expect(out.gating).toBe(false);
    expect(out.exitCode).toBe(0);
    expect(out.gates).toEqual({});
    expect(out.failures).toEqual([]);
    expect(out.results['eslint/full'].errors).toBe(1);
    expect(out.invocations['tsc/full']).toBe(1);
    expect(out.invocations['build-integrity/full']).toBe(1);
  });

  it('AC-CHECKSCENARIO-02: pre-push runs its plan and maps a blocking gate failure to exit 1', async () => {
    const cfg = hookConfig();
    const calls = [];
    const runner = async (args) => {
      calls.push(`${args.check}/${args.mode}`);
      if (args.check === 'tsc') return errorResult('tsc', 'full');
      return cleanResult(args.check, args.mode);
    };
    const out = await runCheckScenario({
      scenario: 'pre-push',
      catalog: CATALOG,
      config: cfg,
      runner,
      changedFiles: [],
    });
    expect(calls).toEqual(['tsc/full', 'build-integrity/full']);
    expect(out.gating).toBe(true);
    expect(out.exitCode).toBe(1);
    expect(out.gates.g.status).toBe('FAIL');
    expect(out.failures.some((failure) => failure.code === 'errors' && failure.check === 'tsc')).toBe(true);
    expect(out.invocations['tsc/full']).toBe(1);
    expect(out.invocations['build-integrity/full']).toBe(1);

    await expect(
      runCheckScenario({ scenario: 'all', catalog: CATALOG }),
    ).rejects.toThrow(CheckPlanError);
  });

  it('AC-CHECKSCENARIO-02: loads config from repo when none is provided and uses its scenario entries', async () => {
    const repo = tempDir();
    fs.mkdirSync(path.join(repo, '.xp-gate'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.xp-gate', 'checks.json'),
      JSON.stringify({
        version: 1,
        scenarios: {
          'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
          'pre-push': [{ check: 'tsc', mode: 'full', gate: 'g' }],
        },
      }),
    );
    const calls = [];
    const runner = async (args) => {
      calls.push(`${args.check}/${args.mode}`);
      return cleanResult(args.check, args.mode);
    };
    const out = await runCheckScenario({
      scenario: 'pre-push',
      catalog: CATALOG,
      runner,
      repoRoot: repo,
      defaults: hookConfig(),
      globalConfigPath: path.join(repo, 'no-global.json'),
      changedFiles: [],
    });
    expect(calls).toEqual(['tsc/full']);
    expect(out.gating).toBe(true);
    expect(out.exitCode).toBe(0);
    expect(out.gates.g.status).toBe('PASS');
  });

  it('AC-CHECKSCENARIO-02: a tsc check hands its shared result env to the gate runner', async () => {
    const cfg = {
      version: 1,
      gates: { g: { policy: { blocking: 'block' } } },
      scenarios: {
        'pre-commit': [{ check: 'tsc', mode: 'incremental', gate: 'g' }],
        'pre-push': [{ check: 'tsc', mode: 'full', gate: 'g' }],
      },
    };
    const seen = [];
    await runCheckScenario({
      scenario: 'pre-commit',
      catalog: { tsc: { modes: CHECK_MODES } },
      config: cfg,
      repoRoot: process.cwd(),
      changedFiles: [],
      runner: async (args) => {
        seen.push({ name: args.sharedResultEnv && args.sharedResultEnv.name, file: args.sharedResultEnv && args.sharedResultEnv.file });
        return cleanResult(args.check, args.mode);
      },
    });
    expect(seen.length).toBe(1);
    expect(seen[0].name).toBe('XP_GATE_TSC_RESULT');
    expect(seen[0].file).toMatch(/xp-gate-run-/);
  });

  it('AC-CHECKSCENARIO-03: loads Boy Scout baseline from repo before execution and fails on a rise', async () => {
    const repo = tempDir();
    fs.mkdirSync(path.join(repo, '.xp-gate'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.xp-gate', 'base.json'), JSON.stringify({ 'src/a.ts': 2 }));
    const cfg = {
      version: 1,
      gates: {
        g: { policy: { blocking: 'block', boyScout: true, baseline: '.xp-gate/base.json' } },
      },
      scenarios: {
        'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
        'pre-push': [{ check: 'tsc', mode: 'full', gate: 'g' }],
      },
    };
    const catalog = { eslint: { modes: CHECK_MODES }, tsc: { modes: CHECK_MODES } };

    const passOut = await runCheckScenario({
      scenario: 'pre-commit',
      catalog,
      config: cfg,
      repoRoot: repo,
      changedFiles: ['src/a.ts'],
      runner: async (args) => warningResult(args.check, args.mode, 'src/a.ts', 2),
    });
    expect(passOut.exitCode).toBe(0);
    expect(passOut.gates.g.status).toBe('PASS');

    const failOut = await runCheckScenario({
      scenario: 'pre-commit',
      catalog,
      config: cfg,
      repoRoot: repo,
      changedFiles: ['src/a.ts'],
      runner: async (args) => warningResult(args.check, args.mode, 'src/a.ts', 3),
    });
    expect(failOut.exitCode).toBe(1);
    expect(failOut.gates.g.status).toBe('FAIL');
    expect(failOut.failures.some((f) => f.code === 'boyscout_warning_increase')).toBe(true);
  });

  it('AC-CHECKSCENARIO-03: missing baseline or changedFiles fails before the runner is invoked', async () => {
    const repo = tempDir();
    fs.mkdirSync(path.join(repo, '.xp-gate'), { recursive: true });
    const baseCfg = {
      version: 1,
      gates: {
        g: { policy: { blocking: 'block', boyScout: true, baseline: '.xp-gate/base.json' } },
      },
      scenarios: {
        'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g' }],
        'pre-push': [{ check: 'tsc', mode: 'full', gate: 'g' }],
      },
    };
    const catalog = { eslint: { modes: CHECK_MODES }, tsc: { modes: CHECK_MODES } };
    let calls = 0;
    const runner = async (args) => {
      calls += 1;
      return cleanResult(args.check, args.mode);
    };

    await expect(
      runCheckScenario({
        scenario: 'pre-commit',
        catalog,
        config: baseCfg,
        repoRoot: repo,
        changedFiles: ['src/a.ts'],
        runner,
      }),
    ).rejects.toThrow(GatePolicyError);
    expect(calls).toBe(0);

    fs.writeFileSync(path.join(repo, '.xp-gate', 'base.json'), JSON.stringify({ 'src/a.ts': 2 }));
    await expect(
      runCheckScenario({
        scenario: 'pre-commit',
        catalog,
        config: baseCfg,
        repoRoot: repo,
        runner,
      }),
    ).rejects.toThrow(GatePolicyError);
    expect(calls).toBe(0);
  });
});
