/**
 * @test REQ-918 The published tarball must not carry test files.
 * @intent The size guard exists because the tarball has crossed 2 MB before.
 *         `.npmignore` already states the rule and already has the patterns:
 *
 *             ** /*.test.ts   ** /*.test.js   ** /*.test.mjs
 *             plugins/** /__tests__/
 *
 *         Yet 46 non-skill test files are still packed (measured 2026-12-08,
 *         ~250 KB), including every `plugins/dsh/src/*.test.ts`. The reason is
 *         structural, not a typo: `package.json` ships an ALLOWLIST
 *         (`"files": [..., "plugins/", ...]`), and `.npmignore` entries are
 *         read relative to the package root while npm resolves the allowlist
 *         FIRST. A path admitted by `files` is not reliably subtracted by a
 *         later `.npmignore` glob with a `**` prefix.
 *
 *         The existing contract (`gates-shipped.test.cjs`) only checks
 *         `gates/`. This one asks the question that actually matters: does the
 *         TARBALL contain a test? That is answered by npm itself, not by
 *         reading either config file.
 *
 *         A test file is not a thing the package should ship: nothing imports
 *         it, it costs every consumer the download, and it advertises an
 *         internal layout. The exclusion must therefore be asserted at the
 *         packing layer, where treating "did not match" as "fine" is not
 *         possible.
 * @covers AC-918-01, AC-918-02, AC-918-03
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PKG_ROOT = path.join(ROOT, 'src', 'npm-package');

/**
 * The file list npm would actually publish, or null when npm cannot answer.
 *
 * Null rather than [] on failure: an empty list and an unasked question must
 * not look alike, which is the defect this whole file is about.
 *
 * @returns {string[]|null} packed paths
 */
function packedFiles() {
  try {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 180000,
    });
    const parsed = JSON.parse(out);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry || !Array.isArray(entry.files)) return null;
    return entry.files.map((f) => f.path);
  } catch {
    return null;
  }
}

describe('#918 the published tarball carries no test files', () => {
  let files;

  beforeAll(() => {
    files = packedFiles();
  }, 200000);

  it('AC-918-01: npm pack produced a file list to inspect', () => {
    // Anti-vacuity: every assertion below is a "nothing matched" statement, and
    // all of them pass for free against an empty list.
    expect(files).not.toBeNull();
    expect(files.length).toBeGreaterThan(100);
  });

  it('AC-918-02: no test source ships outside the skill payloads', () => {
    if (files === null) return;
    // Skill payloads are a separate product surface: a skill may legitimately
    // ship the tests that verify the skill it installs. Everything ELSE is
    // package internals, and its tests are not part of what a consumer runs.
    const shipped = files.filter(
      (f) => /\.test\.(ts|js|mjs|cjs)$/.test(f) && !f.includes('/skills/'),
    );

    expect(shipped).toEqual([]);
  });
});

// ── Added while fixing #918: an export pointing at nothing ───────────────────

const pkgJson = path.join(PKG_ROOT, 'package.json');

/**
 * Every subpath export of the published package that resolves to a file.
 * @returns {Array<{subpath: string, target: string}>}
 */
function fileExports() {
  let raw;
  try {
    raw = fs.readFileSync(pkgJson, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${pkgJson}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const pkg = JSON.parse(raw);
  const out = [];
  for (const [subpath, value] of Object.entries(pkg.exports || {})) {
    const targets = typeof value === 'string' ? [value] : Object.values(value || {});
    for (const target of targets) {
      if (typeof target === 'string' && target.startsWith('./') && !target.endsWith('package.json')) {
        out.push({ subpath, target });
      }
    }
  }
  return out;
}

describe('#918/#639 an export must name a file that exists', () => {
  it('AC-918-03: every file-export resolves inside the package', () => {
    // `exports["./tui"]` pointed at `tui-plugin.tsx` (earlier: `tui-plugin.ts`)
    // and NEITHER exists. plugins/opencode/contract-v2.test.ts already described
    // that damage in prose -- "a dangling export makes the v2 installer fail on
    // every start" -- but nothing asserted it, so it survived.
    const dangling = fileExports()
      .filter(({ target }) => !fs.existsSync(path.join(PKG_ROOT, target)))
      .map(({ subpath, target }) => `${subpath} -> ${target}`);

    expect(fileExports().length).toBeGreaterThan(0); // anti-vacuity
    expect(dangling).toEqual([]);
  });
});
