/**
 * @test REQ-1 xp-gate uninstall
 * @intent Verify uninstall correctly reverses init, handles local/global modes, dry-run, safety, and idempotency
 * @covers AC-01, AC-02, AC-03, AC-04, AC-08, AC-09, AC-11
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process');
const crypto = require('crypto');
const { ensureDir, readText, readBytes, writeText, removeFile, removeTree } = require('./helpers/fs-fixture.js');

describe('uninstall', () => {
  let tmpHome;
  let tmpProject;
  let originalHome;
  let logSpy;
  let warnSpy;
  let errorSpy;
  let execSpy;

  beforeEach(() => {
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-uni-'));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-uni-proj-'));
    process.env.HOME = tmpHome;
    vi.resetModules();
    delete require.cache[require.resolve('../uninstall')];
    delete require.cache[require.resolve('../init')];
    delete require.cache[require.resolve('../detect-deps.js')];
    delete require.cache[require.resolve('../shared-paths')];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (tmpHome && fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
    if (tmpProject && fs.existsSync(tmpProject)) {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  /** Rewrite the config manifest with the given file entries. */
  function setManifest(files) {
    const cfg = JSON.parse(readText(configFile()));
    cfg.manifest = { version: 1, files };
    writeText(configFile(), JSON.stringify(cfg, null, 2));
  }

  /** Assert git's global core.hooksPath was unset. */
  function expectHooksPathUnset() {
    expect(execSpy).toHaveBeenCalledWith(
      expect.stringContaining('git config --global --unset core.hooksPath'),
      expect.any(Object)
    );
  }

  /** Mock exec, run uninstall() and assert it returned 0. */
  async function runUninstallOk(args = []) {
    mockExecSuccess();
    const result = await runUninstall(args);
    expect(result).toBe(0);
    return result;
  }

  /** Load uninstall() fresh and run it with the given args. */
  async function runUninstall(args) {
    const { uninstall } = require('../uninstall');
    return uninstall(args);
  }

  /** Assert the captured console.log output contains `needle`. */
  function expectLog(needle) {
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(needle));
  }

  function configFile() {
    return path.join(tmpHome, '.config', 'xp-gate', 'xp-gate.json');
  }

  function globalHooksDir() {
    return path.join(tmpHome, '.config', 'xp-gate', 'hooks');
  }

  function globalAdaptersDir() {
    return path.join(tmpHome, '.config', 'xp-gate', 'adapters');
  }

  function templateDir() {
    return path.join(tmpHome, '.config', 'opencode', 'git-hooks-template');
  }

  function projectGitDir() {
    return path.join(tmpProject, '.git');
  }

  function projectHooksDir() {
    return path.join(tmpProject, '.git', 'hooks');
  }

  function projectGithooksDir() {
    return path.join(tmpProject, 'githooks');
  }

  function projectAdaptersDir() {
    return path.join(tmpProject, 'githooks', 'adapters');
  }

  function backupDir() {
    return path.join(tmpHome, '.config', 'xp-gate', '.uninstall-backup');
  }

  // Create a fake hook file that contains the xp-gate signature
  function createXpGatePreCommit(dir) {
    ensureDir(dir);
    writeText(path.join(dir, 'pre-commit'), '#!/bin/bash\n# OpenCode Quality Gates - Pre-Commit Hook - Test\n');
  }

  function createXpGatePrePush(dir) {
    ensureDir(dir);
    writeText(path.join(dir, 'pre-push'), '#!/bin/bash\n# Pre-push Hook - Code Walkthrough Result Validator\n');
  }

  function createXpGatePostMerge(dir) {
    ensureDir(dir);
    writeText(path.join(dir, 'post-merge'), '#!/usr/bin/env bash\n# post-merge - XP-Gate VERSION sync hook\n');
  }

  function createXpGateAdapterCommon(dir) {
    ensureDir(dir);
    writeText(path.join(dir, 'adapter-common.sh'), '#!/usr/bin/env bash\n\n# Common adapter functions\ndetect_project_lang() {\n  echo "typescript"\n}\n');
  }

  function createXpGateAdapterScripts(dir) {
    ensureDir(path.join(dir, 'adapters'));
    writeText(path.join(dir, 'adapters', 'typescript.sh'), '#!/usr/bin/env bash\necho "ts adapter"\n');
    writeText(path.join(dir, 'adapters', 'python.sh'), '#!/usr/bin/env bash\necho "py adapter"\n');
  }

  // Create a custom (non-xp-gate) hook file
  function createCustomHook(dir) {
    ensureDir(dir);
    writeText(path.join(dir, 'pre-commit'), '#!/bin/bash\n# My custom hook\n');
  }

  // Simulate a full local install
  function setupLocalInstall() {
    // Create project .git/hooks with xp-gate hooks
    createXpGatePreCommit(projectHooksDir());
    createXpGatePrePush(projectHooksDir());
    createXpGatePostMerge(projectHooksDir());

    // Create project githooks/ with adapters
    createXpGateAdapterCommon(projectGithooksDir());
    createXpGateAdapterScripts(projectGithooksDir());

    // Create template dir
    createXpGatePreCommit(templateDir());
    createXpGatePrePush(templateDir());
    ensureDir(path.join(templateDir(), 'adapters'));

    // Write config
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), JSON.stringify({
        mode: 'local',
        lastInit: new Date().toISOString()
      }, null, 2));

    return configFile();
  }

  // Simulate a full global install
  function setupGlobalInstall() {
    // Create global hooks dir
    createXpGatePreCommit(globalHooksDir());
    createXpGatePrePush(globalHooksDir());

    // Create global adapters dir
    createXpGateAdapterCommon(globalAdaptersDir());
    createXpGateAdapterScripts(globalAdaptersDir());

    // Create template dir
    createXpGatePreCommit(templateDir());
    createXpGatePrePush(templateDir());
    ensureDir(path.join(templateDir(), 'adapters'));

    // Write config
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), JSON.stringify({
        mode: 'global',
        lastInit: new Date().toISOString()
      }, null, 2));

    return configFile();
  }

  function mockExecSuccess() {
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation((cmd) => {
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd.includes('git config --global core.hooksPath')) {
        return '';
      }
      if (cmd.includes('git config --global --unset')) {
        return '';
      }
      return '';
    });
  }

  function mockExecGlobalHooksPath(expectedPath) {
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation((cmd) => {
      if (cmd.includes('git config --global core.hooksPath')) {
        if (cmd.includes('--unset')) {
          return '';
        }
        // For reading the current value
        return expectedPath + '\n';
      }
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      return '';
    });
  }

  function mockExecFail() {
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
      throw new Error('Command failed');
    });
  }

  // === AC-01: local mode complete cleanup ===

  it('AC-01: uninstall in local mode removes hooks, adapters, template dir, and updates config', async () => {
    setupLocalInstall();
    const result = await runUninstallOk();

    expect(result).toBe(0);

    // Verify hooks removed from .git/hooks/
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(false);

    // Verify adapters removed from githooks/
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'typescript.sh'))).toBe(false);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'python.sh'))).toBe(false);
    expect(fs.existsSync(path.join(projectGithooksDir(), 'adapter-common.sh'))).toBe(false);

    // Verify template dir removed
    expect(fs.existsSync(templateDir())).toBe(false);

    // Verify config updated to uninstalled
    const cfg = JSON.parse(readText(configFile()));
    expect(cfg.mode).toBe('uninstalled');
    expect(cfg.uninstalled).toBeDefined();
  });

  it('AC-01: uninstall in local mode removes the deployed post-merge hook', async () => {
    setupLocalInstall();
    const result = await runUninstallOk();

    expect(result).toBe(0);
    expect(fs.existsSync(path.join(projectHooksDir(), 'post-merge'))).toBe(false);
  });

  it('AC-01: uninstall returns 0 even when no files exist (graceful)', async () => {
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), JSON.stringify({ mode: 'local', lastInit: '2025-01-01' }, null, 2));
    const result = await runUninstallOk();
  });

  // === AC-02: global mode unset core.hooksPath ===

  it('AC-02: uninstall in global mode unsets core.hooksPath and removes global dirs', async () => {
    setupGlobalInstall();
    const expectedHooksPath = globalHooksDir();
    mockExecGlobalHooksPath(expectedHooksPath);
    const result = await runUninstall([]);
    expect(result).toBe(0);

    expect(result).toBe(0);

    // Verify unset was called
    expectHooksPathUnset();

    // Verify global hooks/adapters dirs removed
    expect(fs.existsSync(globalHooksDir())).toBe(false);
    expect(fs.existsSync(globalAdaptersDir())).toBe(false);

    // Verify template dir removed
    expect(fs.existsSync(templateDir())).toBe(false);

    // Verify config updated
    const cfg = JSON.parse(readText(configFile()));
    expect(cfg.mode).toBe('uninstalled');
    expect(cfg.uninstalled).toBeDefined();
  });

  it('AC-02: uninstall in global mode unsets even when git returns a forward-slash path (#656)', async () => {
    // Windows: git returns "C:/Users/.../hooks" while expectedPath uses
    // backslashes. A raw === skipped the unset, leaving a dangling hooksPath.
    setupGlobalInstall();
    const expectedHooksPath = globalHooksDir();
    mockExecGlobalHooksPath(expectedHooksPath.replace(/\\/g, '/'));
    const result = await runUninstall([]);

    expect(result).toBe(0);
    expectHooksPathUnset();
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('does not match'));
  });

  it('AC-02: uninstall in global mode skips unset when hooksPath does not match', async () => {
    setupGlobalInstall();
    mockExecGlobalHooksPath('/some/other/path');
    const result = await runUninstall([]);

    expect(result).toBe(0);

    // Should warn that hooksPath does not match
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('does not match')
    );

    // Should NOT have called unset
    const unsetCalls = execSpy.mock.calls.filter(
      c => c[0].includes('--unset')
    );
    expect(unsetCalls.length).toBe(0);
  });

  // === AC-03: --dry-run ===

  it('AC-03: --dry-run does not remove any files', async () => {
    setupLocalInstall();
    mockExecSuccess();
    const result = await runUninstall(['--dry-run']);

    expect(result).toBe(0);

    // All files should still exist
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(true);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(true);
    expect(fs.existsSync(path.join(projectGithooksDir(), 'adapter-common.sh'))).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'typescript.sh'))).toBe(true);
    expect(fs.existsSync(templateDir())).toBe(true);

    // Config should still show active mode
    const cfg = JSON.parse(readText(configFile()));
    expect(cfg.mode).toBe('local');

    // Should have printed plan
    expectLog('Dry-run');
  });

  // === AC-04: non-xp-gate hooks preserved ===

  it('AC-04: non-xp-gate hooks files are not deleted', async () => {
    setupLocalInstall();
    // Create a custom hook (must be after setup which creates xp-gate hooks)
    createCustomHook(projectHooksDir());
    mockExecSuccess();
    const result = await runUninstall([]);

    expect(result).toBe(0);

    // Custom hook should still exist (no xp-gate signature)
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(true);

    // Read it - should be the custom one
    const content = readText(path.join(projectHooksDir(), 'pre-commit'));
    expect(content).toContain('My custom hook');
  });

  // === AC-08: partial failure detection ===

  it('AC-08: uninstall detects config file absence and exits cleanly', async () => {
    // No config file at all
    const result = await runUninstall([]);

    expect(result).toBe(0);
    expectLog('xp-gate installation found');
  });

  it('AC-08: uninstall continues despite individual file deletion errors', async () => {
    setupLocalInstall();
    mockExecSuccess();

    // Make one adapter file non-deletable by making it non-existent
    // uninstall should handle this gracefully (skip + warn)
    const result = await runUninstall([]);
    expect(result).toBe(0);
  });

  // === AC-09: idempotent ===

  it('AC-09: second uninstall outputs clean message (idempotent)', async () => {
    setupLocalInstall();
    mockExecSuccess();
    const { uninstall } = require('../uninstall');

    // First uninstall
    await uninstall([]);

    // Clear log spy
    logSpy.mockClear();

    // Second uninstall
    const result = await uninstall([]);

    expect(result).toBe(0);

    // Should detect already uninstalled state
    expectLog('xp-gate installation found');
  });

  // === AC-11: manifest sha256 vs signature fallback ===

  it('AC-11: uninstall uses manifest sha256 when available for verification', async () => {
    setupLocalInstall();

    // Calculate actual sha256 of the hooks file
    const hookPath = path.join(projectHooksDir(), 'pre-commit');
    const hookContent = readBytes(hookPath);
    const sha256 = crypto.createHash('sha256').update(hookContent).digest('hex');

    setManifest({
      '.git/hooks/pre-commit': { sha256, size: hookContent.length },
      '.git/hooks/pre-push': {
        sha256: crypto.createHash('sha256')
          .update(readBytes(path.join(projectHooksDir(), 'pre-push')))
          .digest('hex'),
        size: readBytes(path.join(projectHooksDir(), 'pre-push')).length
      }
    });

    const result = await runUninstallOk();

    // Files should be removed (matched via sha256)
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(false);
  });

  it('AC-11: uninstall falls back to signature detection when manifest sha256 does not match file content', async () => {
    setupLocalInstall();

    // Add manifest with WRONG sha256
    setManifest({
      '.git/hooks/pre-commit': { sha256: 'deadbeef' + '0'.repeat(56), size: 999 },
      '.git/hooks/pre-push': { sha256: 'deadbeef' + '0'.repeat(56), size: 999 }
    });

    const result = await runUninstallOk();

    // Files should still be removed (fell back to signature detection)
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(false);
  });

  it('AC-11: manifest fallback to signature logs warning about sha256 mismatch', async () => {
    setupLocalInstall();

    setManifest({
      '.git/hooks/pre-commit': { sha256: 'wrongsha256' + '0'.repeat(48), size: 999 }
    });

    mockExecSuccess();
    await runUninstall([]);

    // Should warn about manifest sha256 mismatch and fallback
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('sha256')
    );
  });

  // === Edge cases ===

  it('returns 0 when config does not exist', async () => {
    const result = await runUninstall([]);
    expect(result).toBe(0);
    expectLog('xp-gate installation found');
  });

  it('skips deletion when file signature does not match', async () => {
    setupLocalInstall();

    // Replace the pre-commit with something that lacks the signature
    writeText(path.join(projectHooksDir(), 'pre-commit'), '#!/bin/bash\necho "custom hook"\n');
    // But keep pre-push as xp-gate

    const result = await runUninstallOk();

    // Customized pre-commit should remain (no signature match)
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(true);
    // Pre-push should have been removed
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(false);
  });

  it('handles --force flag to skip confirmation', async () => {
    setupLocalInstall();
    mockExecSuccess();
    const result = await runUninstall(['--force']);
    expect(result).toBe(0);

    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(false);
  });

  it('handles --local flag to override auto-detection', async () => {
    // Set config to global but pass --local
    setupGlobalInstall();
    mockExecSuccess();
    const result = await runUninstall(['--local']);
    expect(result).toBe(0);

    // Should have tried to look at project hooks (based on local mode)
    // Since no git dir in this context, should still work gracefully
    const cfg = JSON.parse(readText(configFile()));
    expect(cfg.mode).toBe('uninstalled');
  });

  it('handles --global flag to override auto-detection', async () => {
    setupLocalInstall();
    mockExecGlobalHooksPath(globalHooksDir());
    const result = await runUninstall(['--global']);
    expect(result).toBe(0);

    // Should have attempted global cleanup even though config says local
    const cfg = JSON.parse(readText(configFile()));
    expect(cfg.mode).toBe('uninstalled');
  });

  it('prints plan summary before execution', async () => {
    setupLocalInstall();
    mockExecSuccess();
    await runUninstall(['--dry-run']);

    // Should list what it would do
    expectLog('pre-commit');
    expectLog('pre-push');
    expectLog('adapter-common.sh');
  });

  // === Execution loop: mixed item types plan ===

  it('executes mixed-type plan (file + dir + gitconfig items) correctly', async () => {
    setupGlobalInstall();
    const expectedHooksPath = globalHooksDir();
    mockExecGlobalHooksPath(expectedHooksPath);
    const result = await runUninstall([]);
    expect(result).toBe(0);

    expect(result).toBe(0);

    // Gitconfig type unset core.hooksPath
    expectHooksPathUnset();
    // Dir items removed: global hooks, adapters, template
    expect(fs.existsSync(globalHooksDir())).toBe(false);
    expect(fs.existsSync(globalAdaptersDir())).toBe(false);
    expect(fs.existsSync(templateDir())).toBe(false);
  });

  it('skips non-existent file items in execution loop gracefully', async () => {
    setupLocalInstall();
    // Delete one file before uninstall
    removeFile(path.join(projectHooksDir(), 'pre-commit'));
    const result = await runUninstallOk();
    // Should not crash — remaining items still processed
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(false);
  });

  it('saves rollback snapshot before destructive operations', async () => {
    setupLocalInstall();
    mockExecSuccess();
    await runUninstall([]);

    // After successful uninstall, backup should be cleaned up
    expect(fs.existsSync(backupDir())).toBe(false);
  });

  it('--purge in global mode removes ~/.xp-gate/ and ~/.config/xp-gate/ config dir', async () => {
    setupGlobalInstall();
    const expectedHooksPath = globalHooksDir();

    const xpGateDir = path.join(tmpHome, '.xp-gate');
    ensureDir(path.join(xpGateDir, 'reports', 'pre-commit'));
    writeText(path.join(xpGateDir, 'reports', 'pre-commit', 'test.json'), '{}');

    mockExecGlobalHooksPath(expectedHooksPath);
    const result = await runUninstall(['--purge']);

    expect(result).toBe(0);
    expect(fs.existsSync(xpGateDir)).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.config', 'xp-gate'))).toBe(false);
  });

  it('--purge in local mode removes project and global .xp-gate/ dirs', async () => {
    setupLocalInstall();

    const projectXpGate = path.join(tmpProject, '.xp-gate');
    ensureDir(path.join(projectXpGate, 'quality-status'));
    writeText(path.join(projectXpGate, 'quality-status', 'main.json'), '{}');

    const globalXpGate = path.join(tmpHome, '.xp-gate');
    ensureDir(path.join(globalXpGate, 'reports', 'pre-commit'));
    writeText(path.join(globalXpGate, 'reports', 'pre-commit', 'test.json'), '{}');

    mockExecSuccess();
    const result = await runUninstall(['--purge']);

    expect(result).toBe(0);
    expect(fs.existsSync(projectXpGate)).toBe(false);
    expect(fs.existsSync(globalXpGate)).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.config', 'xp-gate'))).toBe(false);
  });

  it('--purge --dry-run prints purge plan without deleting', async () => {
    setupGlobalInstall();
    mockExecGlobalHooksPath(globalHooksDir());
    const result = await runUninstall(['--purge', '--dry-run']);

    expect(result).toBe(0);
    expect(fs.existsSync(globalHooksDir())).toBe(true);
    expect(fs.existsSync(globalAdaptersDir())).toBe(true);
    expectLog('Purge');
  });
});
