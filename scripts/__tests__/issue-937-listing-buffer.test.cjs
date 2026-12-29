/**
 * @test REQ-937 Every `git ls-files` call in this repo raises its output buffer.
 * @intent The defect the issue reports is not one missing option, it is six
 *         independent call sites each deciding for itself. Measured when the
 *         issue was filed: five of them used Node's 1 MiB default, and the one
 *         that did not (`gate-runner.js`) had been fixed separately while
 *         `gate-scope.ts` was not -- the same population enumerated twice, with
 *         opposite outcomes on a large repository.
 *
 *         A buffer overflow throws ENOBUFS, every caller catches it, and the catch
 *         returns an empty list. So the failure mode is never "the listing was too
 *         big"; it is "this repository has no files", which gates then report as
 *         SKIP or PASSED over zero files (#909, #926, #937 all share that shape).
 *
 *         This test enumerates the call sites rather than trusting a convention,
 *         because the convention is exactly what drifted.
 * @covers AC-937-04, AC-937-05
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { filesFromGitOrWalk } = require('../sandbox-aware-files.cjs');

const REPO_ROOT = path.join(__dirname, '..', '..');

/** Source files that may call git, excluding tests and the generated mirrors. */
function sourceFiles() {
  let listing;
  try {
    listing = filesFromGitOrWalk(REPO_ROOT, () =>
      execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    throw new Error(`cannot list tracked files: ${err instanceof Error ? err.message : String(err)}`);
  }
  return listing
    .filter(Boolean)
    .filter((f) => /\.(ts|cjs|mjs|js)$/.test(f))
    // The mirror is excluded because it duplicates the canonical tree -- with one
    // exception: `lib/enumerate-tracked.cjs` IS canonical. It lives under the
    // package because `gate-runner.js` ships inside it, so it must be tracked and
    // must not be filtered out of this scan.
    .filter((f) => !f.startsWith('src/npm-package/') || f === 'src/npm-package/lib/enumerate-tracked.cjs')
    .filter((f) => !/\.test\.|\.spec\.|__tests__/.test(f));
}

/**
 * Call sites of `git ls-files`, with enough surrounding text to inspect options.
 *
 * Matches both spellings in use: an array argument and a single quoted string.
 *
 * @returns {Array<{file: string, line: number, body: string}>}
 */
function listingCallSites() {
  const sites = [];
  for (const file of sourceFiles()) {
    let text;
    try {
      text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    } catch (err) {
      // Skipping an unreadable file would quietly shrink the population this test
      // exists to check, which is the failure mode it is guarding against.
      throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (!/['"]ls-files['"]/.test(line)) return;
      // The options live AFTER the call for a multi-line call, and the call can
      // carry a long explanatory comment before its `maxBuffer` (#937's own fix
      // does exactly that). 25 lines covers the documented style without
      // reaching into the next function.
      sites.push({ file, line: i + 1, body: lines.slice(i, i + 25).join('\n') });
    });
  }
  return sites;
}

describe('#937 git ls-files call sites raise their output buffer', () => {
  it('AC-937-04: the enumeration has been consolidated to ONE implementation', () => {
    // The guard used to assert >= 4 call sites, because there were six and five
    // were wrong. That is now the WRONG assertion: `lib/enumerate-tracked.cjs` is
    // the single place that runs `git ls-files`, and every former caller delegates
    // to it. Zero would also be wrong -- it would mean the matcher stopped
    // matching, and AC-937-05 would then pass while checking nothing.
    const sites = listingCallSites();
    expect(sites.length).toBe(1);
    expect(sites[0].file).toBe('src/npm-package/lib/enumerate-tracked.cjs');
  })

  it('AC-937-05: every one of them sets maxBuffer, directly or in its wrapper', () => {
    // A call site may pass the argument through a local helper (`preflight.cjs`
    // builds the argv and hands it to `run()`), so the requirement is that the
    // FILE raises the buffer somewhere reachable from that call. What must not
    // happen is a file that spawns git with no maxBuffer at all.
    const offenders = listingCallSites()
      .filter((s) => !/maxBuffer/.test(s.body))
      .filter((s) => {
        const text = fs.readFileSync(path.join(REPO_ROOT, s.file), 'utf8');
        return !/maxBuffer/.test(text);
      })
      .map((s) => `${s.file}:${s.line}`);

    expect(offenders).toEqual([]);
  })
})
