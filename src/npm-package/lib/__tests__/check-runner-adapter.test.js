/**
 * @test REQ-CHECK-RUNNER-ADAPTER
 * @intent Existing gate entries only return exit codes. The three-layer
 *         orchestrator needs checks to return result objects. This adapter is
 *         the seam; it must never turn "did not run" or "warned" into clean,
 *         and must not fabricate file-level findings for gates that give none.
 * @covers AC-CHECKADAPTER-01 AC-CHECKADAPTER-02 AC-CHECKADAPTER-03
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GATE_NOT_RUN } = require('../gate-runner.js');
const { runGateAsCheck } = require('../check-runner.js');

async function via(code) {
  return runGateAsCheck({ check: 'gate-x', mode: 'full', run: () => code });
}

describe('REQ-CHECK-RUNNER-ADAPTER exit-code mapping', () => {
  it('AC-CHECKADAPTER-01: maps 0, NOT_RUN, 1, 3, other codes and throws to the contract', async () => {
    expect(await via(0)).toMatchObject({ status: 'clean', errors: 0, warnings: 0 });
    expect((await runGateAsCheck({ check: 'g', mode: 'full', run: () => GATE_NOT_RUN })).status).toBe('not_applicable');
    const warn = await via(3);
    expect(warn.status).toBe('findings');
    expect(warn.errors).toBe(0);
    expect(warn.warnings).toBe(1);
    expect(warn.findings[0].severity).toBe('warning');
    const fail = await via(1);
    expect(fail.status).toBe('findings');
    expect(fail.errors).toBe(1);
    expect(fail.findings[0].severity).toBe('error');
    const err = await via(2);
    expect(err.status).toBe('error');
    expect(err.detail).toContain('2');

    const thrown = await runGateAsCheck({ check: 'g', mode: 'full', run: () => { throw new Error('boom'); } });
    expect(thrown.status).toBe('error');
    expect(thrown.detail).toContain('boom');
    expect(typeof (await via(0)).duration_ms).toBe('number');
  });

  it('AC-CHECKADAPTER-03: incremental exit 2 falls back to full in the same execution and marks fallback=full', async () => {
    const scopes = [];
    const out = await runGateAsCheck({
      check: 'tsc',
      mode: 'incremental',
      run: (_t, opts) => {
        scopes.push(opts.scope);
        return scopes.length === 1 ? 2 : 0;
      },
    });
    expect(scopes).toEqual(['diff', 'all']);
    expect(out.status).toBe('clean');
    expect(out.detail).toMatch(/^fallback=full:/);

    // full mode never triggers a fallback
    const fullScopes = [];
    const fullOut = await runGateAsCheck({ check: 'tsc', mode: 'full', run: (_t, opts) => { fullScopes.push(opts.scope); return 2; } });
    expect(fullScopes).toEqual(['all']);
    expect(fullOut.status).toBe('error');
    expect(fullOut.detail).not.toMatch(/fallback=full/);
  });

  it('never emits a negative duration when the wall clock moves backwards', async () => {
    const realNow = Date.now;
    let calls = 0;
    Date.now = () => (calls++ === 0 ? 1000 : 500);
    try {
      const out = await runGateAsCheck({ check: 'g', mode: 'full', run: () => 0 });
      expect(out.duration_ms).toBe(0);
    } finally {
      Date.now = realNow;
    }
  });

  it('AC-CHECKADAPTER-02: exported real findings replace the synthetic placeholder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-findings-'));
    const file = path.join(dir, 'findings.json');
    fs.writeFileSync(file, JSON.stringify([
      { file: 'src/a.ts', line: 3, column: 1, severity: 'warning', rule: 'no-console', message: 'w' },
      { file: 'src/b.ts', line: 1, column: 1, severity: 'error', rule: 'semi', message: 'e' },
    ]));
    try {
      const out = await runGateAsCheck({ check: 'eslint', mode: 'incremental', findingsFile: file, run: () => 1 });
      expect(out.status).toBe('findings');
      expect(out.errors).toBe(1);
      expect(out.warnings).toBe(1);
      expect(out.findings[0]).toMatchObject({ file: 'src/a.ts', line: 3, severity: 'warning', rule: 'no-console' });
      expect(out.findings[1]).toMatchObject({ file: 'src/b.ts', severity: 'error' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
