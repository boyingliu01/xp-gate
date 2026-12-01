/**
 * @test REQ-623
 * @intent `--files` must accept the shapes a shell actually produces. CI passed
 *         `--files "$SRC_FILES"` -- one argument containing newline-separated
 *         paths -- and parseArgs split on spaces only, so the whole blob became
 *         a single impossible path. The run then had nothing to analyse and fell
 *         through to the console/empty path, writing "✓ No violations found"
 *         into a file named principles.sarif. The step exited 0, so for months
 *         the GitHub Security tab received a text file where SARIF was expected.
 *
 *         These tests pin the separator handling, not one call site: a fix that
 *         only changes the workflow leaves the next caller to hit the same trap.
 * @covers AC-623-01, AC-623-02, AC-623-03
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from '../index';

describe('AC-623-01: --files separates on any whitespace, not just spaces', () => {
  it('splits a newline-separated list (the CI shape)', () => {
    const opts = parseArgs(['--files', 'a.ts\nb.ts\nc.ts']);
    expect(opts.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('splits a space-separated list', () => {
    const opts = parseArgs(['--files', 'a.ts b.ts']);
    expect(opts.files).toEqual(['a.ts', 'b.ts']);
  });

  it('splits a tab-separated list', () => {
    const opts = parseArgs(['--files', 'a.ts\tb.ts']);
    expect(opts.files).toEqual(['a.ts', 'b.ts']);
  });

  it('drops the blank entries a trailing separators leave behind', () => {
    const opts = parseArgs(['--files', 'a.ts\n\nb.ts\n']);
    expect(opts.files).toEqual(['a.ts', 'b.ts']);
  });

  it('keeps a single path intact', () => {
    const opts = parseArgs(['--files', 'src/one.ts']);
    expect(opts.files).toEqual(['src/one.ts']);
  });
});

describe('AC-623-02: a flag after --files is still parsed', () => {
  it('reads --format sarif that follows a multi-line --files value', () => {
    const opts = parseArgs(['--files', 'a.ts\nb.ts', '--format', 'sarif']);
    expect(opts.format).toBe('sarif');
    expect(opts.files).toEqual(['a.ts', 'b.ts']);
  });

  it('reads --format when it comes before --files', () => {
    const opts = parseArgs(['--format', 'sarif', '--files', 'a.ts\nb.ts']);
    expect(opts.format).toBe('sarif');
  });
});

describe('AC-623-03: positional paths still accumulate', () => {
  it('collects bare paths given without --files', () => {
    const opts = parseArgs(['a.ts', 'b.ts']);
    expect(opts.files).toEqual(['a.ts', 'b.ts']);
  });

  it('accepts --files alongside positional paths', () => {
    const opts = parseArgs(['--files', 'a.ts\nb.ts', 'c.ts']);
    expect(opts.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });
});

/**
 * #821: the `@file` hand-off.
 *
 * `lib/principles.js` refuses to inline a path list longer than 6000 characters
 * (ARGV_CHAR_BUDGET) and passes `--files @<tmpfile>` instead, documenting the `@`
 * form as "the engine's own 'read the list from this file' form".
 *
 * The engine never implemented it. `splitFileList` returned one entry -- the literal
 * `@/tmp/xp-gate-principles-123-456.txt` -- which matched no file, so the run
 * analysed nothing and printed "✓ No violations found / Files checked: 0" with
 * exit 0. Measured on a 134-file Java list (8383 chars): 5 files gave 25 violations,
 * 60 gave 217, and 134 gave a clean bill of health.
 *
 * The degradation lands exactly on the larger projects the hand-off was written for,
 * and it reads as "clean".
 */
describe('AC-821-03: --files @list reads the list from the file', () => {
  it('expands @file into the paths it contains', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-list-'));
    try {
      const listFile = path.join(dir, 'list.txt');
      fs.writeFileSync(listFile, 'src/a.ts\nsrc/b.ts\nsrc/c.ts\n');
      const options = parseArgs(['--files', `@${listFile}`]);
      expect(options.files).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts spaces in the list file as well as newlines', () => {
    // Same trap as #623, one level down: the writer uses newlines today, a future
    // writer may use spaces, and a reader that only handles one is a silent no-op.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-list-'));
    try {
      const listFile = path.join(dir, 'list.txt');
      fs.writeFileSync(listFile, 'src/a.ts src/b.ts');
      expect(parseArgs(['--files', `@${listFile}`]).files).toEqual(['src/a.ts', 'src/b.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AC-821-04 anti-vacuity: the shapes that must NOT change', () => {
  it('a plain list still splits exactly as before', () => {
    expect(parseArgs(['--files', 'a.ts b.ts']).files).toEqual(['a.ts', 'b.ts']);
  });

  it('an @ that is not a readable file is reported, never silently dropped', () => {
    // The whole defect was silence: no file matched, nothing was analysed, and the
    // run said "clean". An unreadable list must fail loudly instead of becoming one
    // impossible path.
    expect(() => parseArgs(['--files', '@/nonexistent/list.txt'])).toThrow(/list|cannot read/i);
  });

  it('a path that merely CONTAINS @ is not treated as a list file', () => {
    // `--files src/@scope/pkg.ts` is a real path on npm-style layouts.
    expect(parseArgs(['--files', 'src/@scope/pkg.ts']).files).toEqual(['src/@scope/pkg.ts']);
  });
});
