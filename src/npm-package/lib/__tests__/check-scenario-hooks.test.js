/**
 * @test REQ-CHECK-SCENARIO-HOOKS
 * @test REQ-CHECK-NOT-IN-SCENARIO
 * @intent Hooks and CLI must call the same scenario service. pre-commit and
 *         pre-push are configured scenarios (`.xp-gate/checks.json`):
 *         pre-commit runs its fast checks; pre-push runs full tests + coverage
 *         and incremental mutation. A scenario config missing/invalid must fail
 *         closed, never silently run zero checks.
 * @covers AC-CHECKSCENARIO-HOOKS-01 AC-CHECKSCENARIO-HOOKS-02 AC-CHECKSCENARIO-HOOKS-03 AC-CHECKSCENARIO-HOOKS-04 AC-CHECKSCENARIO-HOOKS-05 AC-CHECKSCENARIO-HOOKS-06 AC-CHECKSCENARIO-NOTINSCENARIO-01
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CHECK_MODES } = require('../check-catalog.js');
const { runCheckScenario } = require('../check-scenario.js');
const { parseCheckArgs, resolveScenarioGate } = require('../check.js');
const gateRunner = require('../gate-runner.js');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-hooks-'));
  tempDirs.push(dir);
  return dir;
}

const catalog = {
  eslint: { modes: CHECK_MODES },
  tsc: { modes: CHECK_MODES },
  tests: { modes: CHECK_MODES },
  coverage: { modes: CHECK_MODES },
  mutation: { modes: CHECK_MODES },
};

const config = {
  version: 1,
  gates: {
    'code-quality': { policy: { blocking: 'block' } },
    tests: { policy: { blocking: 'block' } },
    'tests-coverage': { policy: { blocking: 'block' } },
    mutation: { policy: { blocking: 'block' } },
  },
  scenarios: {
    'pre-commit': [
      { check: 'eslint', mode: 'incremental', gate: 'code-quality' },
      { check: 'tsc', mode: 'incremental', gate: 'code-quality' },
      { check: 'tests', mode: 'incremental', gate: 'tests' },
    ],
    'pre-push': [
      { check: 'tsc', mode: 'full', gate: 'code-quality' },
      { check: 'tests', mode: 'full', gate: 'tests-coverage' },
      { check: 'coverage', mode: 'full', gate: 'tests-coverage' },
      { check: 'mutation', mode: 'incremental', gate: 'mutation' },
    ],
  },
};

function clean(check, mode) {
  return { check, mode, status: 'clean', errors: 0, warnings: 0, findings: [], duration_ms: 1, detail: 'ok' };
}

describe('REQ-CHECK-SCENARIO-HOOKS scenario service is the single entry for hooks and CLI', () => {
  it('AC-CHECKSCENARIO-HOOKS-01: pre-commit runs its fast checks and not the pre-push-only ones', async () => {
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-commit',
      catalog,
      config,
      repoRoot: tempRoot(),
      changedFiles: ['src/a.ts'],
      runner: async (args) => {
        calls.push(`${args.check}/${args.mode}`);
        return clean(args.check, args.mode);
      },
    });
    expect(calls).toEqual(['eslint/incremental', 'tsc/incremental', 'tests/incremental']);
    expect(out.exitCode).toBe(0);
    expect(out.results['tests/incremental'].status).toBe('clean');
  });

  it('AC-CHECKSCENARIO-HOOKS-04: scenario check ids resolve to legacy gate ids (eslint→1, tsc→1, coverage→5, mutation→M)', () => {
    const { GATE_MANIFEST } = require('../gate-manifest.js');
    expect(GATE_MANIFEST.legacy.checkToGate).toMatchObject({
      eslint: '1',
      tsc: '1',
      coverage: '5',
      mutation: 'M',
    });
    const source = require('fs').readFileSync(require.resolve('../check.js'), 'utf8');
    expect(source).toContain('GATE_MANIFEST.legacy.checkToGate');
    expect(source).toContain('resolveScenarioGate');
  });

  it('AC-CHECKSCENARIO-HOOKS-04: resolveScenarioGate maps tool-level checks to legacy gates, unknown → null', () => {
    expect(resolveScenarioGate(gateRunner, 'eslint').id).toBe('1');
    expect(resolveScenarioGate(gateRunner, 'tsc').id).toBe('1');
    expect(resolveScenarioGate(gateRunner, 'coverage').id).toBe('5');
    expect(resolveScenarioGate(gateRunner, 'tests').id).toBe('5');
    expect(resolveScenarioGate(gateRunner, 'version-consistency').id).toBe('0');
    expect(resolveScenarioGate(gateRunner, 'duplicate-code').id).toBe('2');
    expect(resolveScenarioGate(gateRunner, 'definitely-unknown')).toBeNull();
  });

  it('AC-CHECKSCENARIO-HOOKS-05: push-only gates resolve for the pre-push scenario and stay push-only in capability', () => {
    const expected = {
      mutation: 'M',
      'code-walkthrough': 'MW',
      'mock-layering': 'ML',
      'ui-sprint': 'UI',
      'prepush-sprint': 'S',
      'mirror-parity-hook': 'MP',
    };
    for (const [checkId, gateId] of Object.entries(expected)) {
      const gate = resolveScenarioGate(gateRunner, checkId);
      expect(gate, `${checkId} must resolve`).not.toBeNull();
      expect(gate.id).toBe(gateId);
    }
    const { capabilityMatrix } = require('../gate-capability.js');
    const matrix = capabilityMatrix();
    for (const gateId of ['M', 'MW', 'ML', 'UI', 'S', 'MP']) {
      const row = matrix.gates.find((g) => String(g.gate) === gateId);
      expect(row && row.capability, `gate ${gateId} must remain push-only`).toBe('push-only');
    }
  });

  it('AC-CHECKSCENARIO-HOOKS-06: scenario policy/plan errors are reported and exit non-zero (no uncaught crash)', async () => {
    const { check } = require('../check.js');
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try {
      const rc = await check(['--scenario', 'bogus', '.']);
      expect(rc).toBe(1);
    } finally {
      console.error = origError;
    }
    expect(errors.join('\n')).toMatch(/unknown scenario "bogus"/);
  });

  it('AC-CHECKSCENARIO-NOTINSCENARIO-01: scenario CLI names pre-commit gates that did not run (not a pass)', () => {
    const src = require('fs').readFileSync(require.resolve('../check.js'), 'utf8');
    expect(src).toContain('not-in-scenario (not run, not a pass)');
    expect(src).toContain("row.hook === 'cli'");
    expect(src).toContain("scenarioHook");
  });

  it('AC-CHECKSCENARIO-HOOKS-03: --scenario flag reaches the scenario router', () => {
    expect(parseCheckArgs(['--scenario', 'pre-push', '.']).scenario).toBe('pre-push');
    expect(parseCheckArgs(['--scenario=pre-commit']).scenario).toBe('pre-commit');
    expect(parseCheckArgs([]).scenario).toBeNull();
  });

  it('AC-CHECKSCENARIO-HOOKS-02: pre-push runs full tests + coverage and incremental mutation', async () => {
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-push',
      catalog,
      config,
      repoRoot: tempRoot(),
      changedFiles: ['src/a.ts'],
      runner: async (args) => {
        calls.push(`${args.check}/${args.mode}`);
        return clean(args.check, args.mode);
      },
    });
    expect(calls).toContain('tests/full');
    expect(calls).toContain('coverage/full');
    expect(calls).toContain('mutation/incremental');
    expect(calls).not.toContain('mutation/full');
    expect(calls).not.toContain('eslint/incremental');
    expect(out.exitCode).toBe(0);
  });
});
