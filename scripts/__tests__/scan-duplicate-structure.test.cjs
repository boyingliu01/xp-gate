/**
 * @test REQ-927-L2
 * @intent The L2 duplicate-structure diagnostic must remain runnable after the
 *         isScannableFile extraction; it is a diagnostic, not a gate, so the
 *         contract is "runs cleanly and reports a header".
 * @covers AC-927-L2-01
 */
'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '..', '..', 'docs', 'analysis', 'scan-duplicate-structure.cjs');

describe('scan-duplicate-structure L2 diagnostic', () => {
  it('AC-927-L2-01: runs cleanly and prints the scan header', () => {
    const result = spawnSync(process.execPath, [SCRIPT], {
      cwd: path.resolve(__dirname, '..', '..'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('L2:');
    expect(result.stdout).toContain('结构重复');
  });
});
