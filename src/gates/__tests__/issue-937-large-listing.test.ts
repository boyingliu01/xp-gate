/**
 * @test REQ-937 A repository whose file list exceeds the child-process buffer
 *       must not be reported as an empty repository.
 * @intent `trackedSourceFiles()` calls `execFileSync('git', ['ls-files', '-z'])`
 *         without `maxBuffer`, so Node's 1 MiB default applies. Measured by the
 *         issue on a 110,000-file fixture: the listing is 1,430,000 bytes, the
 *         call throws `ENOBUFS`, and `catch { return [] }` turns that into an
 *         empty population.
 *
 *         The consequence is the shape #909 and #926 both had: `--all` says it
 *         scanned the tree, scans nothing, and every gate downstream reports
 *         SKIP or PASSED over zero files. On the real corpus three of the 47
 *         repositories exceeded the buffer.
 *
 *         `gate-runner.js` already raises its buffer to 64 MiB (same defect, a
 *         second place). This file pins the gate-scope half so the two cannot
 *         drift apart again.
 * @covers AC-937-01, AC-937-02, AC-937-03
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveScopeFiles } from '../gate-scope';

/**
 * A committed repository with enough paths to exceed a 1 MiB listing.
 *
 * 22,000 names of ~48 bytes go past 1 MiB without creating 110,000 filesystem
 * entries, which keeps the fixture's own setup inside the test timeout.
 *
 * @returns the repository root
 */
function bigListingRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'issue-937-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'], { cwd: dir, stdio: 'ignore' });
    // Written through one `git update-index` batch rather than 22k files on disk:
    // the defect is about the SIZE of `git ls-files -z` output, and index entries
    // produce exactly that without the filesystem cost.
    //
    // `--index-info` takes `mode SPACE sha1 TAB path`, and the sha1 must name a
    // real (if empty) blob -- the empty SHA is rejected as malformed. One blob
    // object serves all 22,000 entries because every fixture file is empty.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: '', encoding: 'utf8' }).trim();
    const lines = Array.from({ length: 22000 }, (_, i) => `f_${String(i).padStart(6, '0')}_padding_padding_padding_padding_padding_padding_padding.ts`)
      .map((p) => `100644 ${blob}\t${p}`)
      .join('\n');
    execFileSync('git', ['update-index', '--index-info'], { cwd: dir, input: `${lines}\n` });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`fixture failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return dir;
}

describe('#937 a large file listing is not an empty repository', () => {
  it('AC-937-01: the fixture really exceeds the default buffer', () => {
    // Anti-vacuity: if the listing fit in 1 MiB, the rest of this file would pass
    // while proving nothing about the buffer at all.
    const dir = bigListingRepo();
    try {
      const listing = execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      expect(listing.length).toBeGreaterThan(1024 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })

  it('AC-937-02: the default buffer really fails on it', () => {
    // The failure this fix exists for, reproduced directly.
    const dir = bigListingRepo();
    try {
      // Both spawnSync and execFileSync surface ENOBUFS: it is Node's buffer that
      // overflows, not git's output. Asserting `status === 0` was wrong -- the
      // child is killed before it can report one.
      const run = spawnSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8' });
      expect((run.error as NodeJS.ErrnoException | undefined)?.code).toBe('ENOBUFS');

      let code: string | undefined;
      try {
        execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8' });
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      expect(code).toBe('ENOBUFS');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })

  it('AC-937-03: --all scope enumerates the whole tree, not an empty list', () => {
    const dir = bigListingRepo();
    try {
      const files = resolveScopeFiles(dir, 'all');
      expect(files.length).toBe(22000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })
})
