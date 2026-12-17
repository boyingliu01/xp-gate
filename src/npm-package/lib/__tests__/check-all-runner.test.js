/**
 * @test REQ-CHECK-ALL-RUNNER
 * @intent `xp-gate check --all` is the full-tree diagnostic, not a gate: per the
 *         confirmed user requirement it runs every check type in full mode and
 *         exits 0 even when findings are found (it lists results completely and
 *         does not block). The legacy per-gate loop returned 1 on any failure
 *         and skipped execution-capable gates without --allow-exec.
 * @covers AC-CHECKALL-01 AC-CHECKALL-02
 */
'use strict';
const { execFileSync } = require('node:child_process');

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

function captureLogs() {
  const lines = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => lines.push(args.join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return lines;
}

describe('REQ-CHECK-ALL-RUNNER check --all is report-only', () => {
  it('AC-CHECKALL-01: --all exits 0 even when a check reports findings/errors, and still lists the gate', async () => {
    replaceRegistry({ '2': stubGate(1), '3': stubGate(0) });
    const lines = captureLogs();

    const code = await checkModule.checkAllGates('.', { allowExec: false });

    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toMatch(/Gate 2/);
    expect(text).toMatch(/Gate 3/);
    expect(text).toMatch(/passed|failed|warned|skipped/);
  });

  it('AC-CHECKALL-02: a clean full run still exits 0 with a summary naming the counts', async () => {
    replaceRegistry({ '2': stubGate(0), '3': stubGate(0) });
    const lines = captureLogs();

    const code = await checkModule.checkAllGates('.', { allowExec: false });

    expect(code).toBe(0);
    expect(lines.join('\n')).toMatch(/2 passed/);
  });
});

describe('REQ-CHECK-SCENARIO pre-push change set handoff', () => {
  it('runScenario exports the pushed change list via XP_STAGED_ACM and restores the previous value', async () => {
    const scenario = require('../check-scenario.js');
    const seen = [];
    const spy = vi.spyOn(scenario, 'runCheckScenario').mockImplementation(async () => {
      seen.push(process.env.XP_STAGED_ACM);
      return { results: {}, invocations: {}, policy: { gates: {}, failures: [] }, exitCode: 0, gating: true, gates: {}, failures: [] };
    });
    const prev = process.env.XP_STAGED_ACM;
    process.env.XP_STAGED_ACM = 'ambient';
    try {
      await checkModule.runScenario('pre-push', '.');
    } finally {
      if (prev === undefined) delete process.env.XP_STAGED_ACM; else process.env.XP_STAGED_ACM = prev;
    }
    spy.mockRestore();
    expect(seen.length).toBe(1);
    // The handoff must replace the ambient value with the pushed change list —
    // a non-empty string of path lines — unless the branch genuinely has no
    // push diff (then the variable stays unset). This does not depend on the
    // machine's ambient git state (review FC-03).
    let expected = '';
    try {
      expected = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACM', 'origin/main...HEAD'], { encoding: 'utf8' }).split('\n').filter(Boolean).join('\n');
    } catch {
      expected = '';
    }
    if (expected) {
      expect(seen[0]).toBe(expected);
    } else {
      // No derivable expectation (no origin/main, or an empty push diff):
      // the variable must not keep the ambient value; an explicit empty list
      // (`''`) is the documented "no pushed changes" encoding (review FC-03).
      expect(seen[0]).not.toBe('ambient');
      expect([undefined, '']).toContain(seen[0]);
    }
    expect(process.env.XP_STAGED_ACM ?? 'ambient').toBe('ambient');
  });
});
