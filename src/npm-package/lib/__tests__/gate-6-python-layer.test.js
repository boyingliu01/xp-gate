/**
 * @test REQ-GATE6-PYTHON-LAYER
 * @intent #1206: a Python repo with architecture.yaml must get a measured Gate 6
 *         PASS from the layer checker even though archlint has no Python detector
 *         (arch returns GATE_NOT_CHECKED_EXIT); and default `check <path>` must
 *         run the same layer checker.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGate } = require('../gate-runner.js');
const { check } = require('../check.js');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-py-'));
  fs.writeFileSync(path.join(dir, 'architecture.yaml'), [
    'layers:',
    '  domain:',
    '    patterns: ["src/domain/**"]',
    '    allowedImports: ["domain"]',
    '  services:',
    '    patterns: ["src/services/**"]',
    '    allowedImports: ["domain", "services"]',
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'services'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'domain', 'a.py'), 'x = 1\n');
  fs.writeFileSync(path.join(dir, 'src', 'services', 'b.py'), 'from src.domain.a import x\n');
  return dir;
}

function makeTsViolationFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-ts-'));
  fs.writeFileSync(path.join(dir, 'architecture.yaml'), [
    'layers:',
    '  domain:',
    '    patterns: ["src/domain/**"]',
    '    allowedImports: ["domain", "shared"]',
    '    forbiddenImports: ["shared"]',
    '  shared:',
    '    patterns: ["src/shared/**"]',
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'domain', 'b.ts'), "import { a } from '../shared/a';\nexport const c = a;\n");
  fs.writeFileSync(path.join(dir, 'src', 'shared', 'a.ts'), 'export const a = 1;\n');
  return dir;
}

describe('Gate 6 Python layer verdict (#1206)', () => {
  it('returns PASS (0) when the layer checker passes even if archlint cannot measure Python', async () => {
    const dir = makeFixture(false);
    try {
      expect(await runGate('6', dir)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns FAIL (1) when the layer checker finds a violation', async () => {
    const dir = makeTsViolationFixture();
    try {
      expect(await runGate('6', dir)).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the layer checker from the default check path (#1206 phenomenon 1)', async () => {
    const dir = makeTsViolationFixture();
    try {
      expect(await check([dir])).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
