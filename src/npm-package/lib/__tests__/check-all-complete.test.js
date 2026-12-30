/**
 * @test REQ-REF-01
 * @intent `check --all` JSON keeps raw metrics, marks an incomplete inventory
 *         when a check is missing/error/tool_missing, and uses G-* gate ids.
 */
'use strict';

const { buildAllReport } = require('../check-all-report.js');

function result(check, status, extra = {}) {
  return {
    check, mode: 'full', status, errors: 0, warnings: 0, findings: [],
    detail: '', duration_ms: 5, ...extra,
  };
}

describe('check --all report completeness and metrics', () => {
  const catalog = { a: { modes: ['full'] }, b: { modes: ['full'] } };
  const checkToGate = { a: 'G-VERSION', b: 'G-LINT' };

  it('reports complete=true when every catalog check ran and is not error/tool_missing', () => {
    const execution = {
      results: {
        'a/full': result('a', 'clean', { metrics: { value: 42 } }),
        'b/full': result('b', 'findings', { warnings: 1, findings: [{ file: 'x', severity: 'warning', rule: 'r', message: 'm' }] }),
      },
    };
    const report = buildAllReport({ execution, catalog, checkToGate, notApplicable: [], skipped: [], excluded: [], target: '.' });
    expect(report.schemaVersion).toBe(2);
    expect(report.complete).toBe(true);
    expect(report.incompleteChecks).toEqual([]);
    expect(report.checks[0].metrics).toEqual({ value: 42 });
    expect(report.checks[0].gate).toBe('G-VERSION');
  });

  it('reports incomplete for tool_missing/error/missing results while still exit 0', () => {
    const execution = {
      results: {
        'a/full': result('a', 'tool_missing'),
      },
    };
    const report = buildAllReport({ execution, catalog, checkToGate, notApplicable: [], skipped: [], excluded: [], target: '.' });
    expect(report.complete).toBe(false);
    expect(report.exitCode).toBe(0);
    expect(report.incompleteChecks).toEqual([
      { check: 'a', status: 'tool_missing' },
      { check: 'b', status: 'missing' },
    ]);
    expect(report.missingResults).toEqual(['b']);
  });
});
