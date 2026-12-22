/**
 * @test REQ-539-POC
 * @intent The #539 offline replay evaluation must stay rerunnable: the grep-only
 *         path (no model, no third-party deps) prints the agreement numbers and
 *         the sample set keeps the three annotated tiers. A PoC whose script
 *         rots is not evidence.
 * @covers AC-539-POC-01
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const POC_DIR = path.join(REPO_ROOT, 'docs', 'analysis', '2026-12-22-mock-density-decision-model');
const SCRIPT = path.join(POC_DIR, 'eval.py');

describe('#539 mock-density decision-model PoC', () => {
  it('AC-539-POC-01: grep-only evaluation runs and reports agreement', () => {
    const result = spawnSync('python3', [SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('samples: 22');
    expect(result.stdout).toMatch(/grep agreement: \d+\.\d+%/);
    expect(result.stdout).toContain('grep confusion:');
  });

  it('AC-539-POC-01: the sample set keeps all three annotated tiers', () => {
    const lines = fs.readFileSync(path.join(POC_DIR, 'samples.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const tiers = new Set(lines.map((s) => s.tier));
    expect(lines.length).toBe(22);
    expect([...tiers].sort()).toEqual(['A', 'B', 'C']);
    for (const s of lines) {
      expect(fs.existsSync(path.join(REPO_ROOT, s.path)), s.path).toBe(true);
    }
  });
});
