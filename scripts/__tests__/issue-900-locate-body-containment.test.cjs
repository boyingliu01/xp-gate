// @test REQ-900 a located function body must CONTAIN the row it was asked about
// @intent `locateBodyAtRow` can bind an anonymous callback to the function BEFORE
//         it, and `recomputeRow` then recomputes the CCN from that unrelated body.
//
//         Reproduced on revision `a818bee0` (the state the issue was filed
//         against), file `scripts/ccn-report.cjs`:
//
//             line 1031  process.stdin.on('data', (c) => { input += c; });
//             line 1032  process.stdin.on('end', () => {
//             line 1032..1044  the actual callback body
//
//             locateBodyAtRow(src, '(anonymous)', 1032) -> {start: 1029, end: 1030}
//
//         1029-1030 is two functions earlier. `verifyRowCcn` then reported
//         `ccn: 1, corrected: true` for a function lizard measured at 2.
//
//         WHY THIS IS THE WORST SHAPE. This verifier is what Gate 3 hands the
//         ratchet, and the error runs DOWNWARD: a function that really scores 2 is
//         reported as 1. Every rule in this repository about "could not measure is
//         not a small number" (#543/#666/#737) exists because that direction hides
//         debt. Worse than an `unlocatable` row, which carries a flag saying so:
//         this one says `corrected: true`, i.e. it LOOKS verified.
//
//         The rule pinned here is narrow and checkable: a located body must
//         CONTAIN the start line it was asked about. A body that does not is not a
//         body for this row, and the honest answer is `null` (-> unlocatable),
//         never a recomputation from unrelated code.
//
// @covers AC-900-01 a body that does not contain the requested line is refused
// @covers AC-900-02 the adjacent-arrow shape from the issue locates correctly
// @covers AC-900-03 an unlocatable row is flagged, never silently corrected
// @covers AC-900-04 anti-vacuity: an ordinary single function still locates
//
// ASCII only.

const { locateBodyAtRow, verifyRowCcn } = require('../ccn-verify.cjs');

/** The shape from the issue: a one-line arrow followed by a multi-line arrow. */
const ADJACENT = [
  'const setup = 1;',
  'process.stdin.on("data", (c) => { input += c; });',
  'process.stdin.on("end", () => {',
  '  const tmp = 1;',
  '  if (tmp) {',
  '    return 1;',
  '  }',
  '  return 0;',
  '});',
];

describe('locateBodyAtRow containment (#900)', () => {
  test('AC-900-01: a body that does not contain the requested line is refused', () => {
    // Directly: ask for line 3 while handing it a name that only exists on line 2.
    // Whatever the search does internally, the answer must not be a body that
    // ends before the line asked about.
    const src = [
      'const f = (x) => { x++; };',
      'const g = (x) => { x--; };',
    ];
    const body = locateBodyAtRow(src, '(anonymous)', 2);
    if (body) {
      expect(body.start).toBeLessThanOrEqual(2);
      expect(body.end).toBeGreaterThanOrEqual(2);
    }
  });

  test('AC-900-02: the adjacent-arrow shape never binds to the PREVIOUS callback', () => {
    // Line 3 is the multi-line `on("end")` callback; line 2 is the single-line
    // `on("data")` one. Binding the former to the latter is the defect, and it is
    // what made the verifier recompute from the wrong code.
    //
    // The assertion is "does not bind to a body that excludes the row", NOT "must
    // succeed". Measured after the fix: this shape locates to null, because the
    // declared-body path finds no declaration and the fallback now refuses a span
    // that ends before the row. `null` becomes `unlocatable`, which is honest --
    // the verifier keeps lizard's number and SAYS it did not check. Demanding a
    // successful location here would be demanding the locator reconstruct an
    // anonymous callback it has no anchor for, which is a different (and larger)
    // piece of work than this issue.
    const body = locateBodyAtRow(ADJACENT, '(anonymous)', 3);

    if (body !== null) {
      // If it does locate, it must be the RIGHT body.
      expect(body.end).toBeGreaterThanOrEqual(3);
      expect(body.start).not.toBe(2);
    }
  });

  test('AC-900-03: a row that cannot be located is FLAGGED, never corrected', () => {
    // An unlocatable row may keep lizard's number -- that is honest, because it is
    // lizard's -- but it must never come back as `corrected`, which is what makes
    // a wrong number look verified.
    const src = ['const x = 1;'];
    const result = verifyRowCcn({ srcLines: src, name: 'ghost', ccn: 7, lineNo: 1, endNo: 1 });

    expect(result.corrected).toBe(false);
    expect(result.unlocatable).toBe(true);
  });

  test('AC-900-04: an ordinary function still locates and verifies', () => {
    // Anti-vacuity: a locator that refuses everything would satisfy the cases
    // above while breaking the common path.
    const src = [
      'function plain(a) {',
      '  if (a) { return 1; }',
      '  return 0;',
      '}',
    ];
    const body = locateBodyAtRow(src, 'plain', 1);

    expect(body).not.toBeNull();
    expect(body.start).toBeLessThanOrEqual(1);
    expect(body.end).toBeGreaterThanOrEqual(1);

    // lizard reports CCN 2 for this function; the verifier must agree, not "fix" it.
    const result = verifyRowCcn({ srcLines: src, name: 'plain', ccn: 2, lineNo: 1, endNo: 4 });
    expect(result.ccn).toBe(2);
  });
});
