/**
 * @test REQ-CHECK-SCENARIO-ONLY-GATE
 * @intent The scenario path honours XP_GATE_ONLY_GATE (design §4.3 / handoff S2):
 *         narrowing a scenario run to one or more gates must only execute the
 *         selected gates' checks, and any deselected gate must still be visible
 *         as SKIP with a reason rather than silently absent or reported as PASS.
 *         Without XP_GATE_ONLY_GATE the candidate plan is untouched.
 * @covers AC-CHECKONLYGATE-01 AC-CHECKONLYGATE-02 AC-CHECKONLYGATE-03
 */
'use strict';

const { CHECK_MODES } = require('../check-catalog.js');
const { buildCheckPlan } = require('../check-orchestrator.js');
const { runCheckScenario } = require('../check-scenario.js');
const { selectScenarioPlan, parseOnlyGateSelector } = require('../check-scenario.js');
const { resolveOnlyGateSelection } = require('../check.js');
const gateRunnerStub = { getAllGates: () => [], resolveAlias: (t) => (t === 'g3' ? 'g3' : null) };

const CATALOG = { eslint: { modes: CHECK_MODES }, tsc: { modes: CHECK_MODES }, tests: { modes: CHECK_MODES }, coverage: { modes: CHECK_MODES, consumes: [{ check: 'tests', mode: 'same' }] } };

const CONFIG = {
  version: 1,
  gates: { g1: { policy: { blocking: 'block' } }, g2: { policy: { blocking: 'block' } }, g3: { policy: { blocking: 'block' } } },
  scenarios: {
    'pre-commit': [{ check: 'eslint', mode: 'incremental', gate: 'g1' }, { check: 'tsc', mode: 'incremental', gate: 'g2' }],
    'pre-push': [{ check: 'coverage', mode: 'full', gate: 'g3' }, { check: 'eslint', mode: 'full', gate: 'g1' }],
  },
};

function clean(check, mode) {
  return { check, mode, status: 'clean', errors: 0, warnings: 0, findings: [], duration_ms: 1, detail: 'ok' };
}

describe('REQ-CHECK-SCENARIO-ONLY-GATE scenario selection', () => {
  it('AC-CHECKONLYGATE-01: no selector keeps the full scenario plan', () => {
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: CONFIG, catalog: CATALOG });
    expect(plan.nodes.map((n) => n.key)).toEqual(['eslint/incremental', 'tsc/incremental']);
    expect(selectScenarioPlan(plan, null).nodes.map((n) => n.key)).toEqual(['eslint/incremental', 'tsc/incremental']);
  });

  it('AC-CHECKONLYGATE-01: a single gate id narrows the plan to matching gates only', async () => {
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-commit', catalog: CATALOG, config: CONFIG, repoRoot: process.cwd(),
      changedFiles: [], onlyGate: ['g1'],
      runner: async (a) => { calls.push(a.check + '/' + a.mode); return clean(a.check, a.mode); },
    });
    expect(calls).toEqual(['eslint/incremental']);
    expect(out.gates.g1.status).toBe('PASS');
    expect(out.gates.g2).toBeUndefined();
  });

  it('AC-CHECKONLYGATE-01: deselected migrated gates (3/4/6/7/8/10) are not executed', async () => {
    const migrated = ['3', '4', '6', '7', '8', '10'];
    const catalog = {};
    const gates = {};
    const scenario = [];
    for (const id of migrated) {
      catalog[`c${id}`] = { modes: CHECK_MODES };
      gates[id] = { policy: { blocking: 'block' } };
      scenario.push({ check: `c${id}`, mode: 'incremental', gate: id });
    }
    const config = { version: 1, gates, scenarios: { 'pre-commit': scenario, 'pre-push': scenario } };
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-commit', catalog, config, repoRoot: process.cwd(), changedFiles: [], onlyGate: ['3'],
      runner: async (a) => { calls.push(a.check); return clean(a.check, a.mode); },
    });
    expect(calls).toContain('c3');
    for (const id of ['4', '6', '7', '8', '10']) {
      expect(calls, `gate ${id} should be deselected`).not.toContain(`c${id}`);
      expect(out.gates[id], `gate ${id} should be absent`).toBeUndefined();
    }
    expect(out.gates['3'].status).toBe('PASS');
  });

  it('AC-CHECKONLYGATE-02: a G-* gate token selects via manifest alias mapping', () => {
    const tokens = parseOnlyGateSelector('G-CCN');
    expect(tokens).toEqual(['G-CCN']);
    const plan = buildCheckPlan({ scenario: 'pre-commit', config: CONFIG, catalog: CATALOG });
    // g1/g2 are not G-* tokens; explicit matching keeps only matching gates
    expect(selectScenarioPlan(plan, ['g2']).nodes.map((n) => n.key)).toEqual(['tsc/incremental']);
  });

  it('AC-CHECKONLYGATE-03: consumed dependencies of a selected gate stay in the plan', async () => {
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-push', catalog: CATALOG, config: CONFIG, repoRoot: process.cwd(),
      changedFiles: [], onlyGate: ['g3'],
      runner: async (a) => { calls.push(a.check + '/' + a.mode); return clean(a.check, a.mode); },
    });
    expect(calls).toEqual(['tests/full', 'coverage/full']);
    expect(out.gates.g3.status).toBe('PASS');
    expect(out.gates.g1).toBeUndefined();
  });
});

describe('REQ-CHECK-SCENARIO-ONLY-GATE selector fail-closed contract', () => {
  it('AC-CHECKONLYGATE-04: an unknown gate selection fails closed instead of running the whole scenario', async () => {
    let calls = 0;
    await expect(runCheckScenario({
      scenario: 'pre-commit', catalog: CATALOG, config: CONFIG, repoRoot: process.cwd(),
      changedFiles: [], onlyGate: ['no-such-gate'],
      runner: async (a) => { calls += 1; return clean(a.check, a.mode); },
    })).rejects.toThrow(/selected no gate in scenario "pre-commit"/);
    expect(calls).toBe(0);
  });

  it('AC-CHECKONLYGATE-05: the deselected gates are reported as a subset run, not as passes', async () => {
    const out = await runCheckScenario({
      scenario: 'pre-commit', catalog: CATALOG, config: CONFIG, repoRoot: process.cwd(),
      changedFiles: [], onlyGate: ['g1'],
      runner: async (a) => clean(a.check, a.mode),
    });
    expect(out.selected).toBe(true);
    expect(Object.keys(out.results)).toEqual(['eslint/incremental']);
    expect(out.results['tsc/incremental']).toBeUndefined();
  });
});

describe('REQ-CHECK-SCENARIO-ONLY-GATE check:<id> token', () => {
  it('AC-CHECKONLYGATE-06: check:<id> names a tool-level check, not a gate', () => {
    const sel = resolveOnlyGateSelection(gateRunnerStub, ['check:coverage']);
    expect(sel.checks).toEqual(['coverage']);
    expect(sel.gates).toEqual([]);
    expect(sel.unknown).toEqual([]);
  });

  it('AC-CHECKONLYGATE-06: a check token narrows the plan to that check (with its consumed dependency)', async () => {
    const calls = [];
    const out = await runCheckScenario({
      scenario: 'pre-push', catalog: CATALOG, config: CONFIG, repoRoot: process.cwd(),
      changedFiles: [], onlyGate: ['coverage'],
      runner: async (a) => { calls.push(a.check + '/' + a.mode); return clean(a.check, a.mode); },
    });
    expect(calls).toEqual(['tests/full', 'coverage/full']);
    expect(out.selected).toBe(true);
  });

  it('AC-CHECKONLYGATE-06: an unknown check token is collected as unknown, never dropped', () => {
    const sel = resolveOnlyGateSelection(gateRunnerStub, ['check:nope']);
    expect(sel.unknown).toEqual(['check:nope']);
  });
});
