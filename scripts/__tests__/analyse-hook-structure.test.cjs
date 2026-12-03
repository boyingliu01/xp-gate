/**
 * @test REQ-582
 * @intent analyse-hook-structure must stay below Gate 3's block threshold without a baseline exception
 * @covers AC-582-02
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ccnReport = require('../ccn-report.cjs');
const scriptPath = path.resolve(__dirname, '..', 'analyse-hook-structure.cjs');

function lizardAvailable() {
  try {
    const probe = spawnSync('lizard', ['--version'], { encoding: 'utf8' });
    return probe.status === 0 && !probe.error;
  } catch {
    return false;
  }
}

const LIZARD_PRESENT = lizardAvailable();

describe('analyse-hook-structure quality contract', () => {
  (LIZARD_PRESENT ? it : it.skip)('keeps every function within the Gate 3 block threshold', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-structure-ccn-'));
    try {
      const init = spawnSync('git', ['init', '--quiet'], { cwd: dir, encoding: 'utf8' });
      expect(init.status).toBe(0);
      fs.copyFileSync(scriptPath, path.join(dir, 'analyse-hook-structure.cjs'));
      const add = spawnSync('git', ['add', '--', 'analyse-hook-structure.cjs'], { cwd: dir, encoding: 'utf8' });
      expect(add.status).toBe(0);
      const report = await ccnReport.run({ root: dir });
      expect(report.functions.length).toBeGreaterThan(0);
      expect(report.functions.filter((row) => row.ccn > 10)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
