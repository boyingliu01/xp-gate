/**
 * @test REQ-REF-01
 * @intent Raw/policy-off inventory must not let a malformed layer baseline
 *         suppress or fail the layer scan; gated mode keeps fail-closed on a
 *         malformed baseline.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CHECKER = path.join(__dirname, '..', 'gate-6-layers.js');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-layer-raw-'));
  fs.writeFileSync(path.join(dir, 'architecture.yaml'), [
    'version: 1',
    'layers:',
    '  domain:',
    '    pattern: "src/domain/**"',
    '    allowedImports: []',
    '    forbiddenImports: ["src/infrastructure/**"]',
    '  infrastructure:',
    '    pattern: "src/infrastructure/**"',
    '    allowedImports: ["src/domain/**"]',
    '    forbiddenImports: []',
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'infrastructure'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'infrastructure', 'db.js'), 'export const db = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'domain', 'a.js'), "import { db } from '../infrastructure/db.js';\n");
  fs.writeFileSync(path.join(dir, '.layer-baseline.json'), '{bad json');
  return dir;
}

function run(dir, env) {
  return spawnSync(process.execPath, [CHECKER], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, XP_GATE_LAYER_CONFIG: 'architecture.yaml', XP_GATE_LAYER_BASELINE: '.layer-baseline.json', ...env },
  });
}

describe('gate-6-layers raw vs gated baseline handling', () => {
  it('gated mode fails closed on a malformed baseline', () => {
    const dir = fixture();
    const r = run(dir, { XP_GATE_POLICY_MODE: 'on' });
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain('layer_baseline_unreadable');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('raw mode ignores the malformed baseline and reports the violation', () => {
    const dir = fixture();
    const r = run(dir, { XP_GATE_POLICY_MODE: 'off' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('layer violation');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('treats require(require.resolve(staticString, opts)) as a static specifier', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-layer-resolve-'));
    fs.writeFileSync(path.join(dir, 'architecture.yaml'), [
      'version: 1',
      'layers:',
      '  domain:',
      '    pattern: "src/domain/**"',
      '    allowedImports: []',
      '    forbiddenImports: []',
      '',
    ].join('\n'));
    fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'domain', 'a.js'),
      "const yaml = require(require.resolve('js-yaml', { paths: ['/tmp'] }));\n",
    );
    const r = run(dir, {});
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).not.toContain('computed dynamic import');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
