/**
 * @test REQ-734
 * @intent The P1 CCN paydown drove standing debt to zero: every production
 *         function in the baseline is within the CCN-5 warn threshold. This
 *         pins that terminal state so a future unrecorded high-CCN function
 *         cannot silently reintroduce the debt the paydown removed.
 * @covers AC-734-01, AC-734-02
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const baseline = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../.ccn-baseline.json'), 'utf8')) as {
  standing: number;
  entries: Record<string, number>;
};

describe('standing CCN debt is zero (P1 paydown complete)', () => {
  it('records standing 0 and no function over the warn threshold', () => {
    expect(baseline.standing).toBe(0);
    const over = Object.entries(baseline.entries).filter(([, ccn]) => ccn > 5);
    expect(over).toEqual([]);
  });
  it('includes the final probe-timing helpers at or below the threshold', () => {
    for (const name of ['main', 'recordSample', 'measureRounds', 'printReport']) {
      const key = `.perf-measure/probe-timing.cjs::${name}`;
      expect(baseline.entries[key], key).toBeLessThanOrEqual(5);
    }
  });
});
