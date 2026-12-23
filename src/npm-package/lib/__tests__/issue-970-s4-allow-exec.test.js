/**
 * @test REQ-970-S4 (superseded by the gate-system refactor design)
 *
 * @intent The old model made execution-capable gates skip without --allow-exec.
 *         The refactor's `check --all` is a report that runs every registered
 *         check in full mode (including tests/build/coverage/mutation) and exits
 *         0; `--allow-exec` remains accepted as a compatibility flag but no
 *         longer gates execution. Scopes keep recording which gates execute
 *         project code, so a future policy can still opt out deliberately.
 *
 * @covers AC-970-04, AC-970-05, AC-970-06
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const identity = require('../gate-identity.js');

/** Gates whose `full` scope executes project code. */
const EXEC_GATES = ['5', '9', 'python-health', 'test-layers', 'pbt'];

describe('REQ-970-S4 execution-capable scopes and --all report', () => {
  it('AC-970-04: the execution-capable gates are still marked in the scope table', () => {
    const scopes = identity.loadGateScopes(identity.loadRegistry().text);
    const missing = [];
    for (const id of EXEC_GATES) {
      const entry = scopes.get(id);
      if (!entry) { missing.push(`${id} (absent)`); continue; }
      if (entry.full !== 'all *') missing.push(`${id} (${entry.full})`);
    }
    expect(missing).toEqual([]);
  });

  it('AC-970-04: --all no longer skips execution-capable gates without --allow-exec', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js'), 'utf8');
    expect(src).not.toContain('requires --allow-exec');
    expect(src).not.toMatch(/full === 'all \*' && !allowExec/);
  });

  it('AC-970-05: --allow-exec is still a recognised flag', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js'), 'utf8');
    expect(src).toContain('--allow-exec');
  });

  it('AC-970-06: the summary names the counts it distinguishes', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js'), 'utf8');
    expect(src).toMatch(/not-applicable|notApplicable/);
  });

  it('AC-970-06 (reverse): a gate that does NOT execute project code keeps a plain scope', () => {
    const scopes = identity.loadGateScopes(identity.loadRegistry().text);
    const g2 = scopes.get('2');
    expect(g2.full).toBe('all');
  });
});
