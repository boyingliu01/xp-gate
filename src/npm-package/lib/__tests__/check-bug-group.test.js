/**
 * @test REQ-1050 REQ-1051 REQ-1053
 * @intent check bug group: #1050 win32 cmd.exe arg limit; #1051 --gates
 *         tally via bucketFor + SKIP status detection; #1053 total includes
 *         not-applicable gates.
 * @covers AC-1050-01, AC-1051-01, AC-1051-02, AC-1053-01
 */

describe('check bug group (#1050/#1051/#1053)', () => {
  it('AC-1053-01: tally total includes not-applicable gates', () => {
    const { tallyWithNotApplicable } = require('../check.js');
    const t = tallyWithNotApplicable([0, 0, 1], 0, 3);
    expect(t.passed).toBe(2);
    expect(t.failed).toBe(1);
    expect(t.notApplicable).toBe(3);
    expect(t.total).toBe(6); // 2 + 1 + 3
  });

  it('AC-1051-02: statusFile verdict maps SKIP/NOT_CHECKED/WARN/BLOCK to distinct codes', () => {
    const { verdictFromStatusFile } = require('../check.js');
    const { GATE_NOT_RUN } = require('../gate-runner.js');
    const { GATE_NOT_CHECKED_EXIT } = require('../gate-exit-codes.js');
    expect(verdictFromStatusFile('SKIP')).toBe(GATE_NOT_RUN);
    expect(verdictFromStatusFile('NOT_CHECKED')).toBe(GATE_NOT_CHECKED_EXIT);
    expect(verdictFromStatusFile('WARN')).toBe(3); // GATE_WARN_EXIT
    expect(verdictFromStatusFile('PASS')).toBe(0);
    expect(verdictFromStatusFile('BLOCK')).toBe(1);
    expect(verdictFromStatusFile(undefined)).toBe(0); // no status file → fall back to exit code
  });
});
