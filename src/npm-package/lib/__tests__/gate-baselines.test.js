/**
 * @test REQ-S4-BASELINES
 * @intent One manifest owns every baseline path; analysis owners and shell
 *         gates reference the same names so a rename cannot drift.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BASELINE_FILES } = require('../gate-baselines.js');

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

describe('baseline path manifest', () => {
  it('lists the required baseline paths', () => {
    expect(BASELINE_FILES.lint).toBe('.xp-gate/lint-baseline.json');
    expect(BASELINE_FILES.ccn).toBe('.ccn-baseline.json');
    expect(BASELINE_FILES.architecture).toBe('.architecture-baseline.json');
    expect(BASELINE_FILES.layer).toBe('.layer-baseline.json');
    expect(BASELINE_FILES.compiler).toBe('.xp-gate/compiler-warnings-baseline.json');
  });

  it('analysis owners reference the manifest instead of their own literals', () => {
    expect(read('src/npm-package/lib/arch.js')).toContain('BASELINE_FILES.architecture');
    expect(read('src/npm-package/lib/arch.js')).toContain('BASELINE_FILES.layerContract');
    expect(read('src/npm-package/lib/baseline.js')).toContain('BASELINE_FILES.lint');
    expect(read('src/npm-package/lib/gate-6-layers.js')).toContain("'.layer-baseline.json'");
    expect(read('src/npm-package/lib/language-capability-surfaces.js')).toContain('BASELINE_FILES.ccn');
    expect(read('src/npm-package/lib/gate-coverage.js')).toContain('BASELINE_FILES.warnings');
    expect(read('src/npm-package/lib/gate-coverage.js')).toContain('BASELINE_FILES.cognitive');
  });

  it('shell gates use paths present in the manifest', () => {
    const shellFiles = [
      'githooks/gate-13-compiler-strictness.sh',
      'githooks/gate-entries/gate-1-entry.sh',
      'githooks/gate-entries/gate-5-entry.sh',
    ];
    const known = new Set(Object.values(BASELINE_FILES));
    for (const file of shellFiles) {
      const text = read(file);
      for (const match of text.matchAll(/[A-Za-z0-9._/-]*baseline[A-Za-z0-9._-]*\.(?:json|raw-off-disabled)/g)) {
        const literal = match[0].replace(/^\.\//, '');
        if (literal.endsWith('.json') || literal.endsWith('.raw-off-disabled')) {
          expect(known.has(literal), `${file}: ${literal}`).toBe(true);
        }
      }
    }
  });

  it('fails closed on layer-baseline overrides outside the manifest path', () => {
    const { layerBaselineOverrideError, runLayerChecker } = require('../gate-runner.js');
    const os = require('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-layer-override-'));
    const previous = process.env.XP_GATE_LAYER_BASELINE;
    try {
      fs.writeFileSync(path.join(tmp, 'architecture.yaml'), 'layers:\n  a:\n    patterns: ["src/**"]\n');
      process.env.XP_GATE_LAYER_BASELINE = '/tmp/evil/.layer-baseline.json';
      expect(layerBaselineOverrideError('/repo')).toContain('does not match');
      expect(runLayerChecker(tmp)).toBe(2);
      process.env.XP_GATE_LAYER_BASELINE = '.layer-baseline.json';
      expect(layerBaselineOverrideError('/repo')).toBe('');
    } finally {
      if (previous === undefined) delete process.env.XP_GATE_LAYER_BASELINE;
      else process.env.XP_GATE_LAYER_BASELINE = previous;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
