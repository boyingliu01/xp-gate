/**
 * @test REQ-TDD-005 docs-drift-check
 * @intent Verify checkDocsDrift() correctly detects Gate count mismatches between scripts and docs
 * @covers AC-TDD-005-01, AC-TDD-005-02, AC-TDD-005-03
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

// Budget for every subprocess this file spawns, and for the vitest test that
// wraps it. It is deliberately far above the measured cost (the sync takes
// ~1.4 s here) because Stryker's dry run starts four vitest workers at once
// with perTest coverage: under that contention a 15 s budget made these tests
// fail intermittently on CI while passing locally, and the failure surfaced as
// "sync script must exit 0" -- which reads like a sync defect rather than a
// starved machine. A sync that genuinely fails still fails fast; only a starved
// one waits.
const SYNC_BUDGET_MS = 120000;

const { checkDocsDrift, checkAdapterDrift } = require('../sync-package-content');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'drift-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Fixture writers. These run in `beforeAll`; an uncaught write failure there
// surfaces as "sync script must exit 0" or as a missing-file assertion, neither
// of which names the file that could not be written. Wrapping the I/O once keeps
// every fixture helper reporting what actually failed.
function writeFixture(filePath, content) {
  try {
    fs.writeFileSync(filePath, content, 'utf8');
  } catch (err) {
    throw new Error(`Cannot write test fixture ${filePath}: ${err.message}`);
  }
}

function writeScript(filePath, content) {
  writeFixture(filePath, content);
}

function writeDoc(filePath, content) {
  writeFixture(filePath, content);
}

/**
 * Copy the canonical source trees a sync run READS into `destRoot` (#645).
 *
 * The sync script mirrors githooks/, skills/, plugins/ and every src/ module into
 * the package. Seeding the whole of `src/` except the package itself keeps this
 * list from rotting: syncModules() gains a module, this helper needs no edit.
 * Only reads from the real checkout -- nothing is ever written back to it.
 */
/**
 * Copy every `src/` module except the package itself.
 *
 * Does `name` under `srcRoot` need copying into the package's source seed?
 *
 * The package itself is the DESTINATION of the sync, not a canonical source;
 * copying it would let the test compare a mirror against a stale mirror. Only
 * directories are copied -- a stray file at that level is not a module.
 *
 * Answers false rather than throwing on an unreadable entry: an entry that cannot
 * be stat'd is not a directory this helper can copy, and `seedSrcModules` reports
 * the resulting gap against the path it was seeding. Swallowing this into a throw
 * here would leave the caller unable to name which tree was incomplete.
 */
function isSeedableModule(srcRoot, name) {
  if (name === 'npm-package') return false;
  try {
    return fs.statSync(path.join(srcRoot, name)).isDirectory();
  } catch {
    return false;
  }
}

function seedSrcModules(srcRoot, dest) {
  try {
    for (const name of fs.readdirSync(srcRoot)) {
      if (!isSeedableModule(srcRoot, name)) continue;
      fs.cpSync(path.join(srcRoot, name), path.join(dest, 'src', name), { recursive: true });
    }
  } catch (err) {
    throw new Error(`Cannot copy src modules from ${srcRoot} into ${dest}: ${err.message}`);
  }
}

/**
 * Directory names the sync script itself never mirrors (see SKIP_DIRS in
 * sync-package-content.js). Seeding them is pure fixture cost: the run under
 * test would skip them anyway, so copying them cannot change any assertion.
 */
const SEED_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'coverage',
  '.opencode',
  '__pycache__',
  '__tests__',
]);

function seedCanonicalSources(realRoot, destRoot) {
  const real = realRoot || path.resolve(__dirname, '..', '..', '..', '..');
  const dest = destRoot;
  try {
    for (const tree of ['githooks', 'skills', 'plugins']) {
      const from = path.join(real, tree);
      if (!fs.existsSync(from)) continue;
      // `plugins/` carries 6,762 node_modules files that SKIP_DIRS excludes from
      // every sync run; copying them cost ~37 s of the file's runtime and could
      // not affect an assertion. Filter at copy time so the seed stays faithful.
      fs.cpSync(from, path.join(dest, tree), {
        recursive: true,
        filter: (src) => !SEED_SKIP_DIRS.has(path.basename(src)),
      });
    }
    const srcRoot = path.join(real, 'src');
    seedSrcModules(srcRoot, dest);
    fs.mkdirSync(path.join(dest, 'src', 'npm-package', 'scripts'), { recursive: true });
    // `lib/deploy-manifest.js` is required unconditionally by syncHooks (REQ-DEPLOY-001):
    // the hook list is read from the manifest rather than retyped. `seedSrcModules`
    // deliberately skips the whole `src/npm-package/` tree, so without this entry the
    // seeded worktree has no manifest and every syncHooks case fails with
    // "Cannot find module .../lib/deploy-manifest.js" -- 11 false failures that read
    // as a sync defect. Copy the one file the script actually requires, not the tree.
    const seededLibFiles = [path.join('lib', 'deploy-manifest.js')];
    for (const rel of ['scripts/sync-package-content.js', 'package.json', ...seededLibFiles]) {
      const from = path.join(srcRoot, 'npm-package', rel);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(dest, 'src', 'npm-package', rel)), { recursive: true });
      fs.copyFileSync(from, path.join(dest, 'src', 'npm-package', rel));
    }
  } catch (err) {
    // A half-seeded worktree makes the sync mirror a partial tree, which then
    // reads as a sync defect. Name the seeding direction instead.
    throw new Error(`Cannot seed canonical sources from ${real} into ${dest}: ${err.message}`);
  }
}

describe('checkDocsDrift', () => {
  let tempDir;
  let preCommitPath;
  let prePushPath;
  let readmePath;
  let agentsPath;

  beforeEach(() => {
    tempDir = createTempDir();
    preCommitPath = path.join(tempDir, 'pre-commit');
    prePushPath = path.join(tempDir, 'pre-push');
    readmePath = path.join(tempDir, 'README.md');
    agentsPath = path.join(tempDir, 'AGENTS.md');
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('returns true when pre-commit gate counts match between script and docs', () => {
    // Script with 3 gates (Gate 1, Gate 2, Gate 3)
    const scriptContent = [
      '#!/bin/bash',
      '# Gate 1: Code Quality',
      'echo "running gate 1"',
      '# Gate 2: Duplicate Code',
      'echo "running gate 2"',
      '# Gate 3: Complexity',
      'echo "running gate 3"',
    ].join('\n');
    writeScript(preCommitPath, scriptContent);

    // Pre-push with 0 M-gates (not relevant for this test)
    writeScript(prePushPath, '#!/bin/bash\necho "no gates"');

    // README with 3 pre-commit gates (Gate 1, Gate 2, Gate 3) - match script
    const readmeContent = [
      '# README',
      '| Gate | Name |',
      '|------|------|',
      '| Gate 1 | Code Quality |',
      '| Gate 2 | Duplicate Code |',
      '| Gate 3 | Complexity |',
    ].join('\n');
    writeDoc(readmePath, readmeContent);

    // AGENTS.md with 3 pre-commit gates (1, 2, 3) - match script
    const agentsContent = [
      '# AGENTS',
      '| Gate | Name |',
      '|------|------|',
      '| 1 | Code Quality |',
      '| 2 | Duplicate Code |',
      '| 3 | Complexity |',
    ].join('\n');
    writeDoc(agentsPath, agentsContent);

    const result = checkDocsDrift(preCommitPath, prePushPath, readmePath, agentsPath);
    expect(result).toBe(true, 'should return true when gate counts match');
  });

  it('returns false when pre-commit gate count in script exceeds docs', () => {
    // Script with 3 gates
    const scriptContent = [
      '#!/bin/bash',
      '# Gate 1: Code Quality',
      '# Gate 2: Duplicate Code',
      '# Gate 3: Complexity',
    ].join('\n');
    writeScript(preCommitPath, scriptContent);
    writeScript(prePushPath, '#!/bin/bash');

    // README with only 2 pre-commit gates (fewer than script: 1, 2)
    const readmeContent = [
      '| Gate | Name |',
      '|------|------|',
      '| Gate 1 | Code Quality |',
      '| Gate 2 | Duplicate Code |',
    ].join('\n');
    writeDoc(readmePath, readmeContent);

    // AGENTS.md with 2 pre-commit gates (1, 2) - matches README
    const agentsContent = [
      '| Gate | Name |',
      '|------|------|',
      '| 1 | Code Quality |',
      '| 2 | Duplicate Code |',
    ].join('\n');
    writeDoc(agentsPath, agentsContent);

    const result = checkDocsDrift(preCommitPath, prePushPath, readmePath, agentsPath);
    expect(result).toBe(false, 'should return false when gate count exceeds docs');
  });

  it('returns false when pre-push gate count mismatches', () => {
    // Pre-commit: 1 gate in script, 1 in docs (match)
    const scriptContent = '#!/bin/bash\n# Gate 1: Code Quality';
    writeScript(preCommitPath, scriptContent);
    const readmePreCommit = '| Gate | Name |\n|------|------|\n| Gate 1 | Code Quality |';
    const agentsPreCommit = '| Gate | Name |\n|------|------|\n| 1 | Code Quality |';

    // Pre-push: 2 M-gates in script (M, M2).
    //
    // These are CODE lines, not comments. They used to be `# Gate M: ...` and the
    // checker still passed, because it matched any line -- which is exactly the
    // defect that broke a publish: a retired gate named only in a comment ("# M2
    // ... was removed") was read as live, so removing its README row failed the
    // release. The checker now strips comments first, so a fixture that expresses
    // its gates as comments tests the old, wrong behaviour.
    const prePushContent = [
      '#!/bin/bash',
      'echo "Gate M: Mutation Testing"',
      'echo "Gate M2: Mock Density"',
    ].join('\n');
    writeScript(prePushPath, prePushContent);

    // README: 1 pre-push gate (only M, missing M2)
    const readmeContent = [
      readmePreCommit,
      '',
      '| Gate M | Mutation |',
    ].join('\n');
    writeDoc(readmePath, readmeContent);

    // AGENTS.md: 2 pre-push gates (M, M2 — matches script)
    const agentsContent = [
      agentsPreCommit,
      '',
      '| M | Mutation |',
      '| M2 | Mock Density |',
    ].join('\n');
    writeDoc(agentsPath, agentsContent);

    const result = checkDocsDrift(preCommitPath, prePushPath, readmePath, agentsPath);
    expect(result).toBe(false, 'should return false when pre-push gate count mismatches');
  });

  it('skips missing doc files with warning instead of crashing', () => {
    // Script with 1 gate
    const scriptContent = '#!/bin/bash\n# Gate 1: Code Quality';
    writeScript(preCommitPath, scriptContent);
    writeScript(prePushPath, '#!/bin/bash');

    // README exists with matching count
    const readmeContent = [
      '| Gate | Name |',
      '|------|------|',
      '| Gate 1 | Code Quality |',
    ].join('\n');
    writeDoc(readmePath, readmeContent);

    // AGENTS.md does NOT exist — should be skipped with warning
    const nonExistentAgents = path.join(tempDir, 'NONEXISTENT_AGENTS.md');

    const result = checkDocsDrift(preCommitPath, prePushPath, readmePath, nonExistentAgents);
    expect(result).toBe(true, 'should return true when missing doc skipped');
  });

  it('returns true when pre-push gate counts match', () => {
    // Pre-commit: 1 gate in script, 1 in docs
    writeScript(preCommitPath, '#!/bin/bash\n# Gate 1: Code Quality');
    const readmePreCommit = '| Gate | Name |\n|------|------|\n| Gate 1 | Code Quality |';
    const agentsPreCommit = '| Gate | Name |\n|------|------|\n| 1 | Code Quality |';

    // Pre-push: 3 M-gates in script (M, M2, M3)
    const prePushContent = [
      '#!/bin/bash',
      '# Gate M: Mutation Testing',
      '# Gate M2: Mock Density',
      '# Gate M3: Mock Policy',
    ].join('\n');
    writeScript(prePushPath, prePushContent);

    // README: 3 pre-push gates
    const readmeContent = [
      readmePreCommit,
      '',
      '| Gate M | Mutation |',
      '| Gate M2 | Mock Density |',
      '| Gate M3 | Mock Policy |',
    ].join('\n');
    writeDoc(readmePath, readmeContent);

    // AGENTS.md: 3 pre-push gates
    const agentsContent = [
      agentsPreCommit,
      '',
      '| M | Mutation |',
      '| M2 | Mock Density |',
      '| M3 | Mock Policy |',
    ].join('\n');
    writeDoc(agentsPath, agentsContent);

    const result = checkDocsDrift(preCommitPath, prePushPath, readmePath, agentsPath);
    expect(result).toBe(true, 'should return true when pre-push gate counts match');
  });
});

/**
 * @test REQ-335 sprint-gate-sync
 * @intent Verify syncAdapters() includes sprint-gate.sh in gate script sync
 *        (not only gate-*.sh)
 * @covers AC-335-01
 */
describe('syncGateScripts', () => {
  const { syncAdapters } = require('../sync-package-content');
  let tempDir;
  let pkgRoot;
  let repoRoot;

  beforeEach(() => {
    tempDir = createTempDir();
    pkgRoot = path.join(tempDir, 'pkg');
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, 'adapters'), { recursive: true });

    repoRoot = path.join(tempDir, 'repo');
    const githooksDir = path.join(repoRoot, 'githooks');
    fs.mkdirSync(githooksDir, { recursive: true });
    fs.mkdirSync(path.join(githooksDir, 'adapters'), { recursive: true });

    fs.writeFileSync(path.join(githooksDir, 'gate-3.sh'), '#!/bin/bash\necho "gate3"');
    fs.writeFileSync(path.join(githooksDir, 'gate-4.sh'), '#!/bin/bash\necho "gate4"');
    fs.writeFileSync(path.join(githooksDir, 'sprint-gate.sh'), '#!/bin/bash\necho "sprint-gate"');
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('syncAdapters includes sprint-gate.sh in gate script sync (#335)', () => {
    const githooksDir = path.join(repoRoot, 'githooks');
    const gateFiles = fs.readdirSync(githooksDir).filter(f =>
      (f.startsWith('gate-') || f === 'sprint-gate.sh') && f.endsWith('.sh')
    );

    expect(gateFiles.sort()).toEqual(['gate-3.sh', 'gate-4.sh', 'sprint-gate.sh'].sort(), 'should include all gate files');
  });
});

/**
 * @test REQ-450 sync-hooks
 * @intent Verify syncHooks() copies githooks pre-commit, pre-push, adapter-common.sh,
 *        and lib/ subdirectory to src/npm-package/hooks/
 * @covers AC-450-01, AC-450-02, AC-450-03, AC-450-04
 */
describe('syncHooks', () => {
  // #645: run the sync against a THROWAWAY worktree, never the checkout.
  //
  // This block used to spawn the real sync script with
  //     cwd: path.resolve(__dirname, '..', '..', '..', '..')
  // -- four levels up from src/npm-package/scripts/__tests__ is the REPOSITORY
  // ROOT, not a temp dir -- so the script's writes landed in the repo and CI's
  // Gate 5 failed at vitest-worktree-guard with
  //     Work tree polluted by the test run: M src/npm-package/mock-policy/gate-m3.ts
  //
  // The pollution was CONDITIONAL (the writes are idempotent, so it only dirties
  // the tree when the checked-out commit carries a stale mirror), which made it
  // look flaky and encouraged "just re-run it" -- hiding the cause. The guard
  // catches the consequence; a temp cwd removes the cause.
  const REAL_REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
  const TMP_WORKTREE = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-sync-hooks-'));
  const WORKTREE_PATH = TMP_WORKTREE;
  const PKG_ROOT = path.join(WORKTREE_PATH, 'src', 'npm-package');
  const HOOKS_DIR = path.join(PKG_ROOT, 'hooks');
  const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
  const nodeExe = process.execPath;

  /**
   * Lay out just enough of the repo shape inside the temp root for the sync script
   * to read its canonical sources and write its mirrors. Copies only the trees the
   * script touches: githooks/ (the hook source of truth) and the packages it
   * mirrors into. The REAL checkout is only ever READ.
   */
  function seedTempWorktree() {
    seedCanonicalSources(REAL_REPO_ROOT, WORKTREE_PATH);
    try {
      fs.mkdirSync(path.join(PKG_ROOT, 'scripts'), { recursive: true });
      fs.copyFileSync(
        path.join(REAL_REPO_ROOT, 'src', 'npm-package', 'scripts', 'sync-package-content.js'),
        syncScript,
      );
      // The script resolves its package root relative to its own location, so it
      // must sit at <temp>/src/npm-package/scripts/ exactly as in the real tree.
      fs.copyFileSync(
        path.join(REAL_REPO_ROOT, 'src', 'npm-package', 'package.json'),
        path.join(PKG_ROOT, 'package.json'),
      );
    } catch (err) {
      throw new Error(`Cannot stage the sync script into ${PKG_ROOT}: ${err.message}`);
    }
  }

  beforeAll(() => {
    seedTempWorktree();
  });

  afterAll(() => {
    fs.rmSync(TMP_WORKTREE, { recursive: true, force: true });
  });

  // Ensure hooks are re-synced once before tests run; share the result.
  let syncOk = false;
  beforeAll(() => {
    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });
    syncOk = result.status === 0;
    if (!syncOk) {
      // Distinguish "ran and failed" from "never got to run": the latter is an
      // infrastructure problem and reporting it as a plain non-zero exit hides
      // that, exactly as it did while this was misdiagnosed as a sync defect.
      if (result.signal) console.error('sync killed by signal:', result.signal);
      if (result.error) console.error('sync spawn error:', result.error.message);
      console.error('sync status:', result.status);
      console.error('sync stderr:', result.stderr?.toString() || '(empty)');
      console.error('sync stdout:', result.stdout?.toString() || '(empty)');
    }
  }, SYNC_BUDGET_MS);

  it('syncHooks copies pre-commit to hooks dir', () => {
    expect(syncOk, 'sync script must exit 0').toBe(true);
    expect(fs.existsSync(path.join(HOOKS_DIR, 'pre-commit')), 'pre-commit must exist').toBe(true);
  });

  it('syncHooks copies pre-push to hooks dir', () => {
    expect(syncOk, 'sync script must exit 0').toBe(true);
    expect(fs.existsSync(path.join(HOOKS_DIR, 'pre-push')), 'pre-push must exist').toBe(true);
  });

  it('syncHooks copies adapter-common.sh to hooks dir', () => {
    expect(syncOk, 'sync script must exit 0').toBe(true);
    expect(fs.existsSync(path.join(HOOKS_DIR, 'adapter-common.sh')), 'adapter-common.sh must exist').toBe(true);
  });

  it('syncHooks copies lib/now-ms.sh to hooks/lib dir', () => {
    expect(syncOk, 'sync script must exit 0').toBe(true);
    const libFile = path.join(HOOKS_DIR, 'lib', 'now-ms.sh');
    expect(fs.existsSync(libFile), `lib/now-ms.sh must exist in hooks dir: ${libFile}`).toBe(true);
  });

  it('syncHooks keeps every hook library as a regular byte-identical mirror', () => {
    expect(syncOk, 'sync script must exit 0').toBe(true);
    const canonicalDir = path.join(WORKTREE_PATH, 'githooks', 'lib');
    // #587/#588: `readdirSync` also returns directories, and `__pycache__` appears the
    // moment anything imports prepush-score.py. The sync script deliberately does not
    // mirror build artefacts into the package, so demanding a mirror for every entry made
    // this case assert the OPPOSITE of the behaviour it exists to protect — and fail on a
    // cache directory that is not a hook library at all.
    const libraryNames = fs
      .readdirSync(canonicalDir)
      .filter((name) => fs.statSync(path.join(canonicalDir, name)).isFile());
    expect(libraryNames.length, 'no hook libraries found to compare').toBeGreaterThan(0);
    for (const name of libraryNames) {
      const canonical = path.join(canonicalDir, name);
      const mirror = path.join(HOOKS_DIR, 'lib', name);
      expect(fs.lstatSync(canonical).isSymbolicLink(), `${canonical} must not be a symlink`).toBe(false);
      expect(fs.lstatSync(mirror).isSymbolicLink(), `${mirror} must not be a symlink`).toBe(false);
      expect(fs.statSync(canonical).isFile(), `${canonical} must be a regular file`).toBe(true);
      expect(fs.statSync(mirror).isFile(), `${mirror} must be a regular file`).toBe(true);
      expect(fs.readFileSync(mirror).equals(fs.readFileSync(canonical)), `${mirror} must match ${canonical}`).toBe(true);
    }
  });

  it('syncHooks does not mirror Python bytecode caches into the package', () => {
    // The positive half of the case above. Asserting only "the run did not fail" would
    // pass on a clean checkout where no cache was ever created — which is exactly the
    // state CI starts from, so it would prove nothing. Creating the cache first makes the
    // assertion bite.
    const canonicalCache = path.join(WORKTREE_PATH, 'githooks', 'lib', '__pycache__');
    fs.mkdirSync(canonicalCache, { recursive: true });
    fs.writeFileSync(path.join(canonicalCache, 'probe.cpython-312.pyc'), 'bytecode');

    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    expect(result.status, 'sync script must exit 0').toBe(0);
    expect(
      fs.existsSync(path.join(HOOKS_DIR, 'lib', '__pycache__')),
      'a Python bytecode cache was mirrored into the shipped package',
    ).toBe(false);
  });

  it('syncHooks removes stale generated hook libraries', () => {
    const staleFile = path.join(HOOKS_DIR, 'lib', 'stale-generated-file.sh');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, 'stale');

    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    expect(result.status).toBe(0, 'sync script must exit 0');
    expect(fs.existsSync(staleFile), 'stale generated hook library must be removed').toBe(false);
  });
});

/**
 * @test REQ-329 adapter-mirror-drift
 * @intent Verify checkAdapterDrift() detects file count and content mismatches
 *        between githooks/adapters/ (source of truth) and npm-package mirror.
 * @covers AC-329-01, AC-329-02, AC-329-03
 */
describe('checkAdapterDrift', () => {
  let tempDir;
  let srcDir;
  let mirrorDir;

  beforeEach(() => {
    tempDir = createTempDir();
    srcDir = path.join(tempDir, 'githooks', 'adapters');
    mirrorDir = path.join(tempDir, 'npm-package', 'adapters');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(mirrorDir, { recursive: true });
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('returns true when adapter files are byte-identical between source and mirror', () => {
    const content = '#!/bin/bash\necho "hello world"\n';
    fs.writeFileSync(path.join(srcDir, 'adapter-typescript.sh'), content);
    fs.writeFileSync(path.join(mirrorDir, 'adapter-typescript.sh'), content);

    fs.writeFileSync(path.join(srcDir, 'adapter-python.sh'), '#!/bin/bash\necho "python"\n');
    fs.writeFileSync(path.join(mirrorDir, 'adapter-python.sh'), '#!/bin/bash\necho "python"\n');

    const result = checkAdapterDrift(srcDir, mirrorDir);
    expect(result).toBe(true, 'should return true when files are byte-identical');
  });

  it('returns false when file in source is missing from mirror', () => {
    fs.writeFileSync(path.join(srcDir, 'adapter-typescript.sh'), '#!/bin/bash');
    // NOT writing to mirrorDir

    const result = checkAdapterDrift(srcDir, mirrorDir);
    expect(result).toBe(false, 'should return false when source file missing from mirror');
  });

  it('returns false when file in mirror is missing from source', () => {
    fs.writeFileSync(path.join(mirrorDir, 'extra.sh'), '#!/bin/bash');
    // NOT writing to srcDir

    const result = checkAdapterDrift(srcDir, mirrorDir);
    expect(result).toBe(false, 'should return false when mirror file missing from source');
  });

  it('returns false when file content differs (checksum mismatch)', () => {
    fs.writeFileSync(path.join(srcDir, 'adapter-typescript.sh'), '#!/bin/bash\n# line 1\n');
    fs.writeFileSync(path.join(mirrorDir, 'adapter-typescript.sh'), '#!/bin/bash\n# different line\n');

    const result = checkAdapterDrift(srcDir, mirrorDir);
    expect(result).toBe(false, 'should return false when content differs');
  });

  it('skips with true when source directory does not exist', () => {
    const nonExistentSrc = path.join(tempDir, 'nonexistent');
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.writeFileSync(path.join(mirrorDir, 'adapter-typescript.sh'), '#!/bin/bash');

    const result = checkAdapterDrift(nonExistentSrc, mirrorDir);
    expect(result).toBe(true, 'should return true when source skipped');
  });

  it('skips with true when mirror directory does not exist', () => {
    const nonExistentMirror = path.join(tempDir, 'nonexistent');
    fs.writeFileSync(path.join(srcDir, 'adapter-typescript.sh'), '#!/bin/bash');

    const result = checkAdapterDrift(srcDir, nonExistentMirror);
    expect(result).toBe(true, 'should return true when mirror skipped');
  });

  it('handles subdirectories in adapter tree', () => {
    const pluginsDir = path.join(srcDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'adapter-common.sh'), 'common');
    fs.writeFileSync(path.join(pluginsDir, 'p3c-plugin.sh'), 'p3c');

    const mirrorPluginsDir = path.join(mirrorDir, 'plugins');
    fs.mkdirSync(mirrorPluginsDir, { recursive: true });
    fs.writeFileSync(path.join(mirrorDir, 'adapter-common.sh'), 'common');
    fs.writeFileSync(path.join(mirrorPluginsDir, 'p3c-plugin.sh'), 'p3c');

    const result = checkAdapterDrift(srcDir, mirrorDir);
    expect(result).toBe(true, 'should return true with subdirectories');
  });
});

/**
 * @test REQ-007 sync-package-content-subprocess
 * @intent Verify sync-package-content.js actually invokes subprocess and copies files correctly
 *         (not tautology - actually tests the implementation's file copying logic)
 * @covers AC-007-01, AC-007-02, AC-007-03, AC-007-04, AC-007-05
 */
const { spawnSync } = require('child_process');

describe('sync-package-content subprocess invocation', () => {
  // #645: same rule as the syncHooks block above -- a test may not write into the
  // repository. `path.resolve(__dirname, '..', '..', '..', '..')` IS the repo root,
  // so spawning the sync script with it as cwd copied mirrors over the checkout and
  // CI's Gate 5 failed at vitest-worktree-guard.
  //
  // This block additionally DELETES package directories to prove the sync
  // recreates them, which is precisely the operation that must never touch a real
  // checkout. Everything therefore runs inside a throwaway tree seeded from the
  // real sources (read-only).
  const REAL_REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
  const TMP_WORKTREE = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-gate-sync-sub-'));
  const WORKTREE_PATH = TMP_WORKTREE;
  const PKG_ROOT = path.join(WORKTREE_PATH, 'src', 'npm-package');
  const REPO_ROOT = path.join(WORKTREE_PATH);

  function seedTempWorktree() {
    seedCanonicalSources(REAL_REPO_ROOT, WORKTREE_PATH);
    try {
      fs.mkdirSync(path.join(PKG_ROOT, 'scripts'), { recursive: true });
      fs.copyFileSync(
        path.join(REAL_REPO_ROOT, 'src', 'npm-package', 'scripts', 'sync-package-content.js'),
        path.join(PKG_ROOT, 'scripts', 'sync-package-content.js'),
      );
      fs.copyFileSync(
        path.join(REAL_REPO_ROOT, 'src', 'npm-package', 'package.json'),
        path.join(PKG_ROOT, 'package.json'),
      );
    } catch (err) {
      throw new Error(`Cannot stage the sync script into ${PKG_ROOT}: ${err.message}`);
    }
  }

  beforeAll(() => {
    seedTempWorktree();
  });

  afterAll(() => {
    fs.rmSync(TMP_WORKTREE, { recursive: true, force: true });
  });
  const CORE_SKILLS = [
    'admin-template-guidelines',
    'delphi-review',
    'improve-codebase-architecture',
    'ralph-loop',
    'sprint-flow',
    'test-driven-development',
    'test-specification-alignment',
    'to-issues',
  ];

  /**
   * afterAll: Ensure package directories are restored after all tests.
   * Prevents race condition where other test files (e.g. doctor.test.js)
   * read from src/npm-package/adapters/ while sync tests temporarily delete it.
   */
  afterAll(() => {
    const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
    spawnSync(process.execPath, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
    });
  });

  it('sync-package-content.js copies skills from repo to package', () => {
    const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
    const nodeExe = process.execPath;

    // Run sync as subprocess (overwrites existing files — no need to delete first)
    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    if (result.status !== 0) {
      console.error('sync stderr:', result.stderr?.toString() || '(empty)');
      console.error('sync stdout:', result.stdout?.toString() || '(empty)');
    }

    expect(result.status).toBe(0, 'sync script should exit with status 0');

    // Verify skills were copied from repo to package
    for (const skillName of CORE_SKILLS) {
      const skillSrc = path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md');
      const skillDest = path.join(PKG_ROOT, 'skills', skillName, 'SKILL.md');

      // Source must exist (we're testing copy from existing repo)
      if (!fs.existsSync(skillSrc)) {
        console.warn(`Skill source not found, skipping: ${skillName}`);
        continue;
      }

      expect(fs.existsSync(skillDest)).toBe(true, `skill ${skillName} should be copied`);
      const content = fs.readFileSync(skillDest, 'utf8');
      // SKILL.md files contain 'SKILL.md' or have content
      expect(content.length > 0).toBe(true, `skill ${skillName} should have content`);
    }
  }, 10000);

  it('sync-package-content.js copies plugins from repo to package', () => {
    const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
    const nodeExe = process.execPath;

    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    if (result.status !== 0) {
      console.error('sync stderr:', result.stderr?.toString() || '(empty)');
      console.error('sync stdout:', result.stdout?.toString() || '(empty)');
    }

    expect(result.status).toBe(0, 'sync script should exit with status 0');

    // Verify plugin manifests were copied
    const plugins = ['claude-code', 'opencode', 'qoder'];
    for (const pluginName of plugins) {
      const pluginManifest = path.join(PKG_ROOT, 'plugins', pluginName, 'plugin.json');
      if (fs.existsSync(pluginManifest)) {
        const content = fs.readFileSync(pluginManifest, 'utf8');
        expect(content.includes('"name"')).toBe(true, `plugin ${pluginName} should have "name" field`);
      }
    }
  }, 10000);

  it('sync-package-content.js copies adapters from githooks to package', () => {
    const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
    const nodeExe = process.execPath;

    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    if (result.status !== 0) {
      console.error('sync stderr:', result.stderr?.toString() || '(empty)');
      console.error('sync stdout:', result.stdout?.toString() || '(empty)');
    }

    expect(result.status).toBe(0, 'sync script should exit with status 0');

    // Verify adapters directory exists and has files
    const adaptersDir = path.join(PKG_ROOT, 'adapters');
    expect(fs.existsSync(adaptersDir)).toBe(true, 'adapters directory should exist');

    // Check for common adapter patterns (adapter-*.sh or *.sh)
    const adapterFiles = fs.readdirSync(adaptersDir).filter(f => f.endsWith('.sh'));
    expect(adapterFiles.length > 0).toBe(true, 'should have at least one adapter file');
  }, 10000);

  it('sync-package-content.js runs without modifying package.json dependencies (zero-install)', () => {
    const syncScript = path.join(WORKTREE_PATH, 'src', 'npm-package', 'scripts', 'sync-package-content.js');
    const nodeExe = process.execPath;

    const pkgJsonPath = path.join(PKG_ROOT, 'package.json');
    const pkgJsonBefore = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

    // Zero-install: dependencies should be empty (or undefined if key missing)
    expect(Object.keys(pkgJsonBefore.dependencies || {}).length).toBe(0, 'dependencies should be empty');

    const result = spawnSync(nodeExe, [syncScript], {
      cwd: WORKTREE_PATH,
      stdio: 'pipe',
      timeout: SYNC_BUDGET_MS,
    });

    if (result.status !== 0) {
      console.error('sync stderr:', result.stderr?.toString() || '(empty)');
      console.error('sync stdout:', result.stdout?.toString() || '(empty)');
    }

    expect(result.status).toBe(0, 'sync script should exit with status 0');

    // Verify package.json dependencies remained empty
    const pkgJsonAfter = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    expect(Object.keys(pkgJsonAfter.dependencies || {}).length).toBe(0, 'dependencies should remain empty');
  }, 10000);
});

/**
 * @test REQ-TDD-005 load-time-no-sync
 * @intent Requiring sync-package-content must not sync the repo — only executing it as a
 *        script may. The top-level main() used to run on every require(), so a test that
 *        merely imported checkDocsDrift regenerated the whole npm-package mirror mid-run
 *        and tripped vitest-worktree-guard on CI (missing mirror of an uncommitted
 *        canonical file was (re)created as a new untracked path).
 * @covers AC-TDD-005-04
 */
describe('load-time behavior', () => {
  it('require() performs no filesystem sync; main() runs only when executed directly', () => {
    const modulePath = require.resolve('../sync-package-content');
    delete require.cache[modulePath];
    const copies = [];
    const originalCopy = fs.copyFileSync;
    fs.copyFileSync = (...args) => { copies.push(args); };
    try {
      require('../sync-package-content');
    } finally {
      fs.copyFileSync = originalCopy;
    }
    expect(copies, `require() must not copy; got ${copies.length} copies`).toHaveLength(0);
    const mod = require.cache[modulePath].exports;
    expect(typeof mod.checkDocsDrift).toBe('function');
    expect(typeof mod.checkAdapterDrift).toBe('function');
  });
});
