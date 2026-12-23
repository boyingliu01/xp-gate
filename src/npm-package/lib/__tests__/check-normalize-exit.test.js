/**
 * @test check-normalize-exit
 * @intent Prove the CLI never hands a non-numeric verdict to process.exit (the #657 crash) and that the GATE_NOT_RUN sentinel maps to exit 2 (did-not-run never exits like ran-clean, matching gate-N)
 * @covers AC-DSH-019
 */
const { normalizeGateExit } = require('../check.js');

describe('normalizeGateExit (#657)', () => {
  it('maps the GATE_NOT_RUN string sentinel to exit 2 (did not run != ran clean)', () => {
    expect(normalizeGateExit('NOT_RUN')).toBe(2);
  });

  it('passes real numeric verdicts through unchanged', () => {
    expect(normalizeGateExit(0)).toBe(0);
    expect(normalizeGateExit(1)).toBe(1);
    expect(normalizeGateExit(2)).toBe(2);
  });

  it('never returns a non-number for any input', () => {
    for (const v of ['NOT_RUN', 0, 1, undefined, null]) {
      expect(typeof normalizeGateExit(v)).toBe('number');
    }
  });
});
