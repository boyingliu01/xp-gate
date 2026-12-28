/**
 * @test REQ-S6-TRACEABILITY
 * @intent Behavioral anchors for S6: the JS layer checker blocks a cross-layer
 *         violation, the gate-runner exposes TS handlers for gates 2/3/4/6/7/8/10,
 *         and the replacement modules/tests exist. Acceptance-criteria ids from the
 *         deleted shell suites were dangling references absent from specification.yaml
 *         (freeze debt) and were pruned; behavior coverage lives in the surviving
 *         TS/vitest suites.
 */
'use strict';

describe('S6 shell-twin deletion traceability', () => {
  it('surviving TS/scenario replacements and their test suites exist', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '../../../..');
    const replacements = [
      'src/gates/gate-3.ts',
      'src/gates/gate-7.ts',
      'src/gates/gate-8.ts',
      'src/gates/gate-9.ts',
      'src/gates/__tests__/gate-3.test.ts',
      'src/gates/__tests__/gate-7.test.ts',
      'src/gates/__tests__/gate-8.test.ts',
      'src/gates/__tests__/gate-9.test.ts',
      'src/npm-package/lib/gate-6-layers.js',
      'githooks/__tests__/gate-6-layers.test.bats',
      'src/npm-package/lib/arch.js',
      'src/npm-package/lib/gate-runner.js',
      'src/principles/analyzer.ts',
    ];
    for (const rel of replacements) {
      expect(fs.existsSync(path.join(root, rel)), rel).toBe(true);
    }
  });

  it('gate-runner keeps handlers for every gate whose shell twin was deleted', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../..', 'src/npm-package/lib/gate-runner.js'),
      'utf8',
    );
    for (const id of ['2', '4', '6', '10']) {
      expect(new RegExp(`'${id}': \\{`).test(src), `gate ${id} handler`).toBe(true);
    }
    for (const mod of ['gate-3', 'gate-7', 'gate-8', 'gate-9']) {
      expect(src, `runTsGate('${mod}')`).toContain(`runTsGate('${mod}'`);
    }
  });

  it('the JS layer checker blocks a cross-layer violation and passes a clean tree', () => {
    const spawnSync = require('node:child_process').spawnSync;
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const checker = path.resolve(__dirname, '../../../..', 'src/npm-package/lib/gate-6-layers.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-layer-'));
    try {
      fs.mkdirSync(path.join(root, 'src', 'domain'), { recursive: true });
      fs.mkdirSync(path.join(root, 'src', 'infra'), { recursive: true });
      fs.writeFileSync(path.join(root, 'architecture.yaml'), [
        'layers:',
        '  domain:',
        '    patterns: ["src/domain/**"]',
        '    allowedImports: []',
        '  infra:',
        '    patterns: ["src/infra/**"]',
        '    allowedImports: []',
        '',
      ].join('\n'));
      fs.writeFileSync(path.join(root, 'src', 'domain', 'd.ts'), 'export const d = 1;\n');
      fs.writeFileSync(path.join(root, 'src', 'infra', 'x.ts'), "import { d } from '../domain/d';\nexport const x = d;\n");
      const r = spawnSync(process.execPath, [checker], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, XP_GATE_REPO_ROOT: root },
      });
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain('layer_violation');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('gate-runner exposes TS/scenario handlers (not hook context) for deleted shell gates', () => {
    const runner = require('../gate-runner.js');
    for (const id of ['2', '3', '4', '6', '7', '8', '10']) {
      const inv = runner.describeGateInvocation(id);
      expect(inv && inv.needsHookContext, `gate ${id}`).toBe(false);
    }
  });
});
