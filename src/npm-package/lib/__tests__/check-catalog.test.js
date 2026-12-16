/**
 * @test REQ-CHECK-CATALOG
 * @intent The three-layer model needs one check catalogue and one result
 *         contract. A check that lacks an implemented mode must be rejected at
 *         registration instead of silently skipped; a dependency cycle must be
 *         a load error instead of a hang; and a result whose summary counts
 *         disagree with its findings must not be judged as clean.
 * @covers AC-CHECKCATALOG-01 AC-CHECKCATALOG-02 AC-CHECKCATALOG-03
 */
'use strict';

const {
  CHECK_MODES,
  DEFAULT_CHECK_CATALOG,
  CheckCatalogError,
  CheckResultError,
  getDefaultCheckModes,
  validateCheckCatalog,
  validateCheckResult,
} = require('../check-catalog.js');
const { DEFAULT_CHECK_CONFIG, validateCheckConfig } = require('../check-config.js');

function validCatalog() {
  return {
    a: { modes: CHECK_MODES },
    b: { modes: CHECK_MODES },
    c: { modes: CHECK_MODES },
  };
}

function baseResult(overrides = {}) {
  return {
    check: 'tsc',
    mode: 'incremental',
    status: 'clean',
    errors: 0,
    warnings: 0,
    findings: [],
    duration_ms: 12,
    detail: 'ok',
    ...overrides,
  };
}

describe('REQ-CHECK-CATALOG check catalogue and result contract', () => {
  it('AC-CHECKCATALOG-01: default catalogue covers every default scenario check and each check declares both modes', () => {
    expect(() => validateCheckCatalog(DEFAULT_CHECK_CATALOG)).not.toThrow();

    const ids = Object.keys(DEFAULT_CHECK_CATALOG);
    expect(ids.length).toBeGreaterThan(0);
    for (const [id, meta] of Object.entries(DEFAULT_CHECK_CATALOG)) {
      expect(meta.modes, id).toContain('incremental');
      expect(meta.modes, id).toContain('full');
    }

    const modes = getDefaultCheckModes();
    for (const id of ids) expect(modes[id]).toEqual(DEFAULT_CHECK_CATALOG[id].modes);

    const defaultEntries = [
      ...DEFAULT_CHECK_CONFIG.scenarios['pre-commit'],
      ...DEFAULT_CHECK_CONFIG.scenarios['pre-push'],
    ];
    for (const entry of defaultEntries) {
      expect(DEFAULT_CHECK_CATALOG[entry.check], entry.check).toBeDefined();
      expect(DEFAULT_CHECK_CATALOG[entry.check].modes).toContain(entry.mode);
    }
    expect(() =>
      validateCheckConfig(DEFAULT_CHECK_CONFIG, { knownChecks: getDefaultCheckModes() }),
    ).not.toThrow();
  });

  it('AC-CHECKCATALOG-01: consumes declarations declare the shared tool results (tsc and tests)', () => {
    expect(DEFAULT_CHECK_CATALOG['build-integrity'].consumes).toEqual([{ check: 'tsc', mode: 'same' }]);
    expect(DEFAULT_CHECK_CATALOG['compiler-strictness'].consumes).toEqual([{ check: 'tsc', mode: 'same' }]);
    expect(DEFAULT_CHECK_CATALOG.coverage.consumes).toEqual([
      { check: 'tests', mode: 'same', options: { coverage: true } },
    ]);
  });

  it('AC-CHECKCATALOG-02: rejects a check missing a mode, unknown modes/fields, unknown consumed check or mode', () => {
    expect(() => validateCheckCatalog({ a: { modes: ['incremental'] } })).toThrow(CheckCatalogError);
    expect(() => validateCheckCatalog({ a: { modes: ['incremental', 'full', 'fast'] } })).toThrow(CheckCatalogError);
    expect(() => validateCheckCatalog({ a: { modes: CHECK_MODES, extra: true } })).toThrow(CheckCatalogError);
    expect(() =>
      validateCheckCatalog({ a: { modes: CHECK_MODES, consumes: [{ check: 'missing' }] } }),
    ).toThrow(CheckCatalogError);
    expect(() =>
      validateCheckCatalog({
        a: { modes: CHECK_MODES, consumes: [{ check: 'b', mode: 'fast' }] },
        b: { modes: CHECK_MODES },
      }),
    ).toThrow(CheckCatalogError);
  });

  it('AC-CHECKCATALOG-02: rejects dependency cycles and conflicting options', () => {
    const cycle = {
      a: { modes: CHECK_MODES, consumes: [{ check: 'b', mode: 'same' }] },
      b: { modes: CHECK_MODES, consumes: [{ check: 'a', mode: 'same' }] },
    };
    expect(() => validateCheckCatalog(cycle)).toThrow(/cycle/);

    const self = { a: { modes: CHECK_MODES, consumes: [{ check: 'a' }] } };
    expect(() => validateCheckCatalog(self)).toThrow(/cycle/);

    const conflict = {
      a: { modes: CHECK_MODES, consumes: [{ check: 'c', options: { coverage: true } }] },
      b: { modes: CHECK_MODES, consumes: [{ check: 'c', options: { coverage: false } }] },
      c: { modes: CHECK_MODES },
    };
    expect(() => validateCheckCatalog(conflict)).toThrow(CheckCatalogError);

    const sameCanonical = {
      a: { modes: CHECK_MODES, consumes: [{ check: 'c', options: { a: 1, b: 2 } }] },
      b: { modes: CHECK_MODES, consumes: [{ check: 'c', options: { b: 2, a: 1 } }] },
      c: { modes: CHECK_MODES },
    };
    expect(() => validateCheckCatalog(sameCanonical)).not.toThrow();
  });

  it('AC-CHECKCATALOG-03: accepts a well-formed result for every status', () => {
    expect(() => validateCheckResult(baseResult())).not.toThrow();

    const findings = [
      { file: 'src/a.ts', line: 3, severity: 'error', rule: 'TS2322', message: 'bad type' },
      { file: 'src/b.ts', line: 9, severity: 'warning', rule: 'no-unused', message: 'unused' },
    ];
    expect(() =>
      validateCheckResult(baseResult({ status: 'findings', errors: 1, warnings: 1, findings })),
    ).not.toThrow();

    for (const status of ['tool_missing', 'error', 'not_applicable']) {
      expect(() => validateCheckResult(baseResult({ status, detail: status })), status).not.toThrow();
    }
  });

  it('AC-CHECKCATALOG-03: rejects malformed results, wrong counts, clean-with-findings and mismatched expectations', () => {
    expect(() => validateCheckResult(baseResult({ status: 'passed' }))).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult({ extra: true }))).toThrow(CheckResultError);
    const missing = baseResult();
    delete missing.detail;
    expect(() => validateCheckResult(missing)).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult({ errors: 1 }))).toThrow(CheckResultError);
    expect(() =>
      validateCheckResult(
        baseResult({ findings: [{ file: 'a', severity: 'warning', message: 'x' }] }),
      ),
    ).toThrow(CheckResultError);
    expect(() =>
      validateCheckResult(baseResult({ status: 'findings' })),
    ).toThrow(CheckResultError);
    expect(() =>
      validateCheckResult(
        baseResult({
          findings: [{ file: 'a', severity: 'info', message: 'x' }],
        }),
      ),
    ).toThrow(CheckResultError);
    expect(() =>
      validateCheckResult(
        baseResult({
          findings: [{ file: 'a', severity: 'warning', message: 'x', line: 0 }],
        }),
      ),
    ).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult({ duration_ms: -1 }))).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult(), { check: 'eslint' })).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult(), { mode: 'full' })).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult({ metrics: { value: 80 } }))).not.toThrow();
    expect(() => validateCheckResult(baseResult({ metrics: { value: '80' } }))).toThrow(CheckResultError);
    expect(() => validateCheckResult(baseResult({ metrics: [] }))).toThrow(CheckResultError);
  });
});
