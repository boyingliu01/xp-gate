/**
 * @test REQ-734
 * @intent Baseline records only production functions over the CCN block
 *         threshold (10); functions at or below it neither need an entry nor
 *         are restricted by the ratchet. Standing debt is still a measured
 *         non-negative total, never omitted. This pins both halves so a low
 *         function cannot re-enter the baseline and the standing total cannot
 *         disappear silently.
 * @covers AC-734-01, AC-734-02
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const baseline = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../.ccn-baseline.json'), 'utf8')) as {
  standing: number;
  entries: Record<string, number>;
};

describe('standing CCN baseline under the block-threshold policy', () => {
  it('records only over-threshold entries and a measured standing total', () => {
    expect(Number.isInteger(baseline.standing)).toBe(true);
    expect(baseline.standing).toBeGreaterThanOrEqual(0);
    const entries = Object.entries(baseline.entries);
    expect(entries).toEqual(entries.filter(([, ccn]) => ccn > 10));
    expect(baseline.standing).toBeGreaterThanOrEqual(entries.filter(([, ccn]) => ccn > 5).length);
  });
  it('does not record probe-timing helpers at or below the block threshold', () => {
    const probeEntries = Object.keys(baseline.entries)
      .filter((key) => key.startsWith('.perf-measure/probe-timing.cjs::'));
    expect(probeEntries).toEqual([]);
    for (const name of ['main', 'recordSample', 'measureRounds', 'printReport']) {
      const key = `.perf-measure/probe-timing.cjs::${name}`;
      expect(baseline.entries[key], key).toBeUndefined();
    }
  });
});
