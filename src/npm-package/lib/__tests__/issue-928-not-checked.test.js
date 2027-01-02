/**
 * @test REQ-928 A gate that could not look is counted, rendered and summarised
 *       differently from one that looked and found something to warn about.
 * @intent The review of this design (round 5) rejected a fixture that only proved
 *         the two counts differ: "it does not prove final report, sorting, and
 *         exit decision consume the bucket". These cases follow the number all
 *         the way to the rendered line.
 *
 *         The defect being prevented is #830: no adapter for the language, and
 *         G-TEST/G-COVERAGE printed
 *
 *             ✅ PASSED - No rust adapter found for tests, assuming none to run.
 *
 *         A full run of zero tests, reported as a pass. #903 recorded the same
 *         shape under a different name ("PARTIAL_TEST_RUN recorded as PASS --
 *         #554/#800/#830 same family").
 *
 *         NOT_CHECKED is not a failure: the author of the commit cannot install
 *         an adapter that does not exist yet. It exits 0 like WARN does, and
 *         appears in the tally so the gap is visible rather than folded away.
 * @covers AC-928-08, AC-928-09, AC-928-10
 */
const { Date } = globalThis;

const { tallyGateCodes, formatGateTally } = require('../check');
const { GATE_NOT_RUN } = require('../gate-runner');

/** The exit code a shell gate returns when it could not check the project. */
const NOT_CHECKED_EXIT = 4;

describe('#928 an unverified gate is not a pass and not a warning', () => {
  it('AC-928-08: NOT_CHECKED lands in its own bucket, not in passed/warned/failed/skipped', () => {
    const tally = tallyGateCodes([0, NOT_CHECKED_EXIT]);

    expect(tally.notChecked).toBe(1);
    expect(tally.passed).toBe(1);
    // The collapse this prevents: any of these being 1 would hide the gap.
    expect(tally.warned).toBe(0);
    expect(tally.failed).toBe(0);
    expect(tally.skipped).toBe(0);
  })

  it('AC-928-09: the rendered line names it, and calls the run partial', () => {
    const line = formatGateTally(tallyGateCodes([0, NOT_CHECKED_EXIT]));

    expect(line).toContain('not-checked');
    expect(line).toContain('partial');
  })

  it('AC-928-10: WARN and NOT_CHECKED render differently from the same totals', () => {
    // Reverse judgement. Both are non-blocking and both are "we are not clean",
    // so a renderer that merged them would still look plausible.
    const warned = formatGateTally(tallyGateCodes([0, 3]));
    const notChecked = formatGateTally(tallyGateCodes([0, NOT_CHECKED_EXIT]));

    expect(warned).not.toBe(notChecked);
    expect(warned).toContain('warned');
    expect(notChecked).not.toContain('warned');
  })

  it('AC-928-11: a clean run says nothing about not-checked', () => {
    // Anti-noise: the word must not appear when every gate looked.
    const line = formatGateTally(tallyGateCodes([0, 0]));
    expect(line).not.toContain('not-checked');
  })

  it('AC-928-12: skipped gates are still counted separately from not-checked', () => {
    const tally = tallyGateCodes([GATE_NOT_RUN, NOT_CHECKED_EXIT]);
    expect(tally.skipped).toBe(1);
    expect(tally.notChecked).toBe(1);
  })
})
