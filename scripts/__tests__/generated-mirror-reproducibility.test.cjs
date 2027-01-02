#!/usr/bin/env node
/**
 * @test REQ-E1 — the generated mirror reproduces the canonical tree byte-for-byte
 * @intent P1-E step 1 moved `src/npm-package/adapters/` (199 files) out of version
 *         control: it is now produced by `scripts/generate-mirrors.cjs`, which
 *         `prepare` runs on every install and prepack runs before publishing.
 *
 *         That changes what mirror-parity CAN assert. The old check compared two
 *         committed trees; with one committed tree there is nothing to compare, so
 *         the question becomes whether the generator reproduces the canonical tree
 *         exactly. This is a stronger claim, not a weaker one: the old check could
 *         only ever confirm that two copies happened to agree -- and two copies can
 *         be equally wrong, which is what #683 (4953 bytes of stale gate-3.sh) and
 *         v0.27.3 (a mirror-only fix rolled back at the next publish) both were.
 *
 *         The three things that must hold, and they fail independently:
 *
 *         1. REPRODUCIBLE. Generating from a clean canonical tree yields a tree
 *            byte-identical to the canonical one. If the generator silently drops
 *            a file type (it copies directories and `.sh` files; the 255 yml/md/
 *            xml/gradle files under githooks/adapters/plugins/ only survive because
 *            `copyDir` recurses), the published package is missing files nobody
 *            notices until a user cannot lint C code.
 *         2. NOT TRACKED. The mirror must be gitignored. If it drifts back into
 *            version control, "edit the wrong copy" becomes possible again, and the
 *            whole point of the step is that it stops being possible.
 *         3. NON-EMPTY AND COMPLETE. A generator that produces zero files, or
 *            stops at the top level, passes a naive "no diff" check against an
 *            empty directory. The file count is asserted against the canonical
 *            tree, not against a number in this file.
 * @covers REQ-E1
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const childProcess = require('node:child_process');

const { test: nodeTest } = require('node:test');
// Runs under vitest (which injects globals) and under `node --test` (which does
// not). A file that registers only node:test cases reports "No test suite found"
// under vitest, and G-TEST/G-COVERAGE collects this directory with vitest -- so a one-runner
// file is either a silent skip or a spurious failure, depending who looks.
const it = typeof globalThis.it === 'function' ? globalThis.it : nodeTest;

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CANONICAL = path.join(REPO_ROOT, 'githooks', 'adapters');
const MIRROR = path.join(REPO_ROOT, 'src', 'npm-package', 'adapters');
const GENERATOR = path.join(REPO_ROOT, 'src', 'npm-package', 'scripts', 'generate-mirrors.cjs');

/**
 * Build a scratch checkout that carries only what the generator reads, so the
 * reproducibility tests never write into the live tree.
 *
 * WHY: this suite used to run generate-mirrors.cjs against REPO_ROOT. Under
 * vitest the workers run in parallel, and gate-runner.test.js was copying
 * src/npm-package at the same moment -- the generator recreates src/npm-package/
 * hooks/lib in place, so cpSync saw ENOENT on a file that was between delete and
 * recreate. That was an intermittent red on CI, not a product defect.
 */
function makeScratchCheckout() {
  const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'xpgate-mirrors-'));
  const copy = (rel) => {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) return;
    const dest = path.join(scratch, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
  };
  // Trees the generator reads (canonical sources) and the scripts/helpers it runs.
  for (const rel of [
    'githooks/adapters', 'githooks/lib',
    'src/build-integrity', 'skills',
    'src/mutation', 'src/mock-policy', 'src/principles',
    'src/gates',
    'src/npm-package/scripts', 'src/npm-package/lib',
  ]) copy(rel);
  // plugins/: skip build/test noise the generator also skips, so the scratch
  // does not copy every platform's node_modules.
  const pluginSrc = path.join(REPO_ROOT, 'plugins');
  if (fs.existsSync(pluginSrc)) {
    fs.cpSync(pluginSrc, path.join(scratch, 'plugins'), {
      recursive: true,
      filter: (src) => !SKIP_DIRS.has(path.basename(src)),
    });
  }
  return scratch;
}

/** Run the generator against a scratch checkout (XP_GATE_REPO_ROOT override). */
function runGeneratorIn(scratch) {
  return childProcess.spawnSync(process.execPath, [GENERATOR, '--quiet'], {
    cwd: REPO_ROOT,
    env: { ...process.env, XP_GATE_REPO_ROOT: scratch },
    encoding: 'utf8',
    timeout: 180000,
  });
}

// The generator's own skip list (sync-package-content.js SKIP_DIRS). The test must
// apply the same exclusions, or it compares a canonical listing that includes
// build artefacts no generator should ever copy -- `githooks/lib/__pycache__/*.pyc`
// is produced by running the Python helpers, is not tracked, and appeared in the
// canonical listing as soon as this file started checking githooks/lib. That made
// REQ-E1-05 fail for a correct generator: the right answer is "not copied", and the
// test was asserting "copied".
//
// `reinstall-xp-gate` is excluded for a packaging reason, not a tooling one: the
// skill uninstalls and reinstalls xp-gate, so a copy inside the package would
// delete itself mid-run. No mirror is expected to carry it.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.opencode', '__pycache__', '__tests__', 'reinstall-xp-gate']);
const SKIP_FILES = new Set(['package-lock.json']);
const SKIP_FILE_SUFFIXES = ['.lock', '.js.map'];

/** Every file under `dir` that the generator is expected to copy, relative, sorted. */
function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      throw new Error(`cannot read ${current}: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        if (SKIP_FILES.has(entry.name)) continue;
        if (SKIP_FILE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
        out.push(path.relative(dir, full).split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  return out.sort();
}

it('REQ-E1-01: the generator reproduces githooks/adapters byte-for-byte', () => {
  const before = listFiles(CANONICAL);
  assert.ok(before.length > 100,
    'the canonical adapter tree must be substantial, got ' + before.length + ' files');

  const scratch = makeScratchCheckout();
  const run = runGeneratorIn(scratch);
  assert.strictEqual(run.status, 0,
    'generate-mirrors.cjs must succeed: ' + String(run.stderr).slice(0, 300));

  const mirror = path.join(scratch, 'src', 'npm-package', 'adapters');
  assert.ok(fs.existsSync(mirror), 'the generator must create src/npm-package/adapters/');

  // Completeness first: a generator that emits a subset passes a per-file
  // comparison that iterates only over what it produced.
  const generated = listFiles(mirror);
  assert.deepStrictEqual(generated, before,
    'the generated tree must contain exactly the canonical file set, no more and no fewer');

  const mismatched = [];
  for (const relative of before) {
    const a = fs.readFileSync(path.join(CANONICAL, relative));
    const b = fs.readFileSync(path.join(mirror, relative));
    if (!a.equals(b)) mismatched.push(relative);
  }
  assert.deepStrictEqual(mismatched, [],
    'these files were not reproduced byte-for-byte: ' + JSON.stringify(mismatched.slice(0, 10)));
});

it('REQ-E1-02: the generated mirror is not tracked by git', () => {
  // If it comes back into version control, the second copy becomes editable again
  // and the defect class this step removes returns with no test to notice.
  const tracked = childProcess.execFileSync('git', ['ls-files', 'src/npm-package/adapters'], {
    cwd: REPO_ROOT, encoding: 'utf8',
  }).trim();
  assert.strictEqual(tracked, '',
    'src/npm-package/adapters/ must not be tracked; found: ' + tracked.split('\n').slice(0, 5).join(', '));

  // And it must be ignored positively, not merely untracked -- an untracked
  // directory shows up in `git status` as noise and invites `git add -A`.
  // Trailing slash: a directory-only .gitignore entry makes check-ignore return 1
  // for a not-yet-generated directory path without it (measured in a fresh
  // worktree before the generator had run).
  const ignored = childProcess.spawnSync('git', ['check-ignore', '-q', 'src/npm-package/adapters/'], {
    cwd: REPO_ROOT,
  });
  assert.strictEqual(ignored.status, 0, 'src/npm-package/adapters/ must be gitignored');
});

it('REQ-E1-03: publishing still ships the adapters', () => {
  // The mirror exists to be packed. Moving it out of git is only safe while
  // package.json still lists it and prepack still runs the sync -- otherwise the
  // tarball silently ships without adapters and every consumer loses linting.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('adapters/'),
    'package.json files[] must still include adapters/, got ' + JSON.stringify(pkg.files));

  const prepack = String(pkg.scripts.prepack || '');
  assert.match(prepack, /sync-package-content\.js/,
    'prepack must still run the mirror sync, got: ' + prepack);

  // `prepare` keeps the mirror present for development and tests, which read it
  // without running prepack.
  assert.match(String(pkg.scripts.prepare || ''), /generate-mirrors\.cjs/,
    'prepare must generate the mirrors so a fresh clone can run the test suite');
});

// P1-E step 1 moved adapters out of version control. This step does the same for
// the three trees that are already byte-identical mirrors and were still committed
// twice -- 97 files of duplication, each one a place to edit by mistake.
//
// The pairs are declared HERE rather than imported from the generator: a test that
// reads the same table it is checking cannot notice a pair missing from it. If the
// generator silently stops handling `skills`, an imported table simply gets shorter
// and every case still passes.
const MIRROR_PAIRS = Object.freeze([
  { name: 'adapters', canonical: path.join(REPO_ROOT, 'githooks', 'adapters'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'adapters') },
  { name: 'hooks/lib', canonical: path.join(REPO_ROOT, 'githooks', 'lib'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'hooks', 'lib') },
  { name: 'build-integrity', canonical: path.join(REPO_ROOT, 'src', 'build-integrity'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'build-integrity') },
  { name: 'skills', canonical: path.join(REPO_ROOT, 'skills'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'skills') },
  // #790: the three module mirrors were added to GENERATED_TREES in P1-E step 3/4
  // but were never added to this reproducibility table. Extend the byte-for-byte
  // proof to the full generated set so a generator regression cannot hide here.
  { name: 'mutation', canonical: path.join(REPO_ROOT, 'src', 'mutation'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'mutation') },
  { name: 'mock-policy', canonical: path.join(REPO_ROOT, 'src', 'mock-policy'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'mock-policy') },
  { name: 'principles', canonical: path.join(REPO_ROOT, 'src', 'principles'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'principles') },
  // gates/: in GENERATED_TREES since the SC-01 fix; the reproducibility proof
  // must cover it too (CI-01).
  { name: 'gates', canonical: path.join(REPO_ROOT, 'src', 'gates'), mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'gates') },
  // P1-E step 5: plugins mirror is generated, not committed. `AGENTS.md` is
  // maintainer documentation and is not shipped. The platform `skills/` trees
  // (claude-code, opencode, dsh and — since 31021f21 — qoder) are build artifacts
  // injected from repo-root `skills/`; their content is byte-checked by
  // skills-mirror-parity.test.cjs, so they are excluded from this
  // canonical-vs-generated comparison.
  {
    name: 'plugins',
    canonical: path.join(REPO_ROOT, 'plugins'),
    mirror: path.join(REPO_ROOT, 'src', 'npm-package', 'plugins'),
    exclude: ['AGENTS.md', 'claude-code/skills', 'opencode/skills', 'dsh/skills', 'qoder/skills'],
  },
]);

for (const pair of MIRROR_PAIRS) {
  it(`REQ-E1-05: the generator reproduces ${pair.name} byte-for-byte`, () => {
    // `src/principles` is deliberately absent: it is still edited in place by
    // another workstream, and two producers writing one tree is how a mirror gets
    // its content decided by whichever process ran last. It is the one pair that
    // still needs step 1's treatment.
    const excluded = (rel) => (pair.exclude ?? []).some((p) => rel === p || rel.startsWith(`${p}/`));
    const before = listFiles(pair.canonical).filter((rel) => !excluded(rel));
    assert.ok(before.length > 0,
      `the canonical ${pair.name} tree must not be empty, got ${before.length} files`);

    const scratch = makeScratchCheckout();
    const run = runGeneratorIn(scratch);
    assert.strictEqual(run.status, 0,
      'generate-mirrors.cjs must succeed: ' + String(run.stderr).slice(0, 300));

    const scratchMirror = path.join(scratch, 'src', 'npm-package', path.relative(path.join(REPO_ROOT, 'src', 'npm-package'), pair.mirror));
    const generated = listFiles(scratchMirror).filter((rel) => !excluded(rel));
    assert.deepStrictEqual(generated, before,
      `the generated ${pair.name} tree must contain exactly the canonical file set`);

    const mismatched = before.filter((relative) =>
      !fs.readFileSync(path.join(pair.canonical, relative))
        .equals(fs.readFileSync(path.join(scratchMirror, relative))));
    assert.deepStrictEqual(mismatched, [],
      `these ${pair.name} files were not reproduced byte-for-byte: ` + JSON.stringify(mismatched.slice(0, 10)));
  });

  it(`REQ-E1-06: the ${pair.name} mirror is not tracked by git`, () => {
    const relativeMirror = path.relative(REPO_ROOT, pair.mirror).split(path.sep).join('/');
    const tracked = childProcess.execFileSync('git', ['ls-files', '--', relativeMirror], {
      cwd: REPO_ROOT, encoding: 'utf8',
    }).trim();
    assert.strictEqual(tracked, '',
      `${relativeMirror}/ must not be tracked; found: ` + tracked.split('\n').slice(0, 5).join(', '));

    const ignored = childProcess.spawnSync('git', ['check-ignore', '-q', `${relativeMirror}/`], {
      cwd: REPO_ROOT,
    });
    assert.strictEqual(ignored.status, 0,
      `${relativeMirror}/ must be gitignored, not merely untracked`);
  });
}

it('REQ-E1-07: every generated tree is still published', () => {
  // The mirror exists to be packed. Taking a tree out of git is only safe while
  // package.json still ships it -- otherwise the tarball silently loses it.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'package.json'), 'utf8'));
  for (const entry of ['adapters/', 'hooks/', 'build-integrity/', 'skills/', 'plugins/']) {
    assert.ok(pkg.files.includes(entry),
      `package.json files[] must still include ${entry}, got ` + JSON.stringify(pkg.files));
  }
});

it('REQ-E1-04: generating never writes the canonical tree', () => {
  // P1-E step 1 makes the generator the only producer of the mirror. A generator
  // that also repairs its own source is a build step mutating the source of truth,
  // and it becomes reachable now that the mirror is gitignored: the old #683
  // "refresh stale adapter gate copy" logic wrote githooks/adapters/<f>, which
  // created an untracked githooks/adapters/sprint-gate.sh that nothing had ever
  // committed, and left the freshly generated mirror holding a file its source did
  // not. Drift in the canonical adapter copies is reported, never rewritten.
  //
  // Checked by taking a snapshot of every file's bytes and mtime before and after
  // a full generation: an in-place edit with identical content would still be a
  // write, and it is the write that corrupts a reviewer's diff.
  const snapshot = () => {
    const map = new Map();
    for (const relative of listFiles(CANONICAL)) {
      const full = path.join(CANONICAL, relative);
      let stat;
      let body;
      try {
        stat = fs.statSync(full);
        body = fs.readFileSync(full);
      } catch (err) {
        throw new Error(`cannot read ${full}: ${err instanceof Error ? err.message : String(err)}`);
      }
      map.set(relative, `${stat.size}:${stat.mtimeMs}:${body.toString('base64')}`);
    }
    return map;
  };

  const before = snapshot();
  const run = childProcess.spawnSync(process.execPath, [GENERATOR, '--quiet'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 180000,
  });
  assert.strictEqual(run.status, 0, 'generation must succeed: ' + String(run.stderr).slice(0, 300));
  const after = snapshot();

  const created = [...after.keys()].filter((k) => !before.has(k));
  const removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...before.keys()].filter((k) => after.has(k) && before.get(k) !== after.get(k));
  assert.deepStrictEqual(
    { created, removed, changed },
    { created: [], removed: [], changed: [] },
    'generating must not create, delete or modify anything under githooks/adapters/',
  );
});

// #790 design review F1/F4: a single exhaustive gate over ALL generated mirror
// trees, not just the 4 byte-for-byte pairs above. `git add -f` or a new mirror
// path must fail a test, not silently reintroduce a second editable copy.
it('REQ-E1-08: all 8 generated mirror trees are untracked, gitignored, and published', () => {
  const trees = [
    'adapters', 'principles', 'hooks/lib', 'build-integrity',
    'skills', 'mutation', 'mock-policy', 'gates',
  ];
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'src', 'npm-package', 'package.json'), 'utf8'));
  for (const tree of trees) {
    const rel = `src/npm-package/${tree}`;
    const tracked = childProcess.execFileSync('git', ['ls-files', '--', rel], {
      cwd: REPO_ROOT, encoding: 'utf8',
    }).trim();
    assert.strictEqual(tracked, '',
      `${rel}/ must not be tracked; found: ` + tracked.split('\n').slice(0, 5).join(', '));

    // Trailing slash: `git check-ignore` on a not-yet-existing directory path
    // returns 1 without it (measured in a worktree before generation ran), while
    // the .gitignore entry itself is directory-only (`src/npm-package/gates/`).
    const ignored = childProcess.spawnSync('git', ['check-ignore', '-q', `${rel}/`], { cwd: REPO_ROOT });
    assert.strictEqual(ignored.status, 0, `${rel}/ must be gitignored`);

    const filesEntry = tree === 'hooks/lib' ? 'hooks/' : `${tree}/`;
    assert.ok(pkg.files.includes(filesEntry),
      `package.json files[] must include ${filesEntry} so ${rel}/ ships; got ` + JSON.stringify(pkg.files));
  }
});
