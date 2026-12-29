/**
 * @test REQ-265 update-hooks command
 * @intent Verify updateHooks correctly syncs hook files with proper backup, dry-run, scope, and detection behavior
 * @covers AC-265-01, AC-265-02, AC-265-03, AC-265-04, AC-265-05
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

describe('updateHooks', () => {
  let tmpHome;
  let tmpProject;
  let tmpPackage;
  let originalHome;
  let logSpy;
  let warnSpy;
  let pendingRestore;

  beforeEach(() => {
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-uh-home-'));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-uh-proj-'));
    tmpPackage = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-uh-pkg-'));
    process.env.HOME = tmpHome;
    vi.resetModules();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    if (pendingRestore) {
      pendingRestore();
      pendingRestore = undefined;
    }
    process.env.HOME = originalHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
    fs.rmSync(tmpPackage, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /**
   * Prepare the project fixture: package source, a .git/hooks dir, cwd spy, and
   * the loaded module with getPackageRoot pointed at tmpPackage.
   */
  function setupHooksModule() {
    createPackageSource();
    const hooksDest = path.join(tmpProject, '.git', 'hooks');
    try {
      fs.mkdirSync(hooksDest, { recursive: true });
    } catch (err) {
      throw new Error(`cannot create hooks dir ${hooksDest}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    vi.spyOn(process, 'cwd').mockReturnValue(tmpProject);
    const mod = getModule();
    const origGetPackageRoot = mod.getPackageRoot;
    mod.getPackageRoot = () => tmpPackage;
    const restorePackageRoot = () => {
      mod.getPackageRoot = origGetPackageRoot;
      pendingRestore = undefined;
    };
    pendingRestore = restorePackageRoot;
    return { mod, hooksDest, restorePackageRoot };
  }

  /** Create the fake package fixture and load the module under test. */
  function setupModule() {
    createPackageSource();
    return getModule();
  }

  /** Helper: create a fake package structure under tmpPackage */
  function createPackageSource(overrides = {}) {
   try {
    const hooksDir = path.join(tmpPackage, 'hooks');
    const hooksLibDir = path.join(hooksDir, 'lib');
    const adaptersDir = path.join(tmpPackage, 'adapters');
    fs.mkdirSync(hooksLibDir, { recursive: true });
    fs.mkdirSync(adaptersDir, { recursive: true });

    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), overrides['hooks/pre-commit'] || '#!/bin/bash\necho "hook-v2"');
    fs.writeFileSync(path.join(hooksDir, 'pre-push'), overrides['hooks/pre-push'] || '#!/bin/bash\necho "push-v2"');
    fs.writeFileSync(path.join(hooksDir, 'post-merge'), overrides['hooks/post-merge'] || '#!/bin/bash\necho "merge-v2"');
    fs.writeFileSync(path.join(hooksLibDir, 'now-ms.sh'), overrides['hooks/lib/now-ms.sh'] || 'now_ms() { echo 123; }');
    fs.writeFileSync(path.join(tmpPackage, 'adapter-common.sh'), overrides['adapter-common.sh'] || '#!/bin/bash\necho "adapter-common-v2"');
    fs.writeFileSync(path.join(adaptersDir, 'typescript.sh'), overrides['adapters/typescript.sh'] || '#!/bin/bash\necho "ts-v2"');
    fs.writeFileSync(path.join(adaptersDir, 'python.sh'), overrides['adapters/python.sh'] || '#!/bin/bash\necho "py-v2"');
    fs.writeFileSync(path.join(adaptersDir, 'php-semantic-check.php'), overrides['adapters/php-semantic-check.php'] || '<?php // semantic-v2');
    fs.writeFileSync(path.join(tmpPackage, 'gate-13-compiler-strictness.sh'), overrides['gate-13-compiler-strictness.sh'] || '#!/bin/bash\necho "gate3-v2"');
    fs.writeFileSync(path.join(tmpPackage, 'gate-registry.sh'), overrides['gate-registry.sh'] || '#!/bin/bash\necho "gate4-v2"');

    // Quality gate modules (principles, mutation, mock-policy, build-integrity)
    ['principles', 'build-integrity'].forEach(module => {
      const moduleDir = path.join(tmpPackage, module);
      fs.mkdirSync(moduleDir, { recursive: true });
      fs.writeFileSync(path.join(moduleDir, 'index.ts'), overrides[`${module}/index.ts`] || `export const ${module} = 1;`);
    });
   } catch (err) {
    throw new Error(`cannot create package source fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
   }
  }

  /** Helper: get fresh updateHooks module */
  function getModule() {
    delete require.cache[require.resolve('../update-hooks')];
    delete require.cache[require.resolve('../shared-paths')];
    return require('../update-hooks');
  }

  // ===== copyHooks tests =====

  describe('copyHooks', () => {
    it('copies pre-commit and pre-push to destination', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'hooks-dest');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyHooks(tmpPackage, dest, false, true);

      expect(fs.readFileSync(path.join(dest, 'pre-commit'), 'utf8')).toContain('hook-v2');
      expect(fs.readFileSync(path.join(dest, 'pre-push'), 'utf8')).toContain('push-v2');
    });

    it('copies post-merge to destination (VERSION sync hook)', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'hooks-postmerge');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyHooks(tmpPackage, dest, false, true);

      expect(fs.readFileSync(path.join(dest, 'post-merge'), 'utf8')).toContain('merge-v2');
    });

    it('creates destination directory if it does not exist', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'deep', 'nested', 'hooks');

      mod.copyHooks(tmpPackage, dest, false, true);

      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.existsSync(path.join(dest, 'pre-commit'))).toBe(true);
    });

    it('sets executable permissions (0o755) on copied hooks', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'hooks-perm');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyHooks(tmpPackage, dest, false, true);

      const stat = fs.statSync(path.join(dest, 'pre-commit'));
      // Windows does not support Unix file permissions — chmod is a no-op
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o100).toBeTruthy();
      } else {
        expect(stat.isFile()).toBe(true);
      }
    });
  });

  // ===== copyAdapters tests =====

  describe('copyAdapters', () => {
    it('copies adapter-common.sh and adapters/*.sh', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'adapters-dest');
      fs.mkdirSync(path.join(dest, 'adapters'), { recursive: true });

      mod.copyAdapters(tmpPackage, dest, false, true);

      expect(fs.readFileSync(path.join(dest, 'adapter-common.sh'), 'utf8')).toContain('adapter-common-v2');
      expect(fs.readFileSync(path.join(dest, 'adapters', 'typescript.sh'), 'utf8')).toContain('ts-v2');
      expect(fs.readFileSync(path.join(dest, 'adapters', 'python.sh'), 'utf8')).toContain('py-v2');
      expect(fs.readFileSync(path.join(dest, 'adapters', 'php-semantic-check.php'), 'utf8')).toContain('semantic-v2');
    });

    it('creates adapters subdirectory if it does not exist', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'adapters-new');

      mod.copyAdapters(tmpPackage, dest, false, true);

      expect(fs.existsSync(path.join(dest, 'adapters', 'typescript.sh'))).toBe(true);
    });

    it('dry run does not create missing destination directories', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'dry-run-absent');
      expect(() => mod.copyAdapters(tmpPackage, dest, true, true)).not.toThrow();
      expect(fs.existsSync(dest)).toBe(false);
    });

    it('refuses symlinked adapter destinations and directories', () => {
      const mod = setupModule();
      const realDest = path.join(tmpProject, 'adapters-real');
      fs.mkdirSync(path.join(realDest, 'adapters'), { recursive: true });
      const linkedDest = path.join(tmpProject, 'adapters-linked');
      fs.symlinkSync(realDest, linkedDest);
      expect(() => mod.copyAdapters(tmpPackage, linkedDest, false, true))
        .toThrow(/refusing symlinked/);

      const dest = path.join(tmpProject, 'adapters-linked-file');
      fs.mkdirSync(path.join(dest, 'adapters'), { recursive: true });
      const sentinel = path.join(tmpProject, 'outside-sentinel.js');
      fs.writeFileSync(sentinel, 'sentinel');
      fs.symlinkSync(sentinel, path.join(dest, 'adapters', 'php-semantic-check.php'));
      expect(() => mod.copyAdapters(tmpPackage, dest, false, true))
        .toThrow(/refusing to overwrite symlink/);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('sentinel');
    });

    it('dry run refuses a dangling symlink destination, like a real run', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'adapters-dangling');
      fs.mkdirSync(path.join(dest, 'adapters'), { recursive: true });
      // A symlink pointing at a path that does not exist: existsSync reports
      // false, so a dry-run guard keyed on it would print "would update" for
      // the exact entry the real run refuses (review TC-02).
      fs.symlinkSync(path.join(tmpProject, 'nowhere'), path.join(dest, 'adapters', 'php-semantic-check.php'));
      expect(() => mod.copyAdapters(tmpPackage, dest, true, true))
        .toThrow(/refusing to overwrite symlink/);
    });

    it('refuses hard-linked adapter destinations', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'adapters-hard');
      fs.mkdirSync(path.join(dest, 'adapters'), { recursive: true });
      const sentinel = path.join(tmpProject, 'outside-hard.js');
      fs.writeFileSync(sentinel, 'hard-sentinel');
      fs.linkSync(sentinel, path.join(dest, 'adapters', 'php-semantic-check.php'));
      expect(() => mod.copyAdapters(tmpPackage, dest, false, true))
        .toThrow(/refusing to overwrite multiply linked/);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('hard-sentinel');
    });
  });

  // ===== copyGateScripts tests =====

  describe('copyGateScripts', () => {
    it('copies gate-*.sh scripts from package root', () => {
      const mod = setupModule();
      const dest = path.join(tmpProject, 'gates-dest');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyGateScripts(tmpPackage, dest, false, true);

      expect(fs.readFileSync(path.join(dest, 'gate-13-compiler-strictness.sh'), 'utf8')).toContain('gate3-v2');
      expect(fs.readFileSync(path.join(dest, 'gate-registry.sh'), 'utf8')).toContain('gate4-v2');
    });

    it('copies gate-12-file-hygiene.sh to the adapters directory', () => {
      createPackageSource();
      fs.writeFileSync(path.join(tmpPackage, 'gate-12-file-hygiene.sh'), '#!/bin/bash\necho "hygiene-v1"');
      const mod = getModule();
      const dest = path.join(tmpProject, 'gates-hygiene');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyGateScripts(tmpPackage, dest, false, true);

      expect(fs.readFileSync(path.join(dest, 'gate-12-file-hygiene.sh'), 'utf8')).toContain('hygiene-v1');
    });

    it('does not copy non-gate files', () => {
      createPackageSource();
      fs.writeFileSync(path.join(tmpPackage, 'some-other.sh'), 'echo other');
      const mod = getModule();
      const dest = path.join(tmpProject, 'gates-other');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyGateScripts(tmpPackage, dest, false, true);

      expect(fs.existsSync(path.join(dest, 'some-other.sh'))).toBe(false);
      expect(fs.existsSync(path.join(dest, 'sprint-gate.sh'))).toBe(false);
    });

    it('handles missing source directory gracefully', () => {
      const mod = getModule();
      const dest = path.join(tmpProject, 'gates-empty');
      fs.mkdirSync(dest, { recursive: true });

      mod.copyGateScripts('/nonexistent/path', dest, false, true);

      const gateFiles = fs.readdirSync(dest).filter(f => f.startsWith('gate-'));
      expect(gateFiles).toEqual([]);
    });
  });

  // ===== copySprintGate tests =====

  describe('copySprintGate', () => {
    it('copies sprint-gate.sh to the hooks directory', () => {
      createPackageSource();
      fs.writeFileSync(path.join(tmpPackage, 'sprint-gate.sh'), '#!/bin/bash\necho "sprint-gate-v1"');
      const mod = getModule();
      const hooksDest = path.join(tmpProject, 'hooks-dest');
      fs.mkdirSync(hooksDest, { recursive: true });

      mod.copySprintGate(tmpPackage, hooksDest, false, true);

      expect(fs.readFileSync(path.join(hooksDest, 'sprint-gate.sh'), 'utf8')).toContain('sprint-gate-v1');
    });

    it('skips silently when sprint-gate.sh is absent from package root', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-no-sprint');
      fs.mkdirSync(hooksDest, { recursive: true });

      mod.copySprintGate(tmpPackage, hooksDest, false, true);

      expect(fs.existsSync(path.join(hooksDest, 'sprint-gate.sh'))).toBe(false);
    });
  });

  // ===== copyModules tests =====

  describe('copyModules', () => {
    it('copies quality gate module directories to the modules destination', () => {
      const mod = setupModule();
      const modulesDest = path.join(tmpProject, 'modules-dest');
      fs.mkdirSync(modulesDest, { recursive: true });

      mod.copyModules(tmpPackage, modulesDest, false, true);

      expect(fs.readFileSync(path.join(modulesDest, 'principles', 'index.ts'), 'utf8')).toContain('principles');
      expect(fs.readFileSync(path.join(modulesDest, 'build-integrity', 'index.ts'), 'utf8')).toContain('build-integrity');
    });

    it('skips modules absent from the package root', () => {
      const mod = setupModule();
      const modulesDest = path.join(tmpProject, 'modules-dest-skip');
      fs.mkdirSync(modulesDest, { recursive: true });
      fs.rmSync(path.join(tmpPackage, 'mutation'), { recursive: true, force: true });

      mod.copyModules(tmpPackage, modulesDest, false, true);

      expect(fs.existsSync(path.join(modulesDest, 'mutation'))).toBe(false);
      expect(fs.existsSync(path.join(modulesDest, 'principles'))).toBe(true);
    });

    it('does not write files in dry-run mode', () => {
      const mod = setupModule();
      const modulesDest = path.join(tmpProject, 'modules-dest-dry');
      fs.mkdirSync(modulesDest, { recursive: true });

      mod.copyModules(tmpPackage, modulesDest, true, true);

      expect(fs.existsSync(path.join(modulesDest, 'principles', 'index.ts'))).toBe(false);
    });
  });

  // ===== atomicCopyFile tests =====

  describe('atomicCopyFile', () => {
    it('returns false when source does not exist', () => {
      const mod = getModule();
      const result = mod.atomicCopyFile('/nonexistent/file', '/tmp/dest', false, true, 'test-file');
      expect(result).toBe(false);
    });

    it('warns when source does not exist', () => {
      const mod = getModule();
      mod.atomicCopyFile('/nonexistent/file', '/tmp/dest', false, true, 'test-file');
      expect(warnSpy).toHaveBeenCalledWith('  ⚠ test-file not found, skipping');
    });

    it('returns true and logs in dry-run mode for existing source', () => {
      const mod = setupModule();
      const src = path.join(tmpPackage, 'hooks', 'pre-commit');
      const dest = path.join(tmpProject, 'dry-dest', 'pre-commit');
      fs.mkdirSync(path.dirname(dest), { recursive: true });

      const result = mod.atomicCopyFile(src, dest, true, true, 'pre-commit');
      expect(result).toBe(true);
      expect(logSpy).toHaveBeenCalledWith('  would update: pre-commit');
      expect(fs.existsSync(dest)).toBe(false);
    });

    it('returns false in dry-run mode when source does not exist', () => {
      const mod = getModule();
      const result = mod.atomicCopyFile('/nonexistent/file', '/tmp/dest', true, true, 'test-file');
      expect(result).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith('  ⚠ test-file not found, skipping');
    });

    it('uses atomic write (temp file + rename)', () => {
      const mod = setupModule();
      const src = path.join(tmpPackage, 'hooks', 'pre-commit');
      const dest = path.join(tmpProject, 'atomic-dest', 'pre-commit');
      fs.mkdirSync(path.dirname(dest), { recursive: true });

      mod.atomicCopyFile(src, dest, false, true, 'pre-commit');

      expect(fs.readFileSync(dest, 'utf8')).toContain('hook-v2');
      expect(fs.existsSync(`${dest}.tmp`)).toBe(false);
    });

    it('creates .bak backup when backup enabled and dest exists', () => {
      const mod = setupModule();
      const src = path.join(tmpPackage, 'hooks', 'pre-commit');
      const destDir = path.join(tmpProject, 'bak-dest');
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'pre-commit'), '#!/bin/bash\necho "old"');

      mod.atomicCopyFile(src, path.join(destDir, 'pre-commit'), false, false, 'pre-commit');

      expect(fs.existsSync(path.join(destDir, 'pre-commit.bak'))).toBe(true);
      expect(fs.readFileSync(path.join(destDir, 'pre-commit.bak'), 'utf8')).toContain('old');
      expect(fs.readFileSync(path.join(destDir, 'pre-commit'), 'utf8')).toContain('hook-v2');
    });

    it('skips backup when noBackup is true', () => {
      const mod = setupModule();
      const src = path.join(tmpPackage, 'hooks', 'pre-commit');
      const destDir = path.join(tmpProject, 'nobak-dest');
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'pre-commit'), '#!/bin/bash\necho "old"');

      mod.atomicCopyFile(src, path.join(destDir, 'pre-commit'), false, true, 'pre-commit');

      expect(fs.existsSync(path.join(destDir, 'pre-commit.bak'))).toBe(false);
      expect(fs.readFileSync(path.join(destDir, 'pre-commit'), 'utf8')).toContain('hook-v2');
    });
  });

  // ===== detectLocalModifications tests =====

  describe('detectLocalModifications', () => {
    it('detects modified hook files', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-det');
      const adaptersDest = path.join(tmpProject, 'adapters-det');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      fs.writeFileSync(path.join(hooksDest, 'pre-commit'), '#!/bin/bash\necho "custom"');
      fs.writeFileSync(path.join(hooksDest, 'pre-push'), '#!/bin/bash\necho "push-v2"');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toContain('pre-commit');
      expect(modified).not.toContain('pre-push');
    });

    it('detects modified adapter files', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-det2');
      const adaptersDest = path.join(tmpProject, 'adapters-det2');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      fs.writeFileSync(path.join(adaptersDest, 'adapter-common.sh'), '#!/bin/bash\necho "custom-adapter"');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toContain('adapter-common.sh');
    });

    it('detects modified adapter sub-files', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-det3');
      const adaptersDest = path.join(tmpProject, 'adapters-det3');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      fs.writeFileSync(path.join(adaptersDest, 'adapters', 'typescript.sh'), '#!/bin/bash\necho "custom-ts"');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toContain('adapters/typescript.sh');
    });

    it('detects modified php adapter sub-files', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-det-php');
      const adaptersDest = path.join(tmpProject, 'adapters-det-php');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });
      fs.writeFileSync(path.join(adaptersDest, 'adapters', 'php-semantic-check.php'), '<?php // custom');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toContain('adapters/php-semantic-check.php');
    });

    it('detects modified gate scripts', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-det4');
      const adaptersDest = path.join(tmpProject, 'adapters-det4');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      fs.writeFileSync(path.join(adaptersDest, 'gate-13-compiler-strictness.sh'), '#!/bin/bash\necho "custom-gate3"');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toContain('gate-13-compiler-strictness.sh');
    });

    it('returns empty array when files match source', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-match');
      const adaptersDest = path.join(tmpProject, 'adapters-match');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      fs.writeFileSync(path.join(hooksDest, 'pre-commit'), '#!/bin/bash\necho "hook-v2"');
      fs.writeFileSync(path.join(hooksDest, 'pre-push'), '#!/bin/bash\necho "push-v2"');
      fs.writeFileSync(path.join(adaptersDest, 'adapter-common.sh'), '#!/bin/bash\necho "adapter-common-v2"');

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toEqual([]);
    });

    it('returns empty array when no dest files exist', () => {
      const mod = setupModule();
      const hooksDest = path.join(tmpProject, 'hooks-empty');
      const adaptersDest = path.join(tmpProject, 'adapters-empty');
      fs.mkdirSync(hooksDest, { recursive: true });
      fs.mkdirSync(path.join(adaptersDest, 'adapters'), { recursive: true });

      const modified = mod.detectLocalModifications(tmpPackage, hooksDest, adaptersDest);
      expect(modified).toEqual([]);
    });
  });

  // ===== getPackageRoot tests =====

  describe('getPackageRoot', () => {
    it('returns the parent directory of lib/', () => {
      const mod = getModule();
      const root = mod.getPackageRoot();
      const expected = path.resolve(path.dirname(require.resolve('../update-hooks')), '..');
      expect(root).toBe(expected);
    });
  });

  // ===== getProjectHooksDir tests =====

  describe('getProjectHooksDir', () => {
    it('returns .git/hooks path under cwd', () => {
      const gitDir = path.join(tmpProject, '.git');
      fs.mkdirSync(gitDir, { recursive: true });
      vi.spyOn(process, 'cwd').mockReturnValue(tmpProject);
      const mod = getModule();
      const result = mod.getProjectHooksDir();
      expect(result).toBe(path.join(tmpProject, '.git', 'hooks'));
    });

    it('throws when .git/ does not exist', () => {
      vi.spyOn(process, 'cwd').mockReturnValue(tmpProject);
      const mod = getModule();
      expect(() => mod.getProjectHooksDir()).toThrow('Not a Git repository');
    });
  });

  // ===== updateHooks integration tests =====

  describe('updateHooks', () => {
    it('still installs hooks on a platform without dir_fd; only adapters skip', () => {
      // Windows/macOS have no /proc/self/fd: the hooks and modules are plain
      // file copies and must still install; only the adapter batch needs the
      // dir_fd installer (code-walkthrough TC-01, cross-platform policy).
      const { mod, restorePackageRoot } = setupHooksModule();
      const origExists = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => (p === '/proc/self/fd' ? false : origExists(p)));
      try {
        expect(() => mod.updateHooks({ global: false, force: true, noBackup: true, scope: 'all' }))
          .not.toThrow();
        expect(fs.existsSync(path.join(tmpProject, '.git', 'hooks', 'pre-commit'))).toBe(true);
      } finally {
        vi.restoreAllMocks();
        restorePackageRoot();
      }
    });

    it('returns 0 on success with force flag', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      const result = mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'all',
      });
      expect(result).toBe(0);

      restorePackageRoot();
    });

    it('copies hooks/lib/now-ms.sh during a normal update', () => {
      const { mod, hooksDest } = setupHooksModule();

      const result = mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'hooks',
      });

      expect(result).toBe(0);
      expect(fs.readFileSync(path.join(hooksDest, 'lib', 'now-ms.sh'), 'utf8')).toContain('echo 123');
    });

    it('does not write hooks/lib/now-ms.sh during a dry run', () => {
      const { mod, hooksDest } = setupHooksModule();

      const result = mod.updateHooks({
        global: false,
        force: true,
        dryRun: true,
        noBackup: true,
        scope: 'hooks',
      });

      expect(result).toBe(0);
      expect(logSpy).toHaveBeenCalledWith('  would update: lib/now-ms.sh');
      expect(fs.existsSync(path.join(hooksDest, 'lib', 'now-ms.sh'))).toBe(false);
    });

    it('returns 1 when local modifications detected and no --force', () => {
      const { mod, hooksDest, restorePackageRoot } = setupHooksModule();
      fs.writeFileSync(path.join(hooksDest, 'pre-commit'), '#!/bin/bash\necho "custom"');

      const result = mod.updateHooks({
        global: false,
        force: false,
        dryRun: false,
        noBackup: true,
        scope: 'all',
      });
      expect(result).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('locally modified'));

      restorePackageRoot();
    });

    it('--force bypasses modification detection', () => {
      const { mod, hooksDest, restorePackageRoot } = setupHooksModule();
      fs.writeFileSync(path.join(hooksDest, 'pre-commit'), '#!/bin/bash\necho "custom"');

      const result = mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'all',
      });
      expect(result).toBe(0);
      expect(fs.readFileSync(path.join(hooksDest, 'pre-commit'), 'utf8')).toContain('hook-v2');
      // scope 'all' also re-deploys quality-gate modules (repairs existing installs)
      expect(fs.readFileSync(path.join(tmpProject, '.xp-gate', 'modules', 'build-integrity', 'index.ts'), 'utf8')).toContain('build-integrity');

      restorePackageRoot();
    });

    it('--dry-run shows plan without writing files', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      const result = mod.updateHooks({
        global: false,
        force: false,
        dryRun: true,
        noBackup: true,
        scope: 'all',
      });
      expect(result).toBe(0);
      expect(logSpy).toHaveBeenCalledWith('Dry run: yes (no files will be modified)');
      expect(logSpy).toHaveBeenCalledWith('  would update: pre-commit');
      expect(logSpy).toHaveBeenCalledWith('  would update: pre-push');

      restorePackageRoot();
    });

    it('--scope hooks only copies hooks', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'hooks',
      });

      expect(logSpy).toHaveBeenCalledWith('Updating hooks...');
      expect(logSpy).not.toHaveBeenCalledWith('Updating adapters...');

      restorePackageRoot();
    });

    it('--scope adapters only copies adapters', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'adapters',
      });

      expect(logSpy).toHaveBeenCalledWith('Updating adapters...');
      expect(logSpy).not.toHaveBeenCalledWith('Updating hooks...');

      restorePackageRoot();
    });

    it('logs mode and destination info', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'hooks',
      });

      expect(logSpy).toHaveBeenCalledWith('XP-Gate Update Hooks');
      expect(logSpy).toHaveBeenCalledWith('====================');
      expect(logSpy).toHaveBeenCalledWith('Mode: Local');

      restorePackageRoot();
    });

    it('logs global mode correctly', () => {
      const { mod, restorePackageRoot } = setupHooksModule();

      mod.updateHooks({
        global: true,
        force: true,
        dryRun: false,
        noBackup: true,
        scope: 'hooks',
      });

      expect(logSpy).toHaveBeenCalledWith('Mode: Global');

      restorePackageRoot();
    });

    it('creates backup files in default mode', () => {
      const { mod, hooksDest, restorePackageRoot } = setupHooksModule();
      fs.writeFileSync(path.join(hooksDest, 'pre-commit'), '#!/bin/bash\necho "old"');

      mod.updateHooks({
        global: false,
        force: true,
        dryRun: false,
        noBackup: false,
        scope: 'hooks',
      });

      expect(fs.existsSync(path.join(hooksDest, 'pre-commit.bak'))).toBe(true);
      expect(fs.readFileSync(path.join(hooksDest, 'pre-commit.bak'), 'utf8')).toContain('old');

      restorePackageRoot();
    });
  });

  describe('warnMissingModuleDeps', () => {
    it('warns when global module runtime deps are absent', () => {
      const mod = getModule();
      mod.warnMissingModuleDeps(true, false);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('setup-global'));
    });

    it('does not warn for local installs or dry-runs', () => {
      const mod = getModule();
      mod.warnMissingModuleDeps(false, false);
      mod.warnMissingModuleDeps(true, true);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});
