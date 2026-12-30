/**
 * @test REQ-REF-01
 * @intent `check --all` is a raw inventory while git scenarios are gated. The
 *         mode must be explicit, restored after each run, and a failing check
 *         with warning-only exported findings must not vanish from gate-policy
 *         in gated mode nor invent an error in raw mode.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withPolicyMode, isPolicyOff, ENV_NAME } = require('../gate-policy-mode.js');
const { runGateAsCheck } = require('../check-runner.js');

describe('policy mode contract', () => {
  const previous = process.env[ENV_NAME];

  afterEach(() => {
    if (previous === undefined) delete process.env[ENV_NAME];
    else process.env[ENV_NAME] = previous;
  });

  it('defaults to gated and allows an explicit raw window that is restored', async () => {
    delete process.env[ENV_NAME];
    expect(isPolicyOff()).toBe(false);
    await withPolicyMode('off', async () => {
      expect(process.env[ENV_NAME]).toBe('off');
      expect(isPolicyOff()).toBe(true);
    });
    expect(process.env[ENV_NAME]).toBeUndefined();
  });

  it('restores the previous value even when the wrapped function throws', async () => {
    process.env[ENV_NAME] = 'on';
    await expect(withPolicyMode('off', async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(process.env[ENV_NAME]).toBe('on');
  });

  it('gated finding with warnings-only export still yields an error finding', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-policy-mode-'));
    const findingsFile = path.join(dir, 'findings.json');
    fs.writeFileSync(findingsFile, JSON.stringify([
      { file: 'src/a.ts', line: 1, column: 1, severity: 'warning', rule: 'eslint', message: 'warn' },
    ]));
    delete process.env[ENV_NAME];
    const result = await runGateAsCheck({
      check: 'eslint',
      mode: 'incremental',
      target: dir,
      findingsFile,
      run: async () => 1,
    });
    expect(result.status).toBe('findings');
    expect(result.errors).toBe(1);
    expect(result.findings.length).toBe(2);
    expect(result.findings.some((f) => f.severity === 'error' && f.rule === 'gate-failure')).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('raw mode keeps warning-only findings without inventing an error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-policy-mode-'));
    const findingsFile = path.join(dir, 'findings.json');
    fs.writeFileSync(findingsFile, JSON.stringify([
      { file: 'src/a.ts', line: 1, column: 1, severity: 'warning', rule: 'eslint', message: 'warn' },
    ]));
    const result = await withPolicyMode('off', () => runGateAsCheck({
      check: 'eslint',
      mode: 'incremental',
      target: dir,
      findingsFile,
      run: async () => 1,
    }));
    expect(result.status).toBe('findings');
    expect(result.errors).toBe(0);
    expect(result.warnings).toBe(1);
    expect(result.findings.length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
