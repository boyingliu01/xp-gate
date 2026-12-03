// @test REQ-727 the baseline must not silently accumulate entries that no longer
//       describe any function
// @intent Measured 2026-12-03 on this tree: of 1741 baseline entries, **556 named
//         a function that no longer exists** and 254 had become better than
//         recorded. The ratchet stayed green through all of it, because it only
//         ever compares the entries it can still resolve -- an orphan is skipped,
//         not reported.
//
//         The damage is not the orphans themselves, it is what they HIDE: the
//         highest entry in the file read `client.js::factory = 95`, which looks
//         like the largest piece of complexity debt in the repository. The live
//         `factory` measures **1**. Someone reading the baseline to decide what to
//         refactor would have started on a function that had already been fixed.
//
//         Confirmed against the live tree before writing this: 2428 production
//         functions, ZERO above CCN 10, maximum 10.
//
//         So the rule this pins is: a stale entry is reported, with a count and a
//         repair, rather than being silently dropped from consideration.
//
// @covers AC-727-01 an entry with no matching function is reported as stale
// @covers AC-727-02 the count and the repair are both named
// @covers AC-727-03 a fully-matching baseline reports nothing (anti-vacuity)
// @covers AC-727-04 an entry that merely IMPROVED is not called stale
//
// ASCII only.

const { staleBaselineEntries, describeStaleEntries } = require('../ccn-report-guards.cjs');
const { baselineKey, countNames } = require('../ccn-report.cjs');

/** Call the guard the way the report does: with the authoritative key derivation. */
const staleOf = (functions, baseline) => staleBaselineEntries(functions, baseline, baselineKey, countNames(functions));

/** One production function as the report represents it. */
function fn(file, name, ccn = 3) {
  return { file, name, ccn, bucket: 'production', line: 1 };
}

describe('stale baseline entries (#727)', () => {
  test('AC-727-01: an entry with no matching function is reported', () => {
    const functions = [fn('a.ts', 'kept')];
    const baseline = { 'a.ts::kept': 3, 'a.ts::deleted': 95 };

    const found = staleOf(functions, baseline);

    expect(found).toHaveLength(1);
    expect(found[0].key).toBe('a.ts::deleted');
    expect(found[0].recorded).toBe(95);
  });

  test('AC-727-02: the report names the count and the repair', () => {
    const functions = [fn('a.ts', 'kept')];
    const baseline = { 'a.ts::kept': 3, 'a.ts::deleted': 95, 'b.ts::alsoGone': 12 };

    const found = staleOf(functions, baseline);
    const message = describeStaleEntries(found);

    expect(found).toHaveLength(2);
    expect(message).toMatch(/2/);
    // The repair must be the command that actually exists, not prose.
    expect(message).toMatch(/--write-baseline/);
    // And it must say WHY it matters: these are not counted, so they hide.
    expect(message).toMatch(/not graded|ignored|silently|hidden/i);
  });

  test('AC-727-03: a fully matching baseline reports nothing', () => {
    // Anti-vacuity: "report everything" would satisfy the cases above while being
    // useless noise on every clean run.
    const functions = [fn('a.ts', 'one'), fn('a.ts', 'two')];
    const baseline = { 'a.ts::one': 3, 'a.ts::two': 4 };

    expect(staleOf(functions, baseline)).toEqual([]);
  });

  test('AC-727-04: an entry that merely IMPROVED is not stale', () => {
    // A function that got simpler still exists. Confusing "better" with "gone"
    // would make every successful refactor look like rot.
    const functions = [fn('a.ts', 'improved', 2)];
    const baseline = { 'a.ts::improved': 9 };

    expect(staleOf(functions, baseline)).toEqual([]);
  });

  test('AC-727-05: test and mirror buckets do not keep an entry alive', () => {
    // Only production functions ride the ratchet, so a name that now appears in a
    // TEST file is not the function the entry described.
    const functions = [{ file: 'a.ts', name: 'moved', ccn: 3, bucket: 'test', line: 1 }];
    const baseline = { 'a.ts::moved': 40 };

    expect(staleOf(functions, baseline)).toHaveLength(1);
  });
});
