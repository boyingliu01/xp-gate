/**
 * @test REQ-GATE6-SCENARIO-LAYER
 * @intent The scenario path's gate 6 (architecture) must enforce declared layer
 *         boundaries exactly like the pre-commit hook entry: `arch.js` alone
 *         only runs archlint's generic smells and its layer_violation detector
 *         is a measured no-op (#686/#728), so a layer violation was reported
 *         clean by `check --scenario pre-commit` while the hook blocked it.
 *         The scenario handler must invoke the same `gate-6-layers.sh` checker
 *         and map its verdict (0/1/2/3) like the hook's entry does.
 * @covers AC-GATE6-SCENARIO-LAYER-01 AC-GATE6-SCENARIO-LAYER-02
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { runGate } = require('../gate-runner.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CHECKER = path.join(REPO_ROOT, 'src', 'npm-package', 'lib', 'gate-6-layers.js');

function writeFixture(dir) {
  fs.writeFileSync(path.join(dir, 'architecture.yaml'), [
    'layers:',
    '  domain:',
    '    patterns: ["src/domain/**"]',
    '    allowedImports: ["shared"]',
    '    forbiddenImports: ["shared"]',
    '  shared:',
    '    patterns: ["src/shared/**"]',
  ].join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'domain', 'b.ts'), "import { a } from '../shared/a';\nexport const c = a;\n");
  fs.writeFileSync(path.join(dir, 'src', 'shared', 'a.ts'), 'export const a = 1;\n');
}

describe('REQ-GATE6-SCENARIO-LAYER scenario gate 6 enforces layer boundaries', () => {
  it('AC-GATE6-SCENARIO-LAYER-01: a staged layer violation is reported as failing by runGate(6, {scope:diff})', { timeout: 120000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-scn-layer-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
      writeFixture(dir);
      execFileSync('git', ['add', '-A'], { cwd: dir });
      const code = await runGate('6', dir, { scope: 'diff' });
      expect(code).not.toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-GATE6-SCENARIO-LAYER-02: the checker script itself blocks the same fixture (anti-vacuity)', { timeout: 60000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-scn-layer2-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      writeFixture(dir);
      const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain('layer_violation_forbidden_import');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
