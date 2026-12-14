/**
 * @test REQ-967 A clipped output that still parses must not yield a precise count.
 * @intent #953 (2188cfde) taught Gate 3 to notice that its own output had been
 *         clipped, but placed the check INSIDE `if (!counts.analysed)`, so it
 *         only fired when clipping left nothing parseable at all. Measured on
 *         vscode (11,617 sources): lizard's true figure was 17,643 functions
 *         over CCN 5, and the gate printed
 *
 *             ❌ BLOCKED - 14113 functions with CCN > 5 found.
 *
 *         -- 20% short, with no marker. The cause was that the TS gate passes
 *         ABSOLUTE paths, which appear twice per CSV row, so the output crossed
 *         the buffer where the shell gate's would not have.
 *
 *         A number 20% too low that looks exact is worse than "not measured": it
 *         is the mirror image of #960 (that one counts node_modules as project
 *         code) and, like it, does not disclose itself. Raising the buffer only
 *         moves the threshold; the next larger repository reproduces it. The
 *         shell gate has batched its argv for years (githooks/gate-3.sh,
 *         `lizard_batches`) and the TS gate never followed.
 * @covers AC-967-01, AC-967-02, AC-967-03, AC-967-04
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const spawnMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnMock(...args),
}));

import { buildComplexityVerdict, countCcnWarnings, planLizardBatches, runLizardCsv } from '../gate-3';

/** One lizard CSV row (nlocs, CCN, tokens, PARAM, length, location, file, name, start, end). */
function row(ccn: number, file = 'src/a.ts'): string {
  return `1,${ccn},3,0,10,"fn@1-2@(a)","${file}","fn",1,2`;
}

/** A spawn result carrying a CSV payload. */
function spawnCsv(csv: string) {
  return { status: 0, stdout: csv, stderr: '', signal: null, error: undefined };
}

/** Files to batch, long enough that the budget forces a split. */
const MANY_FILES = Array.from({ length: 40 }, (_, i) => `src/very/long/path/module-${i}.ts`);

describe('#967 a truncated run must not report a precise count', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    delete process.env.XP_GATE_LIZARD_ARGV_BUDGET;
  })

  afterEach(() => {
    // Leaving the budget set makes a LATER suite's "one invocation" assertion measure this
    // test's leftover instead of the default (#968 caught exactly that).
    delete process.env.XP_GATE_LIZARD_ARGV_BUDGET;
  })

  it('AC-967-01: rows parsed from clipped output are reported as a lower bound, not a count', () => {
    const partial = [row(7), row(9)].join('\n');
    const verdict = buildComplexityVerdict({ warnings: 2, analysed: true }, partial, true);
    const text = verdict.messages.join('\n');

    // The violations are real, so this still blocks -- but the number is a floor.
    expect(verdict.status).toBe('FAIL');
    expect(text).toMatch(/truncat/i);
    expect(text).toMatch(/at least 2/i);
    // The exact, unqualified claim is the defect being fixed.
    expect(text).not.toContain('BLOCKED - 2 functions with CCN > 5 found.');
  })

  it('AC-967-01: clipped output with no violation yet is not a pass', () => {
    // "Nothing over the threshold in the part we kept" cannot certify the rest.
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: true }, row(3), true);

    expect(verdict.status).not.toBe('PASS');
    expect(verdict.messages.join('\n')).toMatch(/truncat/i);
  })

  it('AC-967-02: every file lands in exactly one batch, and no batch exceeds the budget', () => {
    const batches = planLizardBatches(MANY_FILES, 120);

    expect(batches.length).toBeGreaterThan(1);
    // Concatenating the batches must reproduce the input: no file dropped, none
    // checked twice, order preserved (lizard output order is stable input order).
    expect(batches.flat()).toEqual(MANY_FILES);
    for (const batch of batches) {
      const size = batch.reduce((n, f) => n + f.length + 1, 0);
      // A single path larger than the budget is still allowed its own batch;
      // dropping it would silently skip a file.
      expect(size <= 120 || batch.length === 1).toBe(true);
    }
  })

  it('AC-967-02: a batched run counts the same violations an unclipped run would', () => {
    spawnMock.mockImplementation((_cmd: unknown, args: string[]) => {
      const fileArgs = args.filter((a) => a.startsWith('src/'));
      // One above-threshold function per file, so the total is the file count.
      return spawnCsv(fileArgs.map((f) => row(7, f)).join('\n'));
    });
    process.env.XP_GATE_LIZARD_ARGV_BUDGET = '120';

    const { output, truncated } = runLizardCsv('lizard', [], MANY_FILES, process.cwd());

    // More than one lizard process ran -- otherwise batching is untested.
    expect(spawnMock.mock.calls.length).toBeGreaterThan(1);
    expect(truncated).toBe(false);
    expect(countCcnWarnings(output).warnings).toBe(MANY_FILES.length);
  })

  it('AC-967-03: nothing parseable and clipped still blames the buffer (not the tool)', () => {
    const verdict = buildComplexityVerdict({ warnings: 0, analysed: false }, '', true);
    const text = verdict.messages.join('\n');

    expect(verdict.status).toBe('WARN');
    expect(text).toMatch(/truncated/);
    expect(text).toMatch(/XP_GATE_MAX_OUTPUT_BYTES/);
    expect(text).not.toMatch(/lizard produced no parsable results/);
  })

  it('AC-967-04: an unclipped run keeps the exact wording, with no hedging', () => {
    const verdict = buildComplexityVerdict({ warnings: 3, analysed: true }, row(7), false);
    const text = verdict.messages.join('\n');

    expect(verdict.status).toBe('FAIL');
    expect(text).toContain('❌ BLOCKED - 3 functions with CCN > 5 found.');
    expect(text).not.toMatch(/truncat|at least/i);
  })
})
