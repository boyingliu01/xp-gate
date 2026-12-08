/**
 * @test REQ-908 `xp-gate check` must render a gate verdict as WARN when the gate
 *       reported WARN, and must never drop a WARN into either `passed` or `failed`.
 * @intent The shell layer has a FOUR-state verdict machine and documents why
 *         (`githooks/lib/gate-status.sh:29-42`):
 *
 *             BLOCK > WARN > SKIP > PASS
 *
 *         "WARN says something was verified and came back imperfect, which is
 *         more informative than 'nothing happened'". The CLI summary layer kept
 *         only three of those states. Two sites:
 *
 *           1. `formatGateTally()` renders `tally.warned` when it is non-zero,
 *              but `checkAllGates()` never increments it — the field was designed
 *              and left unwired. A WARN fell into `failed`.
 *           2. `printBriefSummary()` printed the literal 'BLOCK' for every
 *              non-zero code, so a WARN was reported one severity too high.
 *
 *         Measured in the issue report (`whale-sql-audit`, 342 Java files): 149
 *         Gate-4 warnings and 90 duplicate clones came out as
 *         `10 passed / 9 skipped / 19 total` — zero warned, zero failed.
 *
 *         The tally is pure arithmetic over the codes a gate returned, so it is
 *         pinned here directly rather than through a full gate run: a test that
 *         needed a real fixture project to produce WARN would be measuring the
 *         fixture, not the summary. `gateAllGates` still has to be reached
 *         through the exported seam, which is why the counting loop lives in
 *         `tallyGateCodes`.
 *
 *         WARN is NOT a failure. `xp-gate check --all` exits 0 for it, exactly as
 *         the pre-commit chain does (WARN and SKIP both return 0 from
 *         `gate_N_run()`), so the summary changes and the exit contract does not.
 * @covers AC-908-01, AC-908-02, AC-908-03, AC-908-04
 */
const { tallyGateCodes, formatGateTally, printBriefSummary } = require('../check');

describe('#908 the CLI tally keeps all four verdicts', () => {
  test('AC-908-01: a WARN code is counted as warned, not failed', () => {
    // No pre-skipped gates here: every verdict comes from a code this test
    // supplied, so the arithmetic is the only thing under examination.
    const tally = tallyGateCodes([0, 3, 'NOT_RUN', 1]);

    expect(tally.warned).toBe(1);
    expect(tally.passed).toBe(1);
    expect(tally.skipped).toBe(1);
    expect(tally.failed).toBe(1);
    expect(tally.total).toBe(4);
  });

  test('AC-908-01b: pre-commit-only gates are counted as skipped and stay in the total', () => {
    // #568's contract: a gate the CLI cannot run is a skip, never a pass, and
    // the total still names everything the run considered.
    const tally = tallyGateCodes([0, 0], 5);

    expect(tally.skipped).toBe(5);
    expect(tally.passed).toBe(2);
    expect(tally.total).toBe(7);
  });

  test('AC-908-02: an honest run says warned in the summary line', () => {
    // The reverse judgement from the issue: fixing only the display would leave
    // the counts wrong, so both the tally AND the line are asserted.
    const line = formatGateTally(tallyGateCodes([0, 0, 3], 3));

    expect(line).toContain('1 warned');
    expect(line).not.toContain('failed');
  });

  test('AC-908-03: --changed brief renders WARN as WARN, not BLOCK', () => {
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    let failures;
    try {
      failures = printBriefSummary(
        ['a.ts'],
        ['a.ts'],
        [{ id: '3', code: 3 }, { id: '2', code: 0 }, { id: '4', code: 1 }],
        12,
      );
    } finally {
      console.log = original;
    }

    const text = lines.join('\n');
    const warnRow = text.split('\n').find((l) => /Gate 3\b/.test(l)) || '';
    expect(warnRow).toContain('WARN');
    expect(warnRow).not.toContain('BLOCK');
    // Only the genuine BLOCK counts as blocking; a WARN must not inflate it.
    expect(failures).toBe(1);
    expect(text).toMatch(/1 blocking/);
  });

  test('AC-908-04: WARN alone does not turn --all into a failure', () => {
    // The exit contract is deliberate and unchanged: WARN and SKIP both let the
    // commit through, so a summary that mentions WARN must still exit 0.
    const tally = tallyGateCodes([0, 3], 2);
    expect(tally.failed).toBe(0);
  });
});
