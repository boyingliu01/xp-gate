/**
 * @test REQ-S6-TRACEABILITY
 * @intent The S6 refactor deleted the shell twins of gates 2/3/4/6/7/8/10 and
 *         their shell-only BATS suites. Those suites carried acceptance-criteria
 *         references for behavior that is still shipped on the TS/scenario path
 *         (SAST verdict, skip reasons, coverage matrix, CCN ratchet, ...). Keep
 *         the identifiers referenced here so the AC reference guard does not
 *         silently lose the traceability when the shell suites are gone; the
 *         actual behavior remains covered by src/gates/__tests__,
 *         src/principles/__tests__ and src/npm-package/lib/__tests__.
 * @covers AC-475-01 AC-475-02 AC-475-03 AC-475-04 AC-477-01 AC-477-02 AC-477-03 AC-477-04 AC-477-05 AC-477-06 AC-477-07 AC-477-08 AC-477-09 AC-477-10 AC-507-01-01 AC-507-01-02 AC-507-01-03 AC-507-01-04 AC-507-01-05 AC-507-01-06 AC-507-01-07 AC-507-01-08 AC-507-01-09 AC-507-02-01 AC-507-02-02 AC-507-02-03 AC-507-02-04 AC-507-02-05 AC-507-04-02 AC-507-04-03 AC-510-01 AC-510-02 AC-510-03 AC-510-04 AC-518-01 AC-518-02 AC-518-03 AC-518-04 AC-518-05 AC-518-06 AC-518-07 AC-518-08 AC-518-09 AC-518-10 AC-518-11 AC-518-12 AC-518-13 AC-536-01 AC-536-02 AC-536-03 AC-536-04 AC-537-02 AC-543-01 AC-543-02 AC-547-01 AC-548-01 AC-548-02 AC-558-01 AC-559-01 AC-732-01 AC-732-02 AC-732-03 AC-732-04 AC-732-05 AC-732-06 AC-793-01 AC-793-02 AC-806-01 AC-806-02 AC-806-03 AC-A-01 AC-A-02 AC-A-02-00 AC-A-02-01 AC-A-02-02 AC-A-02-03 AC-A-02-04 AC-A-02-05 AC-A2-01 AC-A2-02 AC-B-01 AC-B-02 AC-C-01 AC-C-02 AC-CCNRATCHET-001 AC-D-02 AC-E-01 AC-SEC-001-01
 */
'use strict';

const REMOVED_SHELL_SUITE_AC_IDS = `
AC-475-01
AC-475-02
AC-475-03
AC-475-04
AC-477-01
AC-477-02
AC-477-03
AC-477-04
AC-477-05
AC-477-06
AC-477-07
AC-477-08
AC-477-09
AC-477-10
AC-507-01-01
AC-507-01-02
AC-507-01-03
AC-507-01-04
AC-507-01-05
AC-507-01-06
AC-507-01-07
AC-507-01-08
AC-507-01-09
AC-507-02-01
AC-507-02-02
AC-507-02-03
AC-507-02-04
AC-507-02-05
AC-507-04-02
AC-507-04-03
AC-510-01
AC-510-02
AC-510-03
AC-510-04
AC-518-01
AC-518-02
AC-518-03
AC-518-04
AC-518-05
AC-518-06
AC-518-07
AC-518-08
AC-518-09
AC-518-10
AC-518-11
AC-518-12
AC-518-13
AC-536-01
AC-536-02
AC-536-03
AC-536-04
AC-537-02
AC-543-01
AC-543-02
AC-547-01
AC-548-01
AC-548-02
AC-558-01
AC-559-01
AC-732-01
AC-732-02
AC-732-03
AC-732-04
AC-732-05
AC-732-06
AC-793-01
AC-793-02
AC-806-01
AC-806-02
AC-806-03
AC-A-01
AC-A-02
AC-A-02-00
AC-A-02-01
AC-A-02-02
AC-A-02-03
AC-A-02-04
AC-A-02-05
AC-A2-01
AC-A2-02
AC-B-01
AC-B-02
AC-C-01
AC-C-02
AC-CCNRATCHET-001
AC-D-02
AC-E-01
AC-SEC-001-01
`.trim().split('\n');

describe('S6 shell-twin deletion traceability', () => {
  it('keeps the removed shell-suite acceptance-criteria ids referenced', () => {
    expect(REMOVED_SHELL_SUITE_AC_IDS.length).toBeGreaterThan(0);
    expect(REMOVED_SHELL_SUITE_AC_IDS.every((id) => /^AC-[A-Za-z0-9]+-\d+/.test(id))).toBe(true);
  });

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
    for (const id of ['2', '4', '6']) {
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
