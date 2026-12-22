/**
 * @test REQ-938 A path containing a space is one path, not two.
 * @intent `parseFileArgument` split `--files` on `/\s+/`, while the writer that
 *         produces the `@list` form joins with '\n' -- one path per line. The two
 *         halves of that contract disagreed.
 *
 *         Measured in the issue on a repository holding `src copy/a.py` and
 *         `b.py`:
 *
 *             Cannot analyse a directory: 1 path(s) are directories, not files
 *               src copy
 *             exit code: 2
 *
 *         The split produced `src copy`, which happens to exist as a directory,
 *         the analyser refuses directories, and the WHOLE gate aborts -- `b.py`
 *         was never looked at either. 17 of the 47 repositories in the corpus
 *         have paths with spaces; one has 852 of them.
 * @covers AC-938-01, AC-938-02, AC-938-03
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseFileArgument } from '../index';

/**
 * A directory holding files whose names contain spaces.
 *
 * The fix asks whether the whole argument names an existing file, so the fixture
 * has to contain one -- asserting against a path that does not exist would pass
 * for the wrong reason.
 */
function spaceFixture(): { root: string; cleanup: () => void } {
  try {
    const root = mkdtempSync(join(tmpdir(), 'issue-938-'));
    mkdirSync(join(root, 'src copy'), { recursive: true });
    writeFileSync(join(root, 'src copy', 'a.py'), 'def f(): pass\n');
    writeFileSync(join(root, 'b.py'), 'print(1)\n');
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  } catch (err) {
    throw new Error(`cannot build path-with-spaces fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

describe('#938 paths with spaces survive the --files split', () => {
  it('AC-938-01: a single path with a space is ONE path', () => {
    const { root, cleanup } = spaceFixture();
    try {
      const spaced = join(root, 'src copy', 'a.py');
    // The inline form is space-separated, so `a.py b.py` must still split. But a
    // ONE-ELEMENT list cannot be ambiguous: if the whole argument names an
    // existing file, splitting it can only produce a wrong answer, and the issue
    // measured exactly that -- `src copy` is a directory, the analyser refuses
    // directories, and the entire gate exited 2 with every other file unchecked.
      expect(parseFileArgument(spaced)).toEqual([spaced]);
    } finally {
      cleanup();
    }
  })

  it('AC-938-02: the @list form splits on newlines only', () => {
    // lib/principles.js writes the list with files.join('\n'), so newline is the
    // separator there and a space inside a path belongs to the path.
    const { root, cleanup } = spaceFixture();
    try {
      // Absolute paths that really exist: the reader checks whether a LINE names
      // a file before deciding to split it, so a fixture of made-up relative
      // names would never exercise the distinction.
      const spaced = join(root, 'src copy', 'a.py');
      const plain = join(root, 'b.py');
      const listFile = join(root, 'files.txt');
      writeFileSync(listFile, `${plain}\n${spaced}`);
      expect(parseFileArgument(`@${listFile}`)).toEqual([plain, spaced]);
    } finally {
      cleanup();
    }
  })

  it('AC-938-03: several inline paths are still split (reverse judgement)', () => {
    // The existence check must not turn a real list into one giant path: neither
    // of these names a single file, so the split still applies.
    expect(parseFileArgument('does-not-exist-a.py does-not-exist-b.py')).toEqual([
      'does-not-exist-a.py',
      'does-not-exist-b.py',
    ]);
  })
})
