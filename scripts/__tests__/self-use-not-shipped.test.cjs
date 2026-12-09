/**
 * @test REQ-930 xp-gate's own maintainability tooling must not ship to the
 *       projects xp-gate checks.
 * @intent The checks that guard THIS repository are not the checks its users
 *         want. `scripts/check-verdict-literals.cjs` looks for gate verdicts
 *         built outside `gateVerdict()`; the duplicate scanners under
 *         `docs/analysis/` look for the constants and function shapes that
 *         drifted apart in this repo. Run against a Java service, they report
 *         nothing a Java developer can act on -- or worse, report hits in code
 *         that never had a verdict protocol to begin with.
 *
 *         They are absent from the published package today only because
 *         `sync-package-content.js` copies a NAMED LIST of scripts (line 165)
 *         and nobody added them. That is an accident of maintenance, not a
 *         guarantee: adding one line to that list would start shipping them to
 *         every consumer, silently, with no test to notice. This file is that
 *         missing test.
 *
 *         The assertion runs against the ACTUAL pack output, not the staging
 *         directory. A staging check would pass while `files` in package.json
 *         pulled the file in by glob -- which is how the 2 MB tarball happened
 *         before (#918 follow-up).
 * @covers AC-930-01, AC-930-02, AC-930-03
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The PUBLISHED package is src/npm-package, not the repository root. Packing the
// root would measure the maintainer's checkout -- which correctly contains all of
// this tooling -- instead of what a consumer downloads.
const PACKAGE_DIR = path.join(__dirname, '..', '..', 'src', 'npm-package');

/**
 * Every path in the packed tarball, relative to the package root.
 *
 * @returns {string[]} sorted relative paths
 */
function packedFiles() {
  let raw;
  try {
    raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: PACKAGE_DIR,
      encoding: 'utf8',
      // npm writes progress to stderr; only stdout carries the JSON document.
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 120000,
    });
  } catch (err) {
    throw new Error(`npm pack --dry-run failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = JSON.parse(raw);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const files = entry?.files;
  if (!Array.isArray(files)) {
    // A pack report with no file list has not told us anything; failing closed
    // is the only safe reading, because a silent [] would pass every assertion.
    throw new Error('npm pack --dry-run produced no file list');
  }
  return files.map((f) => f.path).sort();
}

/**
 * Maintainer-only tooling that must never reach a consumer.
 *
 * Each entry is a path (or path prefix) that answers a question about THIS
 * repository. Adding to this list is cheap; the cost of the mistake it prevents
 * is every future consumer running a check built for someone else's code.
 */
const SELF_USE = [
  'scripts/check-verdict-literals.cjs',
  'verdict-contract.json',
  'docs/',
];

describe('#930 repository-only checks stay out of the published package', () => {
  /** @type {string[]} */
  let files;

  beforeAll(() => {
    files = packedFiles();
  });

  it('AC-930-01: the maintainer-only tooling is absent from the tarball', () => {
    const shipped = [];
    for (const entry of SELF_USE) {
      for (const file of files) {
        const hit = entry.endsWith('/') ? file.startsWith(entry) : file === entry || file.startsWith(`${entry}/`);
        if (hit) shipped.push(file);
      }
    }

    expect(shipped).toEqual([]);
  })

  it('AC-930-02: the guard is not vacuous — the tarball has the files it MUST ship', () => {
    // If `npm pack` reported an empty or truncated list, AC-930-01 would pass
    // while proving nothing. These three are the load-bearing parts of any run.
    expect(files).toContain('package.json');
    expect(files.some((f) => f.startsWith('bin/'))).toBe(true);
    expect(files.some((f) => f.startsWith('lib/'))).toBe(true);
  })

  it('AC-930-03: the gate protocol IS shipped, because consumers need it too', () => {
    // The counterpart judgement: `verdict.ts` is not maintainer-only. It decides
    // how a gate reports WARN vs NOT_CHECKED for everyone, so excluding it would
    // be the opposite mistake -- consumers would keep the old collapsing logic.
    expect(files.some((f) => f.includes('verdict'))).toBe(true)
  })
})
