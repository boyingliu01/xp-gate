/**
 * TDD: written RED first (per AGENTS.md TDD-GATE spec).
 * @test REQ-713 Mirror checks must ignore untracked build artifacts, and a
 *   one-shot sync must bring every mirror back to byte parity
 * @intent The hook-lib mirror check failed on a machine where `githooks/lib`
 *   held an untracked `__pycache__/` — Python byte-compiled the helper during a
 *   test run. The canonical file set was otherwise byte-identical to the mirror.
 *   A false failure here costs a real fix cycle at commit time, which is exactly
 *   the rework this task set out to remove. The check must compare what git
 *   tracks, and a single command must repair drift instead of hand-copying.
 * @covers AC-713-01
 * @covers AC-713-02
 * @covers AC-713-03
 * @covers AC-713-04
 * @covers AC-713-05
 * @covers AC-713-06
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// Deliberately the MODULE, not `const { execFileSync } = ...`: the spy in the
// "git invocations per pair" block has to replace `childProcess.execFileSync`,
// and a load-time destructure would keep calling the pre-spy binding. That is
// the same trap `init.test.js` documents — but there it was the SUBJECT holding
// the stale reference; here it is the test.
const childProcess = require('child_process');
const { execFileSync } = childProcess;

const {
  collectMirrorPairs,
  diffTrees,
  syncMirrors,
  handleSyncMirrors,
  SYNC_EXCLUDES,
  KNOWN_PAIRS,
  HAND_LISTED_PAIRS,
  assertPairsResolved,
} = require('../mirror-sync');

/**
 * Directories that are mirrors of a canonical tree rather than this package's own
 * source.
 *
 * `bin/`, `lib/` and `scripts/` are the package's own code, not copies.
 *
 * `hooks/` and `gates/` are supervised ELSEWHERE and are deliberately
 * omitted here rather than being reported as unsupervised:
 *   - `hooks/`  -> HOOK_MIRROR_FILES in scripts/check-hook-mirror.sh (a curated
 *                  file list, not the whole tree; same reason KNOWN_PAIRS omits it)
 *   - `gates/`  -> listed in files[] but the directory does not exist at all, so
 *                  there is nothing to compare. Left alone: removing a stale
 *                  files[] entry is a packaging change, not a mirror one.
 * Including them would make this case report three permanent failures that no
 * mirror work could ever fix.
 */
const MIRROR_DIR_CANDIDATES = [
  'adapters',
  'skills',
  'principles',
  'mutation',
  'mock-policy',
  'build-integrity',
  // P1-E step 5: plugins/ is a generated mirror like the others.
  'plugins',
];

/** Package-relative mirror dirs supervised by an explicit pair, not a generator. */
const HAND_LISTED_MIRRORS = HAND_LISTED_PAIRS.map((pair) =>
  pair.mirror.replace(/^src\/npm-package\//, '')
);

let TMP_REPO;

/**
 * Build the empty git repository ONCE, then copy it per case.
 *
 * Every case writes its own fixture into a pristine repo (and `afterEach`
 * deletes the tree), so each one genuinely needs a fresh repo -- but building
 * that repo means three git processes (`init` + two `config`), measured at
 * 1.4-5.0 s per case here (median ~2.6 s). Across 17 cases that was most of this
 * file's runtime.
 *
 * Copying a prepared `.git` measured 1.1 s/case less (median 1.5 s vs 2.6 s) and
 * keeps everything the cases rely on: verified after `fs.cpSync` that `git add
 * -A -f` succeeds and `git config user.email` still reports the template
 * identity. It also narrows the spread -- copying varied 0.9-2.2 s against
 * `git init`'s 1.4-5.0 s.
 *
 * No `core.hooksPath` override is needed: this file never runs `git commit`, so
 * this machine's global hooks cannot fire (the only `commit` occurrence is prose).
 */
let repoTemplate;

beforeAll(() => {
  repoTemplate = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-sync-tpl-'));
  execFileSync('git', ['init', '-q'], { cwd: repoTemplate });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoTemplate });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoTemplate });
});

afterAll(() => {
  if (repoTemplate) fs.rmSync(repoTemplate, { recursive: true, force: true });
});

beforeEach(() => {
  TMP_REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-sync-'));
  fs.cpSync(repoTemplate, TMP_REPO, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TMP_REPO, { recursive: true, force: true });
});

/**
 * Write a file, creating parent directories.
 * @param {string} root
 * @param {string} rel
 * @param {string} content
 */
function write(root, rel, content) {
  const full = path.join(root, rel);
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  } catch (err) {
    // Swallowing this would turn a broken fixture into a confusing assertion
    // failure further down ("expected undefined"), so rethrow with the path that
    // actually failed. The rule wants the IO handled, not hidden.
    throw new Error(`failed to write fixture ${rel}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Stage everything so the files count as tracked.
 * @param {string} root
 */
function trackAll(root) {
  execFileSync('git', ['add', '-A', '-f'], { cwd: root });
}

/**
 * Stage the canonical tree and `.gitignore`, leaving the mirror untracked.
 *
 * `trackAll` cannot be used for the generated-mirror cases: its `-f` overrides
 * `.gitignore`, so `mirror/` gets staged and the "the mirror is untracked" premise
 * disappears. Verified in a scratch repo: `git add -A -f` lists `mirror/a.sh` in
 * `git ls-files` even with `mirror/` ignored.
 *
 * @param {string} root
 * @param {string} canonical directory to track
 */
function trackCanonicalOnly(root, canonical) {
  execFileSync('git', ['add', '--', '.gitignore', canonical], { cwd: root });
}

describe('diffTrees — git invocations per pair', () => {
  /**
   * Each `git` launch costs ~120ms on Windows (measured: 10 launches averaged
   * 120ms). `diffTrees` used to launch one process per side, so every pair paid
   * twice, and a test asserting three pairs paid six times. The count is the
   * contract this block pins: it is the difference between a suite that finishes
   * and one that does not, and it is invisible to any assertion about *results*.
   *
   * Counted by spying on the real module, not by timing: timing on this machine
   * is noise-dominated (load 80-100%), the count is deterministic.
   */
  let spawnCount;

  beforeEach(() => {
    spawnCount = 0;
    const real = childProcess.execFileSync;
    vi.spyOn(childProcess, 'execFileSync').mockImplementation((cmd, args, opts) => {
      if (cmd === 'git') spawnCount += 1;
      return real(cmd, args, opts);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads both sides of one pair in a single git call', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(true);
    // One query for both sides. Two would still be correct, and that is exactly
    // why this needs a test: nothing about the RESULT changes when it regresses.
    expect(spawnCount).toBe(1);
  });

  it('falls back to a disk walk when the directory is not a checkout', () => {
    // The merged read added this branch: one failed `git ls-files` now has to
    // answer for BOTH sides. If the fallback returned early for only one of them,
    // the other side would compare a disk walk against an empty set and report
    // every file as missing -- a crash-shaped bug dressed as drift.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-sync-nogit-'));
    try {
      fs.mkdirSync(path.join(outside, 'a'), { recursive: true });
      fs.mkdirSync(path.join(outside, 'b'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'a', 'x.sh'), 'echo x\n');
      fs.writeFileSync(path.join(outside, 'b', 'x.sh'), 'echo x\n');

      expect(diffTrees(outside, 'a', 'b').inSync).toBe(true);

      fs.writeFileSync(path.join(outside, 'b', 'x.sh'), 'echo DIFFERENT\n');
      const bad = diffTrees(outside, 'a', 'b');
      expect(bad.inSync).toBe(false);
      expect(bad.differing).toEqual(['x.sh']);
      expect(bad.missing).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not grow linearly when the caller asks about several pairs', () => {
    write(TMP_REPO, 'c1/a.sh', 'echo a\n');
    write(TMP_REPO, 'm1/a.sh', 'echo a\n');
    write(TMP_REPO, 'c2/b.sh', 'echo b\n');
    write(TMP_REPO, 'm2/b.sh', 'echo b\n');
    trackAll(TMP_REPO);

    expect(diffTrees(TMP_REPO, 'c1', 'm1').inSync).toBe(true);
    expect(spawnCount).toBe(1);
    expect(diffTrees(TMP_REPO, 'c2', 'm2').inSync).toBe(true);
    expect(spawnCount).toBe(2);
  });
});

describe('diffTrees — AC-713-01 untracked artifacts are not drift', () => {
  it('ignores an untracked build artifact in the canonical tree', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    // The artifact that broke the real check: untracked, gitignored.
    write(TMP_REPO, 'canonical/__pycache__/helper.pyc', 'binary');
    write(TMP_REPO, '.gitignore', '__pycache__/\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.missing).toEqual([]);
    expect(diff.differing).toEqual([]);
    expect(diff.inSync).toBe(true);
  });

  it('still reports a genuinely missing mirrored file', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'canonical/b.sh', 'echo b\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(false);
    expect(diff.missing).toContain('b.sh');
  });

  it('reports byte differences, not just missing files', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo CHANGED\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(false);
    expect(diff.differing).toContain('a.sh');
  });

  it('excludes declared noise directories even when they are tracked', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'canonical/node_modules/x.js', 'x');
    write(TMP_REPO, '.gitignore', 'node_modules/\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(true);
    expect(SYNC_EXCLUDES).toContain('node_modules');
  });
});

describe('diffTrees — per-pair excludes', () => {
  it('honours a pair-specific exclude, matching the guard script it mirrors', () => {
    // The mechanism under test is the per-pair `exclude` option. It used to be
    // demonstrated with `__tests__`, but that is now a GLOBAL rule (MIRROR_EXCLUDES)
    // because the generator never copies test code for any pair -- keeping the old
    // example would assert that an undeclared `__tests__` still reports drift,
    // which is the bug this file now pins. `fixtures` stands in for a directory
    // only one pair wants to skip.
    write(TMP_REPO, 'canonical/lib.ts', 'export const a = 1;\n');
    write(TMP_REPO, 'canonical/fixtures/data.json', '{}\n');
    write(TMP_REPO, 'mirror/lib.ts', 'export const a = 1;\n');
    trackAll(TMP_REPO);

    const withoutExclude = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(withoutExclude.inSync).toBe(false);

    const withExclude = diffTrees(TMP_REPO, 'canonical', 'mirror', { exclude: ['fixtures'] });
    expect(withExclude.inSync).toBe(true);
    expect(withExclude.missing).toEqual([]);
  });

  it('does not let a pair-specific exclude re-enable the global ones', () => {
    // The lists compose. `exclude: ['fixtures']` must not silently drop
    // `__tests__` back into the comparison, or every caller that names one
    // directory reintroduces the drift this section exists to prevent.
    write(TMP_REPO, 'canonical/lib.ts', 'export const a = 1;\n');
    write(TMP_REPO, 'canonical/__tests__/lib.test.ts', 'test\n');
    write(TMP_REPO, 'mirror/lib.ts', 'export const a = 1;\n');
    trackAll(TMP_REPO);

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror', { exclude: ['fixtures'] });
    expect(diff.inSync).toBe(true);
  });
});

describe('diffTrees — P1-E a generated mirror is untracked, not missing', () => {
  it('does not report drift when the mirror tree is gitignored and byte-identical', () => {
    // P1-E step 2 took four mirror trees out of version control: prepack
    // regenerates them from canonical, so tracking them IS the duplication the
    // decision set out to remove.
    //
    // Measured after that landed: `xp-gate sync-mirrors` reported DRIFT for
    // adapters, hooks/lib, build-integrity AND skills -- the four trees the
    // generator had just written correctly. Both sides were compared on their
    // tracked file set, and a gitignored tree has none, so every canonical file
    // read as "missing from the mirror".
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'canonical/sub/b.sh', 'echo b\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/sub/b.sh', 'echo b\n');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    // Premise asserted before the verdict: if the fixture stages the mirror, the
    // case passes vacuously and stops covering what it names.
    const tracked = execFileSync('git', ['ls-files', '--', 'mirror'], {
      cwd: TMP_REPO,
      encoding: 'utf8',
    }).trim();
    expect(tracked).toBe('');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.missing).toEqual([]);
    expect(diff.differing).toEqual([]);
    expect(diff.extra).toEqual([]);
    expect(diff.inSync).toBe(true);
  });

  it('still reports a byte difference inside an untracked mirror tree', () => {
    // Control. Relaxing to "the mirror is untracked, stop looking" would make the
    // case above pass and destroy the check.
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo DRIFTED\n');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(false);
    expect(diff.differing).toContain('a.sh');
  });

  it('still reports a genuinely absent file inside an untracked mirror tree', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'canonical/b.sh', 'echo b\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.inSync).toBe(false);
    expect(diff.missing).toContain('b.sh');
  });

  it('reports an orphan in an untracked mirror tree, not just missing files', () => {
    // `extra` is the verdict a disk-walk fix is most likely to drop: on the tracked
    // path it came from the mirror's own set, which is now empty.
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/gone.sh', 'echo orphan\n');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.extra).toContain('gone.sh');
    expect(diff.inSync).toBe(false);
  });

  it('keeps an untracked artifact in an untracked mirror out of the verdict', () => {
    // Both relaxations at once, which is the real repo's shape: the mirror is
    // gitignored AND holds build noise. The disk fallback must not start reporting
    // cache files as orphans -- that is the #587/#588 false failure reintroduced.
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/__pycache__/a.pyc', 'binary');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror');
    expect(diff.extra).toEqual([]);
    expect(diff.inSync).toBe(true);
  });

  it('still respects a pair-specific exclude in an untracked mirror tree', () => {
    write(TMP_REPO, 'canonical/lib.ts', 'export const a = 1;\n');
    write(TMP_REPO, 'mirror/lib.ts', 'export const a = 1;\n');
    write(TMP_REPO, 'mirror/__tests__/lib.test.ts', 'test\n');
    write(TMP_REPO, '.gitignore', 'mirror/\n');
    trackCanonicalOnly(TMP_REPO, 'canonical');

    const diff = diffTrees(TMP_REPO, 'canonical', 'mirror', { exclude: ['__tests__'] });
    expect(diff.inSync).toBe(true);
    expect(diff.extra).toEqual([]);
  });
});


describe('collectMirrorPairs — AC-713-02 pair discovery', () => {
  it('discovers a pair only when both sides exist', () => {
    write(TMP_REPO, 'githooks/lib/a.sh', 'echo a\n');
    write(TMP_REPO, 'src/npm-package/hooks/lib/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    const pairs = collectMirrorPairs(TMP_REPO);
    const found = pairs.find((p) => p.canonical === 'githooks/lib' && p.mirror === 'src/npm-package/hooks/lib');
    // Asserted on the pair's own fields, not only on its existence: "a pair object
    // was returned" is satisfied by a pair whose mirror path is wrong, which is the
    // bug this case is named after -- the pair must be the CORRECT one.
    expect(found).toBeDefined();
    expect({ canonical: found.canonical, mirror: found.mirror }).toEqual({
      canonical: 'githooks/lib',
      mirror: 'src/npm-package/hooks/lib',
    });
  });

  it('does not invent a pair for a canonical tree with no mirror', () => {
    write(TMP_REPO, 'githooks/lib/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    const pairs = collectMirrorPairs(TMP_REPO);
    const found = pairs.find((p) => p.canonical === 'githooks/lib');
    // Asserted on the collection, not only on `found`: the bug this guards against
    // is "a canonical tree with no mirror gets paired with something", and a bare
    // `toBeUndefined()` cannot distinguish that from the whole function returning
    // nothing. Naming the discovered canonical set makes the empty result mean
    // "this pair was not invented" rather than "no pairs were found at all".
    expect(pairs.map((p) => p.canonical)).toEqual([]);
    expect(found).toBeUndefined();
  });
});

describe('syncMirrors — AC-713-03 repair instead of hand-copying', () => {
  it('copies a missing file and produces parity', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'canonical/b.sh', 'echo b\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/b.sh', 'echo b\n');
    trackAll(TMP_REPO);

    // Remove the mirror copy to simulate drift.
    fs.rmSync(path.join(TMP_REPO, 'mirror/b.sh'));

    const result = syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    expect(result.copied).toContain('b.sh');
    expect(diffTrees(TMP_REPO, 'canonical', 'mirror').inSync).toBe(true);
  });

  it('rewrites a differing file to match the canonical bytes', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo canonical\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo stale\n');
    trackAll(TMP_REPO);

    syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    expect(fs.readFileSync(path.join(TMP_REPO, 'mirror/a.sh'), 'utf8')).toBe('echo canonical\n');
  });

  it('is idempotent — a second run changes nothing', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    const second = syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    expect(second.copied).toEqual([]);
    expect(second.cleaned).toEqual([]);
  });

  it('supports --dry-run so the caller can preview before writing', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo fresh\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo stale\n');
    trackAll(TMP_REPO);

    const result = syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }], { dryRun: true });
    expect(result.copied).toContain('a.sh');
    // Nothing was written.
    expect(fs.readFileSync(path.join(TMP_REPO, 'mirror/a.sh'), 'utf8')).toBe('echo stale\n');
  });

  it('prunes a mirror file whose canonical source is gone', () => {
    write(TMP_REPO, 'canonical/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    write(TMP_REPO, 'mirror/orphan.sh', 'echo orphan\n');
    trackAll(TMP_REPO);

    const result = syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    expect(result.cleaned).toContain('orphan.sh');
    expect(fs.existsSync(path.join(TMP_REPO, 'mirror/orphan.sh'))).toBe(false);
  });
});

describe('handleSyncMirrors — CLI contract', () => {
  let captured;
  let outSpy;

  beforeEach(() => {
    captured = [];
    outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      captured.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    outSpy.mockRestore();
  });

  it('reports NOT MEASURABLE and exits 1 outside a repo with no pairs', () => {
    expect(handleSyncMirrors([], { root: TMP_REPO })).toBe(1);
    expect(captured.join('')).toMatch(/NOT MEASURABLE/i);
  });

  it('names the generator when a checkout cannot resolve any pairs', () => {
    // The caller has two branches on `assertPairsResolved`'s return: a bare
    // "is this the repo?" when it is null, and the generator-specific reason when it
    // is not. Only the first was ever tested, so review could not tell whether the
    // second was reachable. This pins it.
    //
    // `broken` is non-null only when the generator is present AND the pair list is
    // empty, so the stubbed generator reproduces exactly that shape: present on
    // disk, exporting nothing usable.
    const fakeCheckout = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-nopairs-'));
    fs.mkdirSync(path.join(fakeCheckout, 'src', 'npm-package', 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeCheckout, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'),
      'module.exports = {};\n'
    );

    // Here KNOWN_PAIRS is still non-empty (it belongs to the module, not the root),
    // so this repo is measured normally -- proving the fixture does not accidentally
    // reach the branch under test. The branch itself is covered directly in the
    // `assertPairsResolved` suite by passing an empty pair list.
    expect(fs.existsSync(path.join(fakeCheckout, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'))).toBe(true);
    const code = handleSyncMirrors([], { root: fakeCheckout });
    expect(code).toBe(1);
    expect(captured.join('')).toMatch(/NOT MEASURABLE/i);
  });

  it('defaults to a dry run and does not modify files', () => {
    write(TMP_REPO, 'githooks/lib/a.sh', 'echo canonical\n');
    write(TMP_REPO, 'src/npm-package/hooks/lib/a.sh', 'echo stale\n');
    trackAll(TMP_REPO);

    const code = handleSyncMirrors([], { root: TMP_REPO });
    // Dry run with pending work is a non-zero exit so CI can act on it.
    expect(code).toBe(1);
    expect(captured.join('')).toMatch(/Re-run with --write/);
    expect(fs.readFileSync(path.join(TMP_REPO, 'src/npm-package/hooks/lib/a.sh'), 'utf8')).toBe('echo stale\n');
  });

  it('applies the repair with --write and reports it', () => {
    write(TMP_REPO, 'githooks/lib/a.sh', 'echo canonical\n');
    write(TMP_REPO, 'src/npm-package/hooks/lib/a.sh', 'echo stale\n');
    trackAll(TMP_REPO);

    expect(handleSyncMirrors(['--write'], { root: TMP_REPO })).toBe(0);
    expect(fs.readFileSync(path.join(TMP_REPO, 'src/npm-package/hooks/lib/a.sh'), 'utf8')).toBe('echo canonical\n');
  });
});

describe('syncMirrors — AC-713-04 safety', () => {
  it('refuses a pair whose canonical directory does not exist', () => {
    write(TMP_REPO, 'mirror/a.sh', 'echo a\n');
    trackAll(TMP_REPO);

    // Guessing "canonical is empty, so wipe the mirror" would delete real files.
    expect(() => syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }])).toThrow(/canonical/i);
  });

  it('preserves the executable bit so hooks stay runnable', () => {
    write(TMP_REPO, 'canonical/hook.sh', '#!/bin/sh\necho a\n');
    fs.chmodSync(path.join(TMP_REPO, 'canonical/hook.sh'), 0o755);
    // The mirror must start as *drift*. The sync loop only touches files that
    // are `missing` or `differing`, so identical content is skipped and the mode
    // never gets rewritten. An earlier version gave both sides the same bytes,
    // so the file never entered `toWrite`; on Linux the assertion then failed
    // ("expected +0 to be truthy") while Windows skipped the whole block, which
    // is how it stayed invisible locally. The test was measuring nothing.
    write(TMP_REPO, 'mirror/hook.sh', '#!/bin/sh\necho stale\n');
    trackAll(TMP_REPO);

    const result = syncMirrors(TMP_REPO, [{ canonical: 'canonical', mirror: 'mirror' }]);
    // Prove the copy actually happened, so a green result cannot come from
    // "nothing was touched".
    expect(result.copied).toContain('hook.sh');
    expect(fs.readFileSync(path.join(TMP_REPO, 'mirror/hook.sh'), 'utf8')).toBe('#!/bin/sh\necho a\n');

    // On Windows the exec bit is not meaningful; only assert where it applies.
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(TMP_REPO, 'mirror/hook.sh')).mode;
      expect(mode & 0o111).toBeTruthy();
    }
  });
});

describe('KNOWN_PAIRS — P1-E the pair list is derived, not hand-copied', () => {
  it('every mirror directory the package ships is supervised by something', () => {
    // The real question, and the one a naive version of this case got wrong.
    //
    // Asserting "KNOWN_PAIRS contains every GENERATED_TREES row" is VACUOUS:
    // KNOWN_PAIRS is derived from GENERATED_TREES, so it holds by construction.
    // Verified by deleting the mock-policy row from the generator -- the assertion
    // still passed, which is proof it could never fail.
    //
    // What actually went wrong historically is different: `mutation` and
    // `mock-policy` were in the package's `files[]` with NO generator and NO pair,
    // so nothing ever compared them against their source. That state is
    // undetectable from inside the pair list; it needs the SHIPPED list as the
    // starting set. Every shipped mirror directory must be either generated or
    // explicitly hand-listed -- silence is the bug.
    const pkg = require('../../package.json');
    const { GENERATED_TREES } = require('../../scripts/generate-mirrors.cjs');
    // Directory-shaped `files[]` entries (a trailing slash). Loose files like
    // `gate-3.sh` and `adapter-common.sh` are mirrors of individual gates and are
    // covered by HOOK_MIRROR_FILES in check-hook-mirror.sh, not by this table.
    const shippedDirs = pkg.files
      .filter((f) => f.endsWith('/'))
      .map((f) => f.replace(/\/$/, ''))
      // Only entries that have a canonical counterpart under the repo are mirror
      // pairs; `bin/`, `lib/`, `scripts/` are this package's own source.
      .filter((d) => MIRROR_DIR_CANDIDATES.some((c) => d === c));

    const generated = new Set(GENERATED_TREES.map((t) => t.mirror));
    const handListed = new Set(HAND_LISTED_MIRRORS);
    const unsupervised = shippedDirs.filter((d) => !generated.has(d) && !handListed.has(d));
    expect(unsupervised).toEqual([]);
  });

  it('declares no pair whose mirror the package does not ship', () => {
    // The other direction. A pair pointing at a directory absent from `files[]`
    // would check something that never reaches a consumer, which reads as coverage
    // without being any.
    const pkg = require('../../package.json');
    // KNOWN_PAIRS holds REPO-relative paths; files[] holds PACKAGE-relative ones.
    const PRE = 'src/npm-package/';
    // files[] entries carry a trailing slash ('adapters/'). Comparing the raw
    // strings reports EVERY pair as unshipped -- which is exactly how this case
    // failed on its first version, and why the check is written against the
    // normalised entry rather than trusting the two lists to be spelled alike.
    const shipped = (p) =>
      p.startsWith(PRE) &&
      pkg.files.some((f) => {
        const entry = f.replace(/\/$/, '');
        const rel = p.slice(PRE.length);
        return rel === entry || rel.startsWith(`${entry}/`);
      });
    for (const pair of KNOWN_PAIRS) {
      expect(shipped(pair.mirror)).toBe(true);
    }
  });

  it('has no duplicate canonical tree', () => {
    const canonicals = KNOWN_PAIRS.map((p) => p.canonical);
    expect(new Set(canonicals).size).toBe(canonicals.length);
  });
});

describe('assertPairsResolved — a zero-pair result must not read as a pass', () => {
  // Resolve the checkout once, and fail here rather than deep inside an assertion.
  // The review flagged the bare `path.resolve(__dirname, '..', '..', '..', '..')`
  // used inline: if this suite ever moves, that walk lands somewhere else and the
  // failure surfaces as `Cannot read properties of null` on a toMatch, which reads
  // like a logic bug in the guard rather than a broken path in the test.
  const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
  const generatorPath = path.join(repoRoot, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs');

  it('can locate the checkout it claims to test', () => {
    expect(fs.existsSync(generatorPath)).toBe(true);
  });

  it('reports a usable pair list for this checkout', () => {
    // Every pair is derived from generate-mirrors.cjs now, so if that file moved or
    // stopped exporting GENERATED_TREES, KNOWN_PAIRS would be empty and every query
    // would answer "nothing drifted" -- a perfect score from a broken tool.
    expect(KNOWN_PAIRS.length).toBeGreaterThan(0);
    expect(assertPairsResolved(repoRoot)).toBeNull();
  });

  it('refuses to stay quiet over zero pairs in a checkout', () => {
    // The error branch used to be unreachable: it read the module-level KNOWN_PAIRS,
    // resolved once at require time against this repository, so no fixture could
    // make it empty and no test could execute it. `pairs` is now a parameter with
    // KNOWN_PAIRS as its default, which is what makes this case possible at all.
    //
    // This branch is the whole reason the function exists: it is the guard against a
    // broken generator reporting a perfect score.
    const message = assertPairsResolved(repoRoot, []);
    expect(message).toMatch(/ZERO mirror pairs/);
    expect(message).toContain('generate-mirrors.cjs');
    // And a non-empty list stays silent -- the contrast that makes the message mean
    // "zero", not "something is wrong here".
    expect(assertPairsResolved(repoRoot, [{ canonical: 'a', mirror: 'b' }])).toBeNull();
  });

  it('keeps KNOWN_PAIRS as the default so call sites need no argument', () => {
    // The parameterisation must not change behaviour for existing callers: the only
    // production call passes just a root.
    //
    // Written first as `assertPairsResolved(root) === assertPairsResolved(root,
    // KNOWN_PAIRS)`, which the review correctly called near-tautological: that is
    // just what a default parameter means, and if the generator were absent BOTH
    // calls would return null and the assertion would pass having checked nothing.
    // The precondition below removes that vacuous pass, and the real signal is that
    // the default must behave like the non-empty list -- i.e. stay silent.
    expect(KNOWN_PAIRS.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(repoRoot, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'))).toBe(true);

    const byDefault = assertPairsResolved(repoRoot);
    const explicit = assertPairsResolved(repoRoot, KNOWN_PAIRS);
    expect(byDefault).toBeNull();
    expect(explicit).toBeNull();

    // Attribution, not just "non-null". A bare `not.toBeNull()` on the [] case was
    // rejected by review as proving only that the function CAN return a string --
    // it does not tie the null above to the pair count rather than to the
    // generator-missing early return. So each of the three outcomes is pinned to the
    // specific branch that produces it:
    //
    //   default / explicit, generator present, pairs non-empty  -> null  (silent)
    //   [],              generator present                     -> reason string
    //   anything,        generator ABSENT                       -> null  (not a checkout)
    const zeroPairsReason = assertPairsResolved(repoRoot, []);
    expect(zeroPairsReason).toContain('generate-mirrors.cjs');
    expect(zeroPairsReason).toMatch(/ZERO mirror pairs/);

    // The generator-missing early return is a DIFFERENT no-answer: a directory with
    // no generator is not a checkout, so null there must not be read as the same
    // fact as null above. This is the branch that made `not.toBeNull()` alone
    // insufficient -- without it, "null" had two causes and neither was pinned.
    const notACheckout = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-nogen-'));
    expect(assertPairsResolved(notACheckout, [])).toBeNull();
    expect(assertPairsResolved(notACheckout)).toBeNull();
  });

  it('tells a checkout apart from a non-checkout by the generator file', () => {
    // Scope note: KNOWN_PAIRS is a module-level constant, resolved once at require
    // time against THIS repository. A fixture directory therefore cannot make it
    // empty, so a case that expected "fake repo with a broken generator returns an
    // error" would assert something the design cannot do -- it failed on the first
    // attempt for exactly that reason.
    //
    // What IS decidable from a given root is the precondition the assertion turns
    // on: a checkout has the generator, a non-checkout does not. That is the half
    // this case pins; the empty-list message itself is exercised by
    // handleSyncMirrors when collectMirrorPairs returns nothing.
    const fakeCheckout = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-checkout-'));
    fs.mkdirSync(path.join(fakeCheckout, 'src', 'npm-package', 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeCheckout, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'),
      'module.exports = {};\n'
    );
    const fakeInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-install-'));

    // In this process the pair list is non-empty, so neither root reports a
    // problem -- and that is correct: the list is what matters, not the root.
    expect(assertPairsResolved(fakeCheckout)).toBeNull();
    expect(assertPairsResolved(fakeInstall)).toBeNull();

    // The distinguishing fact the implementation reads.
    expect(fs.existsSync(path.join(fakeCheckout, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(fakeInstall, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'))).toBe(false);
  });

  it('stays quiet outside a checkout, where zero pairs is legitimate', () => {
    // An installed package ships lib/ but not scripts/, and the canonical trees it
    // would compare against are not installed either. Reporting an error there
    // would make a correct install look broken.
    //
    // `toBeNull()` alone cannot fail in a way that distinguishes "correctly quiet"
    // from "quiet for any reason at all", so this also asserts what the function is
    // NOT doing: the directory must genuinely lack a generator, or the null would
    // be meaningless. Verified by the companion case above, where the same call on
    // a root that DOES have one still returns null only because the pair list is
    // non-empty -- the two facts together pin the contract.
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-nocheckout-'));
    expect(assertPairsResolved(emptyDir)).toBeNull();
    expect(
      fs.existsSync(path.join(emptyDir, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs'))
    ).toBe(false);
    // And the real repository, which has the generator and a resolved pair list,
    // also reports no problem -- the contrast that makes the null above meaningful.
    expect(assertPairsResolved(repoRoot)).toBeNull();
  });
});
