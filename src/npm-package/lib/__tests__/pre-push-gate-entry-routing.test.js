/**
 * @test REQ-CHECK-SCENARIO
 * @intent A push-only gate that has a bash entry body (gate-entries/gate-<id>-entry.sh,
 *         e.g. gate S) runs through the same gate-entry-runner as pre-commit gates —
 *         no pre-push hook spawn and no XP_GATE_PREPUSH_GATE selector. A push-only
 *         gate without an entry body keeps the hook-spawn path.
 * @covers AC-CHECKSCENARIO-PREPUSH-ENTRY-01
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const checkModule = require('../check.js');
const gateRunner = require('../gate-runner.js');

function makeRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-route-'));
  const g = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: tmp, encoding: 'utf8' }).trim();
  g('init', '-q');
  g('config', 'user.email', 't@test.example');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  fs.writeFileSync(path.join(tmp, 'b.ts'), 'export const b = 2;\n');
  g('add', '.'); g('commit', '-q', '-m', 'change');
  return tmp;
}

describe('REQ-CHECK-SCENARIO pre-push gate routing', () => {
  it('AC-CHECKSCENARIO-PREPUSH-ENTRY-01: a push-only gate with a bash entry runs via runBashGate, not the hook spawn', async () => {
    const tmp = makeRepo();
    const calls = [];
    const original = gateRunner.runBashGate;
    const cp = require('node:child_process');
    const originalSpawn = cp.spawnSync;
    let hookSpawns = 0;
    cp.spawnSync = (...args) => {
      if (String(args[0]).includes('pre-push')) hookSpawns += 1;
      return { status: 0, stdout: '', stderr: '' };
    };
    gateRunner.runBashGate = (id) => { calls.push(String(id)); return 0; };
    try {
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'S' });
      expect(calls).toContain('S');
      expect(hookSpawns).toBe(0);

      calls.length = 0; hookSpawns = 0;
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'MP' });
      expect(calls).toContain('MP');
      expect(hookSpawns).toBe(0);

      calls.length = 0; hookSpawns = 0;
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'UI' });
      expect(calls).toContain('UI');
      expect(hookSpawns).toBe(0);

      calls.length = 0; hookSpawns = 0;
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'ML' });
      expect(calls).toContain('ML');
      expect(hookSpawns).toBe(0);

      calls.length = 0; hookSpawns = 0;
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'MW' });
      expect(calls).toContain('MW');
      expect(hookSpawns).toBe(0);

      calls.length = 0; hookSpawns = 0;
      await checkModule.runScenario('pre-push', tmp, { onlyGate: 'M' });
      expect(calls).toContain('M');
      expect(hookSpawns).toBe(0);
    } finally {
      gateRunner.runBashGate = original;
      cp.spawnSync = originalSpawn;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
