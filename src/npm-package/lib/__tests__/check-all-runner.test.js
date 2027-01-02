/**
 * @test REQ-CHECK-ALL-RUNNER
 * @intent `xp-gate check --all` is the full-tree diagnostic, not a gate: per the
 *         confirmed user requirement it runs every check type in full mode and
 *         exits 0 even when findings are found (it lists results completely and
 *         does not block). The legacy per-gate loop returned 1 on any failure
 *         and skipped execution-capable gates without an execution opt-in.
 * @covers AC-CHECKALL-01 AC-CHECKALL-02
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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


async function runScenarioSpied(scenario, target, ambient) {
  const scenarioModule = require('../check-scenario.js');
  const seen = [];
  const spy = vi.spyOn(scenarioModule, 'runCheckScenario').mockImplementation(async () => {
    seen.push(process.env.XP_STAGED_ACM);
    return { results: {}, invocations: {}, policy: { gates: {}, failures: [] }, exitCode: 0, gating: true, gates: {}, failures: [] };
  });
  const prev = process.env.XP_STAGED_ACM;
  process.env.XP_STAGED_ACM = ambient;
  let afterRun;
  try {
    await checkModule.runScenario(scenario, target);
    afterRun = process.env.XP_STAGED_ACM;
  } finally {
    if (prev === undefined) delete process.env.XP_STAGED_ACM; else process.env.XP_STAGED_ACM = prev;
    spy.mockRestore();
  }
  return { seen, afterRun };
}

describe('REQ-CHECK-ALL-RUNNER check --all is report-only', () => {
  it('AC-CHECKALL-01: --all exits 0 even when a check reports findings/errors, and still lists the gate', async () => {
    replaceRegistry({ '2': stubGate(1), '3': stubGate(0) });
    const lines = captureLogs();

    const code = await checkModule.checkAllGates('.');

    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toMatch(/G-DUPLICATE/);
    expect(text).toMatch(/G-CCN/);
    expect(text).toMatch(/passed|failed|warned|skipped/);
  });

  it('AC-CHECKALL-02: a clean full run still exits 0 with a summary naming the counts', async () => {
    replaceRegistry({ '2': stubGate(0), '3': stubGate(0) });
    const lines = captureLogs();

    const code = await checkModule.checkAllGates('.');

    expect(code).toBe(0);
    expect(lines.join('\n')).toMatch(/2 passed/);
  });

  it('AC-CHECKALL-03: a catalog key with no recorded result is reported, never silently dropped', async () => {
    // runCheckScenario normally records a result for every catalog key; this
    // locks the tally's explicit-error path if that invariant is ever broken.
    const scenario = require('../check-scenario.js');
    vi.spyOn(scenario, 'runCheckScenario').mockImplementation(async ({ catalog }) => {
      const results = {};
      for (const key of Object.keys(catalog)) {
        results[`${key}/full`] = { check: key, mode: 'full', status: 'clean', errors: 0, warnings: 0, findings: [], duration_ms: 0, detail: '' };
      }
      // Simulate a missing result for one planned key. Catalog keys are the
      // tool-level check ids (gate 2 -> duplicate-code, gate 3 -> complexity).
      delete results['complexity/full'];
      return { results, invocations: {}, policy: { gates: {}, failures: [] }, exitCode: 0, gating: false, gates: {}, failures: [] };
    });
    replaceRegistry({ '2': stubGate(0), '3': stubGate(0) });
    const lines = captureLogs();
    const code = await checkModule.checkAllGates('.');
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toMatch(/no result recorded for: complexity/);
    expect(text).toMatch(/failed|error/i);
  });

  it('#1188: a TS gate reporting SKIP via the status file is tallied skipped in --all, not passed', async () => {
    // G-SAST's SAST run writes status SKIP when semgrep cannot evaluate the
    // tree. The full-scenario runner used to call runGate directly, so exit 0
    // (the TS contract for SKIP) was tallied as a clean pass.
    replaceRegistry({
      '2': stubGate(0),
      '10': {
        name: 'sast stub',
        description: 'test double',
        aliases: [],
        run: () => {
          const statusFile = process.env.XP_GATE_STATUS_FILE;
          if (statusFile) fs.writeFileSync(statusFile, 'SKIP');
          return 0;
        },
      },
    });
    const lines = captureLogs();

    await checkModule.checkAllGates('.', { allowExec: false });

    const text = lines.join('\n');
    expect(text).toMatch(/1 passed/);
    expect(text).toMatch(/1 skipped/);
    expect(text).not.toMatch(/2 passed/);
  });
});

describe('REQ-CHECK-SCENARIO pre-push change set handoff', () => {
  it('runScenario exports the pushed change list via XP_STAGED_ACM and restores the previous value', async () => {
    // Hermetic: a throwaway git repo with a base commit + one changed file on
    // a branch, so the expectation does not depend on the machine's branches
    // (review MA-02).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-scn-'));
    // core.hooksPath neutralised: the machine-wide xp-gate hooks would
    // otherwise run against this throwaway repo's fixture commits.
    const g = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: tmp, encoding: 'utf8' }).trim();
    try {
      g('init', '-q');
      // Set the unborn branch explicitly: portable across Git <2.28 and any
      // init.defaultBranch, and it cannot collide with an existing `main`.
      g('symbolic-ref', 'HEAD', 'refs/heads/main');
      g('config', 'user.email', 't@example.com');
      g('config', 'user.name', 't');
      fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;\n');
      g('add', '.');
      g('commit', '-q', '-m', 'base');
      g('checkout', '-q', '-b', 'feat');
      fs.writeFileSync(path.join(tmp, 'b.ts'), 'export const b = 2;\n');
      g('add', '.');
      g('commit', '-q', '-m', 'change');

      const { seen, afterRun } = await runScenarioSpied('pre-push', tmp, 'ambient');
      expect(seen.length).toBe(1);
      // Implementation resolves base via merge-base against main/origin/main
      // etc. — the pushed set here is exactly b.ts.
      expect(seen[0]).toContain('b.ts');
      expect(seen[0]).not.toBe('ambient');
      // afterRun is captured before the helper restores the caller's env, so the
      // assertion does not depend on whether the caller had XP_STAGED_ACM set.
      expect(afterRun).toBe('ambient');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('AC-CHECKSCENARIO-CHANGESET-01: pushing the base branch itself does not empty the pre-push change set', async () => {
    // A repo whose current branch IS main (git init default): merge-base HEAD main
    // is HEAD, so the old range was HEAD...HEAD = empty and every pre-push gate
    // saw "no changed code files". The range must fall through to HEAD~1.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-scn-main-'));
    const g = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: tmp, encoding: 'utf8' }).trim();
    try {
      // The case is specifically about pushing when the current branch IS the
      // base branch; set the unborn branch explicitly so it works on any Git
      // and any init.defaultBranch without colliding with an existing `main`.
      g('init', '-q');
      g('symbolic-ref', 'HEAD', 'refs/heads/main');
      g('config', 'user.email', 't@example.com');
      g('config', 'user.name', 't');
      fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;\n');
      g('add', '.');
      g('commit', '-q', '-m', 'base');
      fs.writeFileSync(path.join(tmp, 'b.ts'), 'export const b = 2;\n');
      g('add', '.');
      g('commit', '-q', '-m', 'change');
      expect(g('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');

      const { seen } = await runScenarioSpied('pre-push', tmp, 'ambient');
      expect(seen.length).toBe(1);
      expect(seen[0]).toContain('b.ts');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runScenario clears ambient XP_STAGED_ACM for non-pre-push scenarios and restores it (review CI-02)', async () => {
    const { seen, afterRun } = await runScenarioSpied('pre-commit', '.', 'stale-ambient');
    // Non-pre-push judges the staged index: the stale ambient value must not be
    // visible to gate bodies during the run, and must be restored afterwards
    // (review CI-02: deletion path needs a test).
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeUndefined();
    expect(afterRun).toBe('stale-ambient');
  });
});

describe('REQ-CHECK-SCENARIO pre-push report (TC-01)', () => {
  it('AC-CHECKSCENARIO-REPORT-01: the scenario path writes a pre-push report from its gate verdicts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-scn-report-'));
    const scenarioModule = require('../check-scenario.js');
    const spy = vi.spyOn(scenarioModule, 'runCheckScenario').mockImplementation(async () => ({
      results: {}, invocations: {}, policy: { gates: {}, failures: [] }, exitCode: 0, gating: true,
      gates: {
        'G-BUILD': { status: 'PASS', blocking: true, failures: [] },
        'G-WALKTHROUGH': { status: 'SKIP', blocking: false, failures: [{ code: 'not_configured', detail: 'no evidence' }] },
      },
      failures: [],
    }));
    try {
      await checkModule.runScenario('pre-push', tmp);
      const dir = path.join(tmp, '.xp-gate', 'reports', 'pre-push');
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
      expect(files.length).toBe(1);
      const report = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
      expect(report.trigger).toBe('pre-push');
      expect(report.overall.verdict).toBe('PASS');
      const byId = Object.fromEntries(report.gates.map((g) => [g.id, g]));
      // The pre-push journal uses canonical G-* ids now.
      expect(byId['G-BUILD']).toBeDefined();
      expect(byId['G-BUILD'].status).toBe('PASS');
      expect(byId['G-WALKTHROUGH']).toBeDefined();
      expect(byId['G-WALKTHROUGH'].status).toBe('SKIP');
      expect(byId['G-WALKTHROUGH'].details.skip_reason).toBe('no evidence');
    } finally {
      spy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
