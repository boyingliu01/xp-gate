/**
 * @test REQ-910 three output lines must not state a conclusion their own evidence
 *       contradicts
 * @intent All three sites compute correctly and RENDER wrong — the same family as
 *         #908, one step further from the tally. In each case a state that says
 *         "nothing was measured" is spelled in the vocabulary of "measured and
 *         fine", and the conclusion line is the one a reader remembers.
 *
 *           1. test-layers: 0 paired of 0 needed printed `(100%)`. A percentage
 *              with no denominator is not a perfect score, it is no score.
 *           2. python-health: an `Issues:` block listing a warning, followed by
 *              `✅ Python environment is healthy.` — the reader cannot tell
 *              which of the two lines is the verdict.
 *           3. python-health: every tool `skipped (required)`, then
 *              `✅ ... is healthy.` `gate-status.sh` ranks SKIP above PASS
 *              precisely because "nothing verified" must not read as "verified
 *              clean"; this renderer is the place it still did.
 *
 *         Each AC pins a PURE decision function rather than driving the probes,
 *         because the defects are in the deciding, and a test that needed a
 *         machine without mypy would be measuring the machine.
 * @covers AC-910-01, AC-910-02, AC-910-03, AC-910-04
 */
import { describe, it, expect } from 'vitest';

import { pairingLine } from '../test-layers';
import { isHealthy, verdictLine } from '../python-health-verdict';

describe('#910 rendering never claims more than was measured', () => {
  it('AC-910-01: 0 of 0 pairings prints no percentage at all', () => {
    const line = pairingLine(0, 0);

    expect(line).not.toContain('%');
    expect(line).toContain('not measured');
  });

  it('AC-910-01b: a real ratio still prints a percentage', () => {
    // Reverse judgement: the fix must not silence a meaningful number.
    expect(pairingLine(3, 4)).toContain('75%');
    expect(pairingLine(4, 4)).toContain('100%');
    expect(pairingLine(0, 4)).toContain('0%');
  });

  it('AC-910-02: a run with no Python signal is not applicable, not healthy', () => {
    // `missingRequired: []` and `pythonSignal: false` is the "we did not look"
    // state. It was reported as healthy because the function returned
    // `!pythonSignal || ...` — the absence of a question scored as a pass.
    expect(isHealthy([], [], false)).toBe(false);
    expect(verdictLine(false)).toContain('not applicable');
    expect(verdictLine(false)).not.toContain('healthy');
    expect(verdictLine(false)).not.toContain('✅');
  });

  it('AC-910-03: an environment whose required tools were never probed is not healthy', () => {
    // The probe ran, decided this was not a Python project, and skipped both
    // required tools. Nothing was verified, so the verdict cannot be "verified".
    const verdict = isHealthy([], [], false);
    expect(verdict).toBe(false);
  });

  it('AC-910-04: a real Python project with its tools present IS healthy', () => {
    // Reverse judgement: the rule must not turn a genuine pass red.
    expect(isHealthy([], [], true)).toBe(true);
    expect(verdictLine(true)).toContain('healthy');
  });

  it('AC-910-04b: a missing required tool on a Python project is not healthy', () => {
    expect(isHealthy(['Required tools missing: mypy. Install: x'], [{ name: 'mypy' }], true)).toBe(false);
  });
});
