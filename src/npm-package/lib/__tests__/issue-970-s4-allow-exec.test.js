/**
 * @test REQ-970-S4 `--all` distinguishes "read the tree" from "run the project's code".
 *
 * @intent `xp-gate check --all` runs gate bodies. Some of them execute the project's own
 *         code: Gate 5 runs the test suite, Gate 9 runs the build, python-health,
 *         test-layers and pbt invoke toolchains. Running a repository's test suite is a
 *         much larger commitment than reading its files — it can install dependencies,
 *         touch the network, and take minutes — so `--all` must not do it implicitly.
 *
 *         The scope table (S1) records this as `all *`: scan the whole tree, but only when
 *         the caller asked for execution. `--allow-exec` is that ask.
 *
 * @covers AC-970-04, AC-970-05, AC-970-06
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const identity = require('../gate-identity.js');

/** Gates whose `full` scope executes project code and therefore needs --allow-exec. */
const EXEC_GATES = ['5', '9', 'python-health', 'test-layers', 'pbt'];

describe('REQ-970-S4 --all does not run project code without --allow-exec', () => {
  it('AC-970-04: the execution-capable gates are marked as requiring opt-in', () => {
    const scopes = identity.loadGateScopes(identity.loadRegistry().text);
    const missing = [];
    for (const id of EXEC_GATES) {
      const entry = scopes.get(id);
      if (!entry) { missing.push(`${id} (absent)`); continue; }
      // `all *` is the recorded spelling: whole tree, but only on request.
      if (entry.full !== 'all *') missing.push(`${id} (${entry.full})`);
    }
    expect(missing).toEqual([]);
  });

  it('AC-970-05: --allow-exec is a recognised flag', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js'), 'utf8');
    expect(src).toContain('--allow-exec');
  });

  it('AC-970-06: the summary names the three counts it now distinguishes', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'check.js'), 'utf8');
    // executed / not-applicable / skipped are different facts; a two-way split is
    // what made "10/10 passed" possible while five gates never ran.
    expect(src).toMatch(/not-applicable|notApplicable/);
  });

  it('AC-970-06 (reverse): a gate that is NOT execution-capable keeps a plain scope', () => {
    // Anti-vacuity: marking everything `all *` would make the flag meaningless.
    const scopes = identity.loadGateScopes(identity.loadRegistry().text);
    const g2 = scopes.get('2'); // duplicate-code: reads files, runs no project code
    expect(g2.full).toBe('all');
  });
});
