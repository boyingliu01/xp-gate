/**
 * @test REQ-927 The CCN thresholds have ONE definition, and its invariant holds.
 * @intent `ccn-report.cjs` decides which rows carry a verdict and `ccn-verify.cjs`
 *         checks those verdicts. Both carried their own copies of all three
 *         constants, each commented with the same warning:
 *
 *             Shared by verifyRowCcn and classifyUnverifiedRow, which must agree —
 *             two independent 250s drifting apart would classify the same row
 *             differently depending on which path reached it.
 *
 *         The comment was accurate and was the whole problem: it named a failure
 *         it could not prevent. "Must agree" in prose is not a mechanism.
 *
 *         The constants now have one definition and two importers, so `require`
 *         identity is the guarantee. What still needs asserting is the
 *         RELATIONSHIP between them, which used to be another comment: the rescue
 *         window must exceed the artefact span, or it cannot reach the body of a
 *         row whose span is an artefact.
 * @covers AC-927-05, AC-927-06, AC-927-07
 */
const path = require('node:path');
const fs = require('node:fs');

const THRESHOLDS = path.join(__dirname, '..', 'ccn-thresholds.cjs');
const { SPAN_ARTEFACT_MAX_LINES, CCN_BLOCK_THRESHOLD, RESCUE_WINDOW_LINES } = require(THRESHOLDS);

describe('#927 the CCN thresholds are defined once', () => {
  it('AC-927-05: the rescue window exceeds the artefact span', () => {
    // The relationship that used to live only in a comment.
    expect(RESCUE_WINDOW_LINES).toBeGreaterThan(SPAN_ARTEFACT_MAX_LINES);
  });

  it('AC-927-06: neither consumer defines its own copy', () => {
    // The guard against regression: writing the literal back into either script
    // is how the original duplication appeared.
    for (const name of ['ccn-report.cjs', 'ccn-verify.cjs']) {
      const src = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
      for (const symbol of ['SPAN_ARTEFACT_MAX_LINES', 'CCN_BLOCK_THRESHOLD', 'RESCUE_WINDOW_LINES']) {
        expect(src, `${name} must import ${symbol}, not define it`)
          .not.toMatch(new RegExp(`^\\s*const\\s+${symbol}\\s*=`, 'm'));
      }
    }
  })

  it('AC-927-07: the module still exports the three values, so the guard cannot pass vacuously', () => {
    // Without this, deleting the constants would satisfy AC-927-06.
    expect(CCN_BLOCK_THRESHOLD).toBe(10);
    expect(SPAN_ARTEFACT_MAX_LINES).toBe(250);
    expect(RESCUE_WINDOW_LINES).toBe(400);
  })
})

describe('noteUnverifiedRow filters non-declarations (batch 32)', () => {
  it('AC-CCN-BATCH32: anonymous/test rows are ignored; unverified prod declaration is noted', () => {
    const { noteUnverifiedRow } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    const base = { verified: { unlocatable: true }, bucket: 'production', name: 'f', srcLines: ['function f() {}'], lineNo: 1, ccn: 9, rel: 'a.ts' };
    const out = [];
    noteUnverifiedRow({ ...base, unverifiedRows: out });
    expect(out).toEqual(['a.ts:1 f CCN=9']);
    // anonymous name is not a declaration
    out.length = 0;
    noteUnverifiedRow({ ...base, name: '(anonymous)', unverifiedRows: out });
    expect(out).toEqual([]);
    // test bucket is ignored
    out.length = 0;
    noteUnverifiedRow({ ...base, bucket: 'test', unverifiedRows: out });
    expect(out).toEqual([]);
  });
});

describe('ratchetFindings guard (batch 34)', () => {
  it('AC-CCN-BATCH34: new over-threshold and worse-than-baseline both BLOCK', () => {
    const { ratchetFindings } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    const report = {
      functions: [
        { file: 'a.ts', line: 1, name: 'newBig', ccn: 12, bucket: 'production' },
        { file: 'a.ts', line: 2, name: 'worse', ccn: 13, bucket: 'production' },
        { file: 'a.ts', line: 3, name: 'ok', ccn: 3, bucket: 'production' },
        { file: 'a.ts', line: 4, name: 'tested', ccn: 20, bucket: 'test' },
      ],
      unverified_rows: [],
    };
    const findings = ratchetFindings(report, { 'a.ts::worse': 12 }, 5, 10);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatch(/new function over block threshold/);
    expect(findings[1]).toMatch(/worse than recorded/);
  });
});

describe('ccn-csv-rows extraction (batch 35)', () => {
  it('AC-CCN-BATCH35: collectCsvRows injects deps and skips header/skip lines', () => {
    const { collectCsvRows } = require(path.resolve(__dirname, '..', 'ccn-csv-rows.cjs'));
    const deps = {
      classifyCsvLine: (line) => line.startsWith('#') ? 'header' : (line === '' ? 'skip' : 'row'),
      parseCsvLine: (line) => line.split(','),
      parseLongName: (f) => ({ name: f[2], lineNo: f[3], endNo: f[4] }),
      verifyRowCcn: ({ ccn }) => ({ ccn, inflated: false }),
      noteUnverifiedRow: () => {},
      mergeDuplicateRow: () => false,
    };
    const functions = [];
    const byRowKey = new Map();
    const result = collectCsvRows({
      csv: '# header\n\n1,7,myFunc,10,20\n1,3,small,30,40',
      rel: 'a.ts', bucket: 'production', srcLines: [], functions, byRowKey, unverifiedRows: [], deps,
    });
    expect(result).toEqual({ dataRows: 2, sawHeader: true });
    expect(functions).toHaveLength(2);
    expect(functions[0]).toMatchObject({ name: 'myFunc', ccn: 7, bucket: 'production' });
  });
});

describe('root validation guards (batch 36)', () => {
  it('AC-CCN-BATCH36: only explicit roots with missing dirs or no sources throw', () => {
    const { assertRootReadable, assertFilesFound } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    expect(() => assertRootReadable('/no/such', false)).not.toThrow(); // default root tolerant
    expect(() => assertRootReadable('/no/such', true)).toThrow(/does not exist/);
    expect(() => assertFilesFound('/root', false, [])).not.toThrow();
    expect(() => assertFilesFound('/root', true, ['a.ts'])).not.toThrow();
    expect(() => assertFilesFound('/root', true, [])).toThrow(/no source files/);
  });
});

describe('baseline write guards (batch 37)', () => {
  it('AC-CCN-BATCH37: buildBaselineMap keys production rows and skips test rows', () => {
    const { buildBaselineMap } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    const functions = [
      { file: 'a.ts', name: 'f', ccn: 12, bucket: 'production' },
      { file: 'a.ts', name: 'low', ccn: 7, bucket: 'production' },
      { file: 'a.ts', name: 'g', ccn: 3, bucket: 'test' },
      { file: 'b.ts', name: '(no parsable output)', ccn: 0, bucket: 'production' },
    ];
    expect(buildBaselineMap(functions)).toEqual({ 'a.ts::f': 12 });
  });
});

describe('baseline check helpers (batch 38)', () => {
  it('AC-CCN-BATCH38: extractBaselineEntries unwraps {entries} and resolveThresholds defaults', () => {
    const { extractBaselineEntries, resolveThresholds } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    expect(extractBaselineEntries({ entries: { 'a::f': 3 } })).toEqual({ 'a::f': 3 });
    expect(extractBaselineEntries({ 'a::f': 3 })).toEqual({ 'a::f': 3 });
    expect(extractBaselineEntries(null)).toBeNull();
    expect(resolveThresholds(() => undefined)).toEqual({ warnThreshold: 5, blockThreshold: 10 });
    expect(resolveThresholds((f) => (f === '--warn' ? '4' : '12'))).toEqual({ warnThreshold: 4, blockThreshold: 12 });
  });
});

describe('main error classification (batch 39)', () => {
  it('AC-CCN-BATCH39: only ENOROOT/ENOFILES are no-evidence errors', () => {
    const { isNoEvidenceError } = require(path.resolve(__dirname, '..', 'ccn-report.cjs'));
    expect(isNoEvidenceError({ code: 'ENOROOT' })).toBe(true);
    expect(isNoEvidenceError({ code: 'ENOFILES' })).toBe(true);
    expect(isNoEvidenceError({ code: 'ENOWRITE' })).toBe(false);
    expect(isNoEvidenceError(null)).toBe(false);
    expect(isNoEvidenceError(new Error('plain'))).toBe(false);
  });
});

describe('CCN baseline standing is self-consistent (full regen)', () => {
  it('records only functions over the block threshold; standing covers debt above warn', () => {
    const b = require(path.resolve(__dirname, '..', '..', '.ccn-baseline.json'));
    const entries = Object.entries(b.entries);
    for (const [key, ccn] of entries) expect(ccn, key).toBeGreaterThan(10);
    expect(Number.isInteger(b.standing)).toBe(true);
    expect(b.standing).toBeGreaterThanOrEqual(entries.filter(([, ccn]) => ccn > 5).length);
  });
});

describe('misc CCN paydown cleared files (batch 5)', () => {
  it('AC-CCN-BATCH5: ac-reference-guard, slo-panel, gate-3 helpers below threshold and not recorded', () => {
    const b = require(path.resolve(__dirname, '..', '..', '.ccn-baseline.json'));
    const files = ['scripts/ac-reference-guard-files.cjs', 'dashboard/slo-panel.cjs', 'src/gates/gate-3.ts'];
    for (const f of files) {
      const entries = Object.entries(b.entries).filter(([key]) => key.startsWith(f + '::'));
      expect(entries, f).toEqual([]);
    }
  });
});

describe('probe-timing CCN debt cleared (final)', () => {
  it('all probe-timing functions are below the block threshold and not recorded', () => {
    const b = require(path.resolve(__dirname, '..', '..', '.ccn-baseline.json'));
    const entries = Object.entries(b.entries).filter(([k]) => k.startsWith('.perf-measure/probe-timing.cjs::'));
    expect(entries).toEqual([]);
  });
  it('standing debt is a measured non-negative total, not omitted', () => {
    const b = require(path.resolve(__dirname, '..', '..', '.ccn-baseline.json'));
    expect(Number.isInteger(b.standing)).toBe(true);
    expect(b.standing).toBeGreaterThanOrEqual(0);
  });
});

describe('baseline policy', () => {
  it('records only functions above the CCN block threshold', () => {
    const { CCN_BLOCK_THRESHOLD } = require(path.resolve(__dirname, '..', 'ccn-thresholds.cjs'));
    const b = require(path.resolve(__dirname, '..', '..', '.ccn-baseline.json'));
    for (const [key, ccn] of Object.entries(b.entries)) {
      expect(ccn, key).toBeGreaterThan(CCN_BLOCK_THRESHOLD);
    }
  });
});
