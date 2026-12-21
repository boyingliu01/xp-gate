/**
 * @test REQ-GATE
 * @intent Gate exit-code tallying and verdict rendering were split from check.js
 *         to keep that CLI under the file-size ceiling. Verify the extracted
 *         pure functions preserve their tally/verdict behavior.
 * @covers AC-GATE-TALLY
 */
const assert = require('node:assert/strict');
const {
  formatGateTally, tallyGateCodes, tallyWithNotApplicable, verdictFromStatusFile,
} = require('./check-tally.js');

describe('check-tally (extracted from check.js)', () => {
  it('tallyGateCodes buckets exit codes correctly', () => {
    const t = tallyGateCodes([0, 0, 3, 1]);
    assert.equal(t.passed, 2);
    assert.equal(t.warned, 1);
    assert.equal(t.failed, 1);
    assert.equal(t.total, 4);
  });
  it('tallyWithNotApplicable includes not-applicable in total', () => {
    const t = tallyWithNotApplicable([0, 3], 2, 3);
    assert.equal(t.notApplicable, 3);
    assert.equal(t.total, 7);
  });
  it('verdictFromStatusFile maps status strings', () => {
    assert.equal(verdictFromStatusFile('SKIP'), 'NOT_RUN');
    assert.equal(verdictFromStatusFile('WARN'), 3);
    assert.equal(verdictFromStatusFile('BLOCK'), 1);
    assert.equal(verdictFromStatusFile(undefined), 0);
  });
  it('formatGateTally renders a readable line', () => {
    const line = formatGateTally({ passed: 2, failed: 1, warned: 0, skipped: 0, notChecked: 0, total: 3 });
    assert.match(line, /2 passed/);
    assert.match(line, /1 failed/);
    assert.match(line, /3 total/);
  });
});
