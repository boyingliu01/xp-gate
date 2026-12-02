// @test REQ-746 lizard's cognitive complexity must be COLLECTED, adaptively, and
//       untestable must be null rather than 0
// @intent lizard has shipped `-Ecognitive` since before 1.25 and this repository
//         never used it. Measured on this tree: CogC finds 36 functions with
//         CCN<=10 but CogC>10 -- readability debt the cyclomatic ratchet cannot
//         see at all -- and 60 functions with CCN>5 but CogC<=5 that the CCN
//         threshold flags as noise.
//
//         The report's implementation notes are specific about two traps:
//
//         1. `-Ecognitive` APPENDS a column. Every consumer that indexes by
//            position shifts if the flag appears or disappears, so the parse has
//            to key on the COLUMN COUNT, not on a fixed index.
//         2. A lizard that does not understand the flag exits non-zero with
//            "unrecognized arguments". Adding it unconditionally would fail
//            EVERY measurement, not just the new column, so the capability has to
//            be probed and the degradation must be silent-but-honest.
//
//         And one rule this repository has settled three times (#543/#666/#737):
//         "could not measure" and "measured zero" are different facts. A missing
//         cognitive column is null, never 0.
//
// @covers AC-746-01 a 12-column row yields its cognitive value
// @covers AC-746-02 an 11-column row yields null, never 0
// @covers AC-746-03 a non-row line yields null
// @covers AC-746-04 the lizard probe adds -Ecognitive only when the binary accepts it
// @covers AC-746-05 -Ecognitive does not move any pre-existing column
//
// ASCII only.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const { cognitiveOfRow } = require('../ccn-verify.cjs');
const { measureFileArgs } = require('../ccn-report.cjs');
const { _setCognitiveSupport } = require('../ccn-lizard.cjs');

/** A row in lizard's plain --csv shape (11 fields). */
const ROW_11 = '5,6,51,1,5,"tangle@1-5@a.rs","a.rs","tangle","tangle a : i32",1,5';
/** The same row with -Ecognitive appended (12 fields). */
const ROW_12 = `${ROW_11},9`;

describe('cognitive complexity collection (#746)', () => {
  test('AC-746-01: a 12-column row yields its cognitive value', () => {
    expect(cognitiveOfRow(ROW_12)).toBe(9);
  });

  test('AC-746-02: an 11-column row yields null, never 0', () => {
    // The whole point: "the tool did not report this" must not enter a budget as
    // "this function is perfectly readable".
    expect(cognitiveOfRow(ROW_11)).toBeNull();
  });

  test('AC-746-03: a non-row line yields null', () => {
    expect(cognitiveOfRow('')).toBeNull();
    expect(cognitiveOfRow('not a csv row')).toBeNull();
  });

  test('AC-746-04: the probe adds -Ecognitive only when the binary accepts it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-746-'));
    try {
      const oldLizard = path.join(tmp, 'old-lizard');
      fs.writeFileSync(oldLizard, '#!/bin/sh\nexit 2\n');
      fs.chmodSync(oldLizard, 0o755);

      // A binary that rejects the flag must not receive it: sending it would fail
      // the whole measurement, not just the new column.
      expect(measureFileArgs('x.js', oldLizard)).toEqual(['--csv', 'x.js']);

      // A binary that accepts it does.
      _setCognitiveSupport(true);
      expect(measureFileArgs('x.js', 'lizard')).toEqual(['-Ecognitive', '--csv', 'x.js']);
      _setCognitiveSupport(null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('AC-746-05: -Ecognitive does not move any pre-existing column', () => {
    // Pinned by measurement rather than by reading lizard's docs: if the flag
    // ever shifted CCN or NLOC, every baseline entry would silently re-key.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-746d-'));
    try {
      const src = path.join(tmp, 'sample.js');
      fs.writeFileSync(src, 'function f(a){ if(a>0){ if(a>1){ return 1; } } return 0; }\n');
      const plain = execFileSync('lizard', ['--csv', src], { encoding: 'utf8' });
      const withCog = execFileSync('lizard', ['-Ecognitive', '--csv', src], { encoding: 'utf8' });
      const firstFive = (csv) => csv.trim().split('\n').filter((l) => l.trim())
        .map((l) => l.split(',').slice(0, 5).join(',')).join('|');
      expect(firstFive(withCog)).toBe(firstFive(plain));
      // ...and the extra column really is there, so the equality above is not
      // comparing two identical failures.
      expect(withCog.trim().split(',').length).toBeGreaterThan(plain.trim().split(',').length);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the repository itself has a lizard that reports cognitive columns', () => {
    // A guard against the whole feature silently turning itself off: if the
    // installed lizard stopped accepting the flag, every cognitive value would be
    // null and nothing would say so.
    const out = execFileSync('lizard', ['-Ecognitive', '--csv', path.join(REPO_ROOT, 'scripts', 'ccn-report.cjs')], {
      encoding: 'utf8',
      timeout: 60000,
    });
    const dataRow = out.split('\n').find((l) => l.trim() && /^\d+,\d+,/.test(l));
    expect(dataRow).toBeDefined();
    expect(cognitiveOfRow(dataRow)).not.toBeNull();
  });
});
