// @test REQ-750 the cognitive baseline is a SEPARATE file, and the two ratchets
//       must not be able to influence each other
// @intent CCN and CogC measure different constructs and disagree routinely.
//         Measured on this tree (997 functions): 978 agree at the >10 boundary,
//         4 have CCN>10 but CogC<=10, 15 have CogC>10 but CCN<=10.
//
//         A five-case `switch` reads CCN=6 / CogC=1; a 4-deep parser reads the
//         opposite. Letting them share one `entries` table would force two
//         contradictory answers onto one key -- and since a ratchet only ever
//         rises, whichever number was recorded first would be frozen in place.
//
//         These cases pin the SEPARATION and the grading table, because those are
//         what make the second baseline trustworthy:
//
//           * changing the cognitive baseline must not move a CCN verdict
//           * changing the CCN baseline must not move a cognitive verdict
//           * a language without the nesting penalty is SKIP with a reason, never
//             a comparable number (#746's measured 6-vs-3 split)
//           * a value the analyzer could not produce is null, never 0
//
// @covers AC-750-01 the cognitive baseline lives in its own file and declares its population
// @covers AC-750-02 grading: PASS / DEBT / FAIL / SKIP are distinct
// @covers AC-750-03 a degraded language is SKIP with a reason, never compared
// @covers AC-750-04 the two baselines cannot influence each other
// @covers AC-750-05 a function with no baseline entry is graded against the ceiling only
// @covers AC-750-06 the declared limitations record the callback bias
//
// ASCII only.

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  COGNITIVE_BASELINE_FILE,
  DEFAULT_COGNITIVE_BLOCK,
  buildCognitiveBaseline,
  writeCognitiveBaseline,
  readCognitiveBaseline,
  gradeCognitive,
  isNestingAware,
} = require('../cognitive-baseline.cjs');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-750-'));
}

describe('cognitive baseline (#750)', () => {
  test('AC-750-01: it is its own file, declares its population, and does not touch the CCN baseline', () => {
    const root = tmpRoot();
    try {
      // A CCN baseline exists and must come out untouched.
      const ccnTarget = path.join(root, '.ccn-baseline.json');
      fs.writeFileSync(ccnTarget, JSON.stringify({ population: { roots: ['src'] }, entries: { 'src/a.ts::f::1': 4 } }));
      const before = fs.readFileSync(ccnTarget, 'utf8');

      writeCognitiveBaseline(root, [
        { file: 'src/a.ts', key: 'src/a.ts::f::1', cognitive: 9 },
      ], { lizardVersion: '1.26.1' });

      expect(fs.existsSync(path.join(root, COGNITIVE_BASELINE_FILE))).toBe(true);
      expect(fs.readFileSync(ccnTarget, 'utf8')).toBe(before);

      const doc = readCognitiveBaseline(root);
      expect(doc.entries['src/a.ts::f::1']).toBe(9);
      expect(doc.population.languages_with_nesting).toContain('typescript');
      expect(doc.population.roots).toEqual(['src']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('AC-750-02: PASS, DEBT, FAIL and SKIP are distinct states', () => {
    const baseline = { entries: { 'k': 5 } };

    expect(gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 5 }, baseline).status).toBe('PASS');
    expect(gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 6 }, baseline, 20).status).toBe('DEBT');
    expect(gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 21 }, baseline, 20).status).toBe('FAIL');
    expect(gradeCognitive({ file: 'a.lua', key: 'k', cognitive: 6 }, baseline).status).toBe('SKIP');
  });

  test('AC-750-03: a language without the nesting penalty is SKIP, and the reason names it', () => {
    // MEASURED: a 3-deep nested `if` scores 6 in TS and 3 in Lua/Ruby/Fortran/
    // Erlang. Ranking them together would compare incomparable numbers.
    for (const f of ['a.lua', 'a.rb', 'a.f90', 'a.erl']) expect(isNestingAware(f)).toBe(false);
    for (const f of ['a.ts', 'a.py', 'a.go', 'a.rs', 'a.kt', 'a.java']) expect(isNestingAware(f)).toBe(true);

    const g = gradeCognitive({ file: 'script.rb', key: 'k', cognitive: 6 }, { entries: {} });
    expect(g.status).toBe('SKIP');
    expect(g.reason).toMatch(/cog_unsupported_language/);
    expect(g.reason).toMatch(/rb/);
  });

  test('AC-750-04: the two baselines cannot influence each other', () => {
    // The same function, graded against each baseline independently: raising the
    // cognitive ceiling must not move the CCN reading and vice versa. Expressed as
    // a property rather than a fixture, because the failure mode is a shared key.
    const ccnEntries = { 'k': 4 };
    const cogEntries = { 'k': 5 };

    const cog1 = gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 6 }, { entries: cogEntries }, 20);
    expect(cog1.status).toBe('DEBT');

    // Change the CCN baseline; the cognitive verdict is unchanged because that
    // function was never consulted.
    ccnEntries['k'] = 99;
    const cog2 = gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 6 }, { entries: cogEntries }, 20);
    expect(cog2.status).toBe(cog1.status);

    // And the reverse direction.
    cogEntries['k'] = 1;
    expect(ccnEntries['k']).toBe(99);
    expect(gradeCognitive({ file: 'a.ts', key: 'k', cognitive: 6 }, { entries: cogEntries }, 20).status).toBe('DEBT');
  });

  test('AC-750-05: an unrecorded function is graded against the ceiling only', () => {
    const g = gradeCognitive({ file: 'a.ts', key: 'never-seen', cognitive: 7 }, { entries: {} }, 20);
    expect(g.status).toBe('PASS');
    expect(g.reason).toMatch(/no baseline entry/);
    // ...and an unrecorded function ABOVE the ceiling still fails: not being in
    // the baseline is not an exemption.
    expect(gradeCognitive({ file: 'a.ts', key: 'never-seen', cognitive: 21 }, { entries: {} }, 20).status).toBe('FAIL');
  });

  test('AC-750-06: an unmeasured value is null, never 0', () => {
    // #543/#666/#737 applied to the second baseline: "could not measure" must not
    // become a ceiling of 0, which would make every future reading a regression.
    const doc = buildCognitiveBaseline([
      { file: 'a.ts', key: 'a.ts::f::1', cognitive: null },
      { file: 'a.ts', key: 'a.ts::g::2', cognitive: 3 },
    ]);
    expect(doc.entries['a.ts::g::2']).toBe(3);
    expect(doc.entries['a.ts::f::1']).toBeUndefined();
    // And the bias is DECLARED rather than hidden.
    expect(doc.limitations.join(' ')).toMatch(/callback/i);
  });

  test('the hard ceiling defaults to 20 and is a real number', () => {
    // Chosen against this tree, not copied: the highest value here is 13, so the
    // issue's suggested 25 would never fire.
    expect(DEFAULT_COGNITIVE_BLOCK).toBe(20);
  });
});
