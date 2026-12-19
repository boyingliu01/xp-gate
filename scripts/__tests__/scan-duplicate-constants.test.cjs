/**
 * @test REQ-927-L1
 * @intent The L1 duplicate-constant diagnostic must remain runnable after the
 *         isScannableFile / recordDeclaration extraction; it is a diagnostic,
 *         not a gate, so the contract is "runs cleanly and reports a header".
 * @covers AC-927-L1-01
 */
'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '..', '..', 'docs', 'analysis', 'scan-duplicate-constants.mjs');

describe('scan-duplicate-constants L1 diagnostic', () => {
  it('AC-927-L1-01: runs cleanly and prints the scan header', () => {
    const result = spawnSync(process.execPath, [SCRIPT], {
      cwd: path.resolve(__dirname, '..', '..'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('L1:');
    expect(result.stdout).toContain('跨文件重复常量');
  });
});
