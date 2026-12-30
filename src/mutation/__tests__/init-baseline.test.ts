/**
 * @test init-baseline.ts - Mutation Baseline Initialization
 * @intent Verify argument parsing, score calculation, baseline construction,
 *         and source file filtering logic used by the init-baseline CLI script.
 * @covers REQ-MUT-002 AC-001, AC-002, AC-003, AC-004
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseArgs,
  calculateScore,
  buildBaseline,
  isSourceFile,
  type MutantStatus,
  type StrykerReport,
  type StrykerFileReport,
} from '../init-baseline';

// ─── Helper factories ────────────────────────────────────────────────────────

function makeMutant(status: string, id = '0'): MutantStatus {
  return {
    id,
    mutatorName: 'BlockMutator',
    replacement: '{}',
    location: {
      start: { line: 1, column: 0 },
      end: { line: 1, column: 10 }
    },
    status
  };
}

function makeFileReport(mutants: MutantStatus[]): StrykerFileReport {
  return { source: 'const x = 1;', mutants };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('returns defaults when no arguments provided', () => {
    const result = parseArgs([]);
    expect(result.filesPattern).toBe('src/**/*.ts');
    expect(result.source).toBe('local');
  });

  it('parses --files flag', () => {
    const result = parseArgs(['--files', 'lib/**/*.ts']);
    expect(result.filesPattern).toBe('lib/**/*.ts');
    expect(result.source).toBe('local');
  });

  it('parses --source flag', () => {
    const result = parseArgs(['--source', 'ci']);
    expect(result.filesPattern).toBe('src/**/*.ts');
    expect(result.source).toBe('ci');
  });

  it('parses both --files and --source flags', () => {
    const result = parseArgs(['--files', 'app/**/*.ts', '--source', 'ci']);
    expect(result.filesPattern).toBe('app/**/*.ts');
    expect(result.source).toBe('ci');
  });

  it('ignores --files without a following value', () => {
    const result = parseArgs(['--files']);
    expect(result.filesPattern).toBe('src/**/*.ts');
  });

  it('ignores unknown flags', () => {
    const result = parseArgs(['--verbose', '--dry-run']);
    expect(result.filesPattern).toBe('src/**/*.ts');
    expect(result.source).toBe('local');
  });
});

describe('calculateScore', () => {
  it('returns 100 score when no mutants exist', () => {
    const entry = makeFileReport([]);
    const result = calculateScore(entry);
    expect(result.score).toBe(100);
    expect(result.mutants).toBe(0);
    expect(result.killed).toBe(0);
    expect(result.survived).toBe(0);
  });

  it('calculates score from killed and total mutants', () => {
    const entry = makeFileReport([
      makeMutant('Killed', '0'),
      makeMutant('Killed', '1'),
      makeMutant('Survived', '2'),
      makeMutant('Survived', '3')
    ]);
    const result = calculateScore(entry);
    expect(result.mutants).toBe(4);
    expect(result.killed).toBe(2);
    expect(result.survived).toBe(2);
    expect(result.score).toBe(50);
  });

  it('returns 100 score when all mutants are killed', () => {
    const entry = makeFileReport([
      makeMutant('Killed', '0'),
      makeMutant('Killed', '1'),
      makeMutant('Killed', '2')
    ]);
    const result = calculateScore(entry);
    expect(result.score).toBe(100);
    expect(result.killed).toBe(3);
    expect(result.survived).toBe(0);
  });

  it('returns 0 score when all mutants survived', () => {
    const entry = makeFileReport([
      makeMutant('Survived', '0'),
      makeMutant('Survived', '1')
    ]);
    const result = calculateScore(entry);
    expect(result.score).toBe(0);
    expect(result.killed).toBe(0);
    expect(result.survived).toBe(2);
  });

  it('ignores non-Killed/Survived statuses in killed/survived counts', () => {
    const entry = makeFileReport([
      makeMutant('Killed', '0'),
      makeMutant('NoCoverage', '1'),
      makeMutant('RuntimeError', '2'),
      makeMutant('Survived', '3')
    ]);
    const result = calculateScore(entry);
    expect(result.mutants).toBe(4);
    expect(result.killed).toBe(1);
    expect(result.survived).toBe(1);
    expect(result.score).toBe(25);
  });

  it('rounds score to one decimal place', () => {
    const entry = makeFileReport([
      makeMutant('Killed', '0'),
      makeMutant('Killed', '1'),
      makeMutant('Survived', '2')
    ]);
    const result = calculateScore(entry);
    // 2/3 * 100 = 66.666... → 66.7
    expect(result.score).toBe(66.7);
  });
});

describe('buildBaseline', () => {
  const emptyReport: StrykerReport = {
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60, break: null },
    files: {}
  };

  it('returns empty scores when report has no files', () => {
    const baseline = buildBaseline(emptyReport, [], 'local');
    expect(baseline.version).toBe('1.0');
    expect(baseline.source).toBe('local');
    expect(baseline.scores).toEqual({});
    expect(baseline.generatedAt).toBeDefined();
  });

  it('includes only source files in baseline scores', () => {
    const report: StrykerReport = {
      schemaVersion: '1.0',
      thresholds: { high: 80, low: 60, break: null },
      files: {
        'src/auth.ts': makeFileReport([makeMutant('Killed', '0')]),
        'src/utils.ts': makeFileReport([makeMutant('Survived', '0')]),
        'dist/bundle.js': makeFileReport([makeMutant('Killed', '0')])
      }
    };
    const sourceFiles = ['src/auth.ts', 'src/utils.ts'];
    const baseline = buildBaseline(report, sourceFiles, 'ci');
    expect(Object.keys(baseline.scores)).toHaveLength(2);
    expect(baseline.scores['src/auth.ts']).toBeDefined();
    expect(baseline.scores['src/utils.ts']).toBeDefined();
    expect(baseline.scores['dist/bundle.js']).toBeUndefined();
    expect(baseline.source).toBe('ci');
  });

  it('strips leading slash from file paths', () => {
    const report: StrykerReport = {
      schemaVersion: '1.0',
      thresholds: { high: 80, low: 60, break: null },
      files: {
        '/src/auth.ts': makeFileReport([makeMutant('Killed', '0')])
      }
    };
    const sourceFiles = ['src/auth.ts'];
    const baseline = buildBaseline(report, sourceFiles, 'local');
    expect(baseline.scores['src/auth.ts']).toBeDefined();
  });

  it('matches files by suffix when exact match fails', () => {
    const report: StrykerReport = {
      schemaVersion: '1.0',
      thresholds: { high: 80, low: 60, break: null },
      files: {
        'packages/core/src/auth.ts': makeFileReport([makeMutant('Killed', '0')])
      }
    };
    const sourceFiles = ['src/auth.ts'];
    const baseline = buildBaseline(report, sourceFiles, 'local');
    expect(baseline.scores['packages/core/src/auth.ts']).toBeDefined();
  });

  it('sets generatedAt to a valid ISO date string', () => {
    const baseline = buildBaseline(emptyReport, [], 'local');
    const parsed = new Date(baseline.generatedAt);
    expect(parsed.toISOString()).toBe(baseline.generatedAt);
  });
});

describe('isSourceFile (getSourceFiles filter predicate)', () => {
  it('accepts regular .ts files', () => {
    expect(isSourceFile('src/auth.ts')).toBe(true);
    expect(isSourceFile('src/utils/helper.ts')).toBe(true);
  });

  it('rejects .d.ts declaration files', () => {
    expect(isSourceFile('src/types.d.ts')).toBe(false);
    expect(isSourceFile('src/global.d.ts')).toBe(false);
  });

  it('rejects .test.ts files', () => {
    expect(isSourceFile('src/auth.test.ts')).toBe(false);
    expect(isSourceFile('src/utils/helper.test.ts')).toBe(false);
  });

  it('rejects files in __tests__ directories', () => {
    expect(isSourceFile('src/__tests__/auth.test.ts')).toBe(false);
    expect(isSourceFile('src/__tests__/helpers.ts')).toBe(false);
  });

  it('rejects files in adapters directories', () => {
    expect(isSourceFile('githooks/adapters/typescript.sh')).toBe(false);
    expect(isSourceFile('src/adapters/go.ts')).toBe(false);
  });

  it('rejects non-.ts files', () => {
    expect(isSourceFile('src/index.js')).toBe(false);
    expect(isSourceFile('src/style.css')).toBe(false);
    expect(isSourceFile('README.md')).toBe(false);
  });
});

describe('scanFiles fails closed on an unreadable directory', () => {
  // `scanFiles` is private and this module runs `main()` on import, so the behaviour is
  // asserted against the SOURCE. That is weaker than calling it, and it is the right
  // trade here: the defect was that a warning let a PARTIAL baseline look complete, and
  // what must not come back is a `console.warn` followed by `return` in the readdir catch.
  const source = readFileSync(join(process.cwd(), 'src/mutation/init-baseline.ts'), 'utf8');

  it('never swallows an IO error anywhere in the module', () => {
    // Asserted over the WHOLE file rather than one catch block: the guard was moved into
    // `ioOrThrow` when the three identical try/catch wrappers were combined, and a
    // block-anchored assertion then failed against correct code. The invariant that
    // matters is module-wide -- no catch may warn and continue -- and it holds wherever
    // the guard lives.
    //
    // Comments are stripped first: the explanation MENTIONS the old `console.warn`, and
    // matching it would fail the assertion on its own documentation.
    const code = source
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n');
    expect(code).not.toContain('console.warn');
    expect(code).not.toMatch(/catch\s*\([^)]*\)\s*\{\s*\}/);
  });

  it('names the failing path in the error the operator reads', () => {
    // The message is built by `ioFailure` (`cannot <what> <path>: <cause>`), and the
    // directory read asks it for 'read directory'. Asserted at both ends rather than on
    // one helper's name: the guard has moved twice while the promise -- the operator sees
    // WHICH directory failed -- has not changed.
    expect(source).toMatch(/cannot \$\{what\} \$\{path\}/);
    expect(source).toContain("ioFailure('read directory', dir, err)");
  });
});
