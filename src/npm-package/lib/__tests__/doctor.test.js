/**
 * @test REQ-2 xp-gate doctor
 * @intent Verify doctor correctly diagnoses installation health, handles --fix, and detects partial uninstall
 * @covers AC-05, AC-08, AC-10
 *
 * #964: the version cases used to share state through a fire-and-forget cache
 * write-back that resolved its destination from `process.env` AFTER the test that
 * started it had finished, so AC-004-02's seeded "old remote version" was
 * replaced by the real published one and the case failed whenever npm was ahead
 * of the repo -- a push blocker for everyone, unrelated to any change. Both
 * cases now serve the registry offline and drain pending writes before teardown.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const util = require('util');

// Unique ID scoped to this describe block — prevents collisions when
// tests run in parallel across worker threads.
const DESCRIBE_ID = String(Math.random().toString(36).slice(2, 8));

// Budget for every case in this file. `doctor --fix` walks the whole install
// surface (hooks, adapters, config, version cache) and the default 5 s budget is
// a measurement of an idle machine, not of one running a full suite: under
// concurrent load the same passing case times out, which reads as a doctor
// defect. 30 s keeps real hangs bounded while leaving the CPU contention room.
const DOCTOR_TIMEOUT_MS = 30000;

describe('doctor', () => {
  // Applies to every `it` below (the per-test arg is only needed when overriding).
  vi.setConfig({ testTimeout: DOCTOR_TIMEOUT_MS });
  let tmpHome;
  let tmpProject;
  let originalHome;
  let originalXpGateCacheDir;
  let originalRepoRoot;
  let originalDetectDepsTools;
  let originalExecSync;
  let originalExec;
  let originalSpawnSync;
  let originalHttpsGet;
  let logSpy;
  // How many registry requests the stubbed https.get served in the current test.
  let registryCalls;

  beforeAll(() => {
    // Snapshot + suppress: Test fixtures don't install real CLI tools.
    delete require.cache[require.resolve('../detect-deps.js')];
    const detectDeps = require('../detect-deps.js');
    if (Array.isArray(detectDeps.GATE_CLI_TOOLS)) {
      originalDetectDepsTools = [...detectDeps.GATE_CLI_TOOLS];
      detectDeps.GATE_CLI_TOOLS.length = 0;
    }
    // Mock checkBash to return success by default (tests override as needed)
    detectDeps.checkBash = () => ({
      ok: true,
      path: 'bash',
      version: '5.1.16',
    });
  });

  afterAll(() => {
    // Restore the shared global so downstream suite runs are not polluted.
    if (originalDetectDepsTools) {
      delete require.cache[require.resolve('../detect-deps.js')];
      const detectDeps = require('../detect-deps.js');
      if (Array.isArray(detectDeps.GATE_CLI_TOOLS)) {
        detectDeps.GATE_CLI_TOOLS.length = 0;
        detectDeps.GATE_CLI_TOOLS.push(...originalDetectDepsTools);
      }
    }
  });

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalXpGateCacheDir = process.env.XP_GATE_CACHE_DIR;
    originalRepoRoot = process.env.XP_GATE_REPO_ROOT;
    originalExecSync = cp.execSync;
    originalExec = cp.exec;
    originalSpawnSync = cp.spawnSync;
    // Unique per-describe + per-test prefixes to avoid parallel collisions.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `xpgate-dr-${DESCRIBE_ID}-`));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), `xpgate-dr-proj-${DESCRIBE_ID}-`));
    process.env.HOME = tmpHome;
    registryCalls = 0;
    // #451: the hook-drift check reads the canonical githooks/ of *this* repo
    // when no override is given. In a fixture whose whole point is "a healthy
    // installation", that would compare the real checkout against synthetic
    // temp files and always report drift. Point it at an empty dir instead:
    // these tests assert installation health, not drift.
    process.env.XP_GATE_REPO_ROOT = path.join(tmpProject, 'no-repo-hooks');
    vi.resetModules();
    // Invalidate all cached modules that load path/environment globals at require-time.
    // Do NOT invalidate detect-deps.js — its GATE_CLI_TOOLS was already cleared in beforeAll
    // and reloading it would restore the full tool list, breaking the test mock setup.
    const modulesToInvalidate = [
      '../doctor', '../uninstall', '../init', '../shared-paths',
      '../check-version.js', '../doctor-tui', '../language-tools.js',
    ];
    for (const mod of modulesToInvalidate) {
      try { delete require.cache[require.resolve(mod)]; } catch { /* first load */ }
    }
    // Language-tool and registry probing are not what this file tests, but
    // doctor() reaches both on every call:
    //
    //  1. diagnoseLanguageTools() scans process.cwd() -- and a vitest worker
    //     cannot be chdir'd ("process.chdir() is not supported in workers"), so
    //     cwd is always the real xp-gate checkout. That tree is recognised as a
    //     TypeScript/Shell/... project, so `checkTool()` runs real subprocesses
    //     (`eslint --version`, `npx --no-install archlint --version`,
    //     `shellcheck --version`, `pwsh --version`, `terraform --version`, ...).
    //  2. diagnoseUpgrade() -> checkUpgrade() issues a real HTTPS request to
    //     https://registry.npmjs.org/-/package/<pkg>/dist-tags and waits on it.
    //     Seeding version-cache.json does not prevent the fetch, so every case
    //     paid the network round trip -- this was the larger half of the cost.
    //
    // Measured 2026-11-11 on one doctor() call with a config present (i.e. the
    // full check suite): 2140 ms / 1064 ms unstubbed versus 239 ms / 248 ms with
    // both stubbed (ABBA). XP_GATE_REPO_ROOT already redirects the hook-drift
    // check to an empty dir for the same reason; this closes the remaining paths.
    //
    // Why it is safe: no case in this file asserts anything about language-tool
    // detection or upgrade advice -- neither the "Language-Specific Tools"
    // section nor the upgrade message is matched in any expectation. Both stubs
    // are re-applied on every test because vi.resetModules() above discards
    // them, and they must be installed BEFORE require('../doctor') captures its
    // destructured imports.
    const languageTools = require('../language-tools.js');
    languageTools.getToolsForLanguages = () => ({});
    languageTools.detectProjectLanguages = () => ({ detected: [], configFiles: {} });
    const checkVersion = require('../check-version.js');
    checkVersion.checkUpgrade = async () => ({ status: 'current' });
    checkVersion.formatUpgradeMsg = () => '';
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // doctor.js destructures `const { execSync, execFileSync, spawnSync } =
    // require('child_process')`, so each reloaded copy captures the function
    // objects that exist at require time. Patching cp.spawnSync AFTER the
    // reload has no effect on it -- that was tried, and the file did not get
    // faster by a single millisecond. The patch therefore goes on the module
    // object here, before the next test's `require('../doctor')` runs.
    //
    // Why it is safe: checkSpawnCapability() exists to warn a user whose sandbox
    // forbids sync spawns, and no case in this file asserts its verdict. Every
    // real git call here is likewise probing an environment the fixtures have
    // deliberately redirected to tmpHome/tmpProject, so "not a git repository"
    // is the honest answer rather than a fabricated one. Measured on this
    // machine, one doctor() call spent 80% of its samples inside spawnSync.
    cp.spawnSync = () => ({ error: null, status: 0, stdout: 'v24.0.0\n', stderr: '' });
  });

  afterEach(async () => {
    // Restore the real https.get first, then let any pending write-back from this
    // test drain while its cache dir is still the active one. Without the drain,
    // a promise created here can land in the NEXT test's cache dir -- the exact
    // cross-test leak #964 was opened for.
    if (originalHttpsGet) {
      require('node:https').get = originalHttpsGet;
    }
    // Several macrotasks, not one: the pending chain is `.then()` on an I/O
    // callback, so a single tick is not a boundary.
    //
    // This is HYGIENE, NOT CORRECTNESS (#964): the write-back now captures its
    // destination when the request starts, so it can no longer be redirected into
    // the next test's cache. What remains is keeping tmpHome from being recreated
    // after it is removed. If this loop were deleted, the tests would still be
    // correct -- do not let a future reader believe otherwise.
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    process.env.HOME = originalHome;
    process.env.XP_GATE_CACHE_DIR = originalXpGateCacheDir;
    if (originalRepoRoot === undefined) delete process.env.XP_GATE_REPO_ROOT;
    else process.env.XP_GATE_REPO_ROOT = originalRepoRoot;
    cp.execSync = originalExecSync;
    cp.exec = originalExec;
    cp.spawnSync = originalSpawnSync;
    if (tmpHome && fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
    if (tmpProject && fs.existsSync(tmpProject)) {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  function configFile() {
    return path.join(tmpHome, '.config', 'xp-gate', 'xp-gate.json');
  }

  function globalHooksDir() {
    return path.join(tmpHome, '.config', 'xp-gate', 'hooks');
  }

  /**
   * Create the `node_modules` entries a healthy install has (#969).
   *
   * Derived from the shipped manifest rather than hardcoded, so adding a dependency to
   * MODULE_RUNTIME_DEPS does not silently make every health case fail.
   */
  function seedModuleRuntimeDeps() {
    const configDir = path.join(tmpHome, '.config', 'xp-gate');
    for (const name of Object.keys(require('../init').moduleRuntimeDeps())) {
      const dir = path.join(configDir, 'node_modules', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
  }

  function globalAdaptersDir() {
    return path.join(tmpHome, '.config', 'xp-gate', 'adapters');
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

  /**
   * Make sure the generated adapters mirror exists under src/npm-package/.
   *
   * It is gitignored and produced by `scripts/sync-package-content.js` at
   * prepack time, so a clean checkout has no source for `--fix` to restore
   * from. Runs the real generator (not a copy) so the fixture cannot drift from
   * what actually ships.
   */
  function ensureAdapterSourceGenerated() {
    const pkgRoot = path.join(__dirname, '..', '..');
    const mirror = path.join(pkgRoot, 'adapters');
    if (fs.existsSync(path.join(mirror, 'typescript.sh'))) return;
    require('node:child_process').execFileSync(
      process.execPath,
      [path.join(pkgRoot, 'scripts', 'sync-package-content.js')],
      { cwd: pkgRoot, stdio: 'ignore' }
    );
  }

  function createXpGatePreCommit(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'pre-commit'),
      '#!/bin/bash\n# OpenCode Quality Gates - Pre-Commit Hook - Test\n'
    );
  }

  function createXpGatePrePush(dir) {
    fs.mkdirSync(dir, { recursive: true });
    // Mirror the banner the shipped hook actually carries. The previous fixture used
    // '# Pre-push Hook — 8 gates:', which no shipped hook has ever contained -- so
    // these "healthy install" cases passed against a fixture while every real
    // installation failed (#854). A fixture that disagrees with the product turns
    // the test into a check on itself.
    fs.writeFileSync(
      path.join(dir, 'pre-push'),
      '#!/bin/bash\n# Pre-push Hook: Gate 10 (Build Integrity) + M (Mutation)\n'
    );
  }

  function createXpGatePostMerge(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'post-merge'),
      '#!/usr/bin/env bash\n# post-merge - XP-Gate VERSION sync hook\n'
    );
  }

  function createXpGateAdapterCommon(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'adapter-common.sh'),
      '#!/usr/bin/env bash\n\n# Common adapter functions\ndetect_project_lang() {\n  echo "typescript"\n}\n'
    );
  }

  function createXpGateAdapterScripts(dir) {
    fs.mkdirSync(path.join(dir, 'adapters'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'adapters', 'typescript.sh'),
      '#!/usr/bin/env bash\necho "ts adapter"\n'
    );
    fs.writeFileSync(
      path.join(dir, 'adapters', 'python.sh'),
      '#!/usr/bin/env bash\necho "py adapter"\n'
    );
    const gateScripts = require('../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
    for (const script of gateScripts) {
      fs.writeFileSync(path.join(dir, 'adapters', script), `#!/bin/bash\n# ${script}\n`);
    }
  }

  function tuiJsonPath() {
    return path.join(tmpHome, '.config', 'opencode', 'tui.json');
  }

  function ensureTuiRegistered() {
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ plugin: ['@boyingliu01/opencode-plugin'] }, null, 2));
  }

  function setupLocalInstall() {
    createXpGatePreCommit(projectHooksDir());
    createXpGatePrePush(projectHooksDir());
    createXpGatePostMerge(projectHooksDir());
    createXpGateAdapterCommon(projectGithooksDir());
    createXpGateAdapterScripts(projectGithooksDir());

    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    // #969: a healthy install also has its module runtime deps. Without them the new
    // "Module runtime deps" check correctly reports drift, and every "all checks passed"
    // case would be asserting a healthiness the fixture never provided.
    seedModuleRuntimeDeps();
    fs.writeFileSync(
      configFile(),
      JSON.stringify({
        mode: 'local',
        lastInit: new Date().toISOString()
      }, null, 2)
    );
  }

  function setupGlobalInstall() {
    // #969: see setupLocalInstall -- a healthy global install has its module deps too.
    seedModuleRuntimeDeps();
    createXpGatePreCommit(globalHooksDir());
    createXpGatePrePush(globalHooksDir());
    createXpGatePostMerge(globalHooksDir());
    createXpGateAdapterCommon(globalAdaptersDir());
    // For global mode, create adapters directly in globalAdaptersDir (not in a subdirectory)
    fs.mkdirSync(globalAdaptersDir(), { recursive: true });
    fs.writeFileSync(path.join(globalAdaptersDir(), 'typescript.sh'), '#!/usr/bin/env bash\necho "ts adapter"\n');
    fs.writeFileSync(path.join(globalAdaptersDir(), 'python.sh'), '#!/usr/bin/env bash\necho "py adapter"\n');
    const gateScripts = require('../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
    for (const script of gateScripts) {
      fs.writeFileSync(path.join(globalAdaptersDir(), script), `#!/bin/bash\n# ${script}\n`);
    }
    createXpGatePreCommit(projectHooksDir());
    createXpGatePrePush(projectHooksDir());
    createXpGateAdapterCommon(projectGithooksDir());
    createXpGateAdapterScripts(projectGithooksDir());

    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(
      configFile(),
      JSON.stringify({
        mode: 'global',
        lastInit: new Date().toISOString()
      }, null, 2)
    );
  }

  function mockExecSuccess() {
    cp.execSync = (cmd) => {
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd.includes('git config --global core.hooksPath')) {
        if (cmd.includes('--unset')) {
          return '';
        }
        return globalHooksDir() + '\n';
      }
      // `--local --get` with no repository-level entry exits 1 with no output.
      // The blanket `return ''` below cannot express that, and an empty string
      // is a DIFFERENT answer -- a present `core.hooksPath = `, which means "no
      // hooks" and is reported as a FAIL. Measured against git 2.56.
      if (cmd.includes('git config --local --get core.hooksPath')) {
        const err = new Error('Command failed: git config --local --get core.hooksPath');
        err.status = 1;
        throw err;
      }
      if (cmd === 'node --version') {
        return 'v20.0.0\n';
      }
      if (cmd === 'git --version') {
        return 'git version 2.39.0\n';
      }
      return '';
    };

    // Async exec mock for execWithTimeout (util.promisify(exec) in doctor.js).
    // doctor.js destructures as const {stdout, stderr} = await execAsync(...),
    // so we MUST set [util.promisify.custom] to return {stdout, stderr} object.
    // Default promisify behavior for multi-value callbacks returns an array.
    const mockAsyncExec = (cmd, opts, callback) => {
      if (typeof opts === 'function') { callback = opts; opts = {}; }
      if (cmd === 'git rev-parse --git-dir') {
        callback(null, path.join(tmpProject, '.git') + '\n', '');
      } else if (cmd.includes('git config --local --get core.hooksPath')) {
        // No repository-level entry: real git exits 1. See the sync mock above.
        const cmdErr = new Error('Command failed: git config --local --get core.hooksPath');
        cmdErr.status = 1;
        callback(cmdErr, '', '');
      } else if (cmd.includes('git config --global core.hooksPath')) {
        callback(null, cmd.includes('--unset') ? '' : globalHooksDir() + '\n', '');
      } else if (cmd === 'node --version') {
        callback(null, 'v20.0.0\n', '');
      } else if (cmd === 'git --version') {
        callback(null, 'git version 2.39.0\n', '');
      } else {
        callback(null, '', '');
      }
    };
    mockAsyncExec[util.promisify.custom] = (cmd, options) => {
      return new Promise((resolve, reject) => {
        mockAsyncExec(cmd, options, (err, stdout, stderr) => {
          if (err) { err.stdout = stdout || ''; err.stderr = stderr || ''; reject(err); }
          else { resolve({ stdout, stderr }); }
        });
      });
    };
    cp.exec = mockAsyncExec;
  }

  // doctor() calls checkUpgrade() which hits npm registry; seed cache to skip.
  // Set XP_GATE_CACHE_DIR so check-version.js resolves to the temp dir,
  // avoiding dependency on os.homedir() cross-platform behavior.
  /**
   * Serve a canned npm registry response, so no test in this file touches the
   * network.
   *
   * Why this exists (#964): AC-004-01 DELETES the version cache and lets doctor
   * query registry.npmjs.org. That fetch ends with a fire-and-forget
   * `getVersionTime(...).then(() => writeCache(...))`, and `writeCache` resolves
   * its destination through `process.env.XP_GATE_CACHE_DIR` AT RESOLUTION TIME.
   * The next test sets its own cache dir and seeds it with an old remote version;
   * the still-pending write-back then lands in THAT directory and replaces the
   * seed with the real published version. Measured: the seeded `0.1.0` became
   * `0.41.136`. AC-004-02 then saw "remote is newer" and printed an upgrade
   * prompt, failing on a machine where nothing about doctor had changed -- and
   * passing again as soon as the repo version caught up with npm. The assertion
   * was reading the registry, not the code.
   *
   * With `https.get` stubbed, both cases are hermetic: the "outdated" case gets a
   * version that is always newer, the "up to date" case a version that is always
   * older, and neither depends on what has been published today.
   *
   * The fake mirrors the contract `check-version.js` actually uses:
   * `https.get(url, { timeout }, cb)` (and the two-argument form), a response
   * exposing `statusCode` plus `data`/`end` events, and a request exposing
   * `on('error'|'timeout')` and `destroy()`. A fake that omitted those would make
   * a real regression in that contract invisible.
   *
   * @param {string} latest version the fake registry reports as newest
   * @param {string} [publishedAt] ISO timestamp for that version
   */
  function mockRegistry(latest, publishedAt = '') {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const { Readable } = require('node:stream');
    if (!originalHttpsGet) originalHttpsGet = https.get;

    https.get = (url, options, callback) => {
      registryCalls += 1;
      const done = typeof options === 'function' ? options : callback;
      const req = new EventEmitter();
      req.destroy = () => {};
      const res = new Readable({ read() {} });
      res.statusCode = 200;
      process.nextTick(() => {
        done(res);
        res.push(JSON.stringify({ latest, time: { [latest]: publishedAt } }));
        res.push(null);
      });
      return req;
    };
  }

  function seedVersionCache() {
    process.env.XP_GATE_CACHE_DIR = path.join(tmpHome, '.xp-gate');
    const cacheDir = process.env.XP_GATE_CACHE_DIR;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, 'version-cache.json'),
      JSON.stringify({ ts: Date.now(), version: '0.8.12', publishedAt: '' })
    );
  }

  function mockExecFail() {
    cp.execSync = () => {
      throw new Error('Command failed');
    };
    const mockAsyncExec = (cmd, opts, callback) => {
      if (typeof opts === 'function') { callback = opts; }
      callback(new Error('Command failed'), '', '');
    };
    mockAsyncExec[util.promisify.custom] = () => {
      return Promise.reject(new Error('Command failed'));
    };
    cp.exec = mockAsyncExec;
  }

  // === AC-05: healthy diagnosis ===

  it('AC-05: doctor reports all checks passed for healthy local install', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Config file'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Hooks'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Adapters directory'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('All checks passed'));
  });

  it('AC-05: doctor reports all checks passed for healthy global install', async () => {
    setupGlobalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  // === AC-08: partial uninstall detection ===

  it('AC-08: doctor detects missing hooks in partial install', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove hooks to simulate partial state
    fs.unlinkSync(path.join(projectHooksDir(), 'pre-commit'));
    fs.unlinkSync(path.join(projectHooksDir(), 'pre-push'));
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Missing')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('pre-commit')
    );
  });

  it('AC-08: doctor detects a missing post-merge hook', async () => {
    setupLocalInstall();
    seedVersionCache();
    fs.unlinkSync(path.join(projectHooksDir(), 'post-merge'));
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('post-merge')
    );
  });

  it('AC-08: doctor detects missing config file', async () => {
    // No config at all
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Config file: Not found')
    );
  });

  it('AC-08: doctor detects corrupt config JSON', async () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), 'this is not json');

    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Corrupt JSON')
    );
  });

  it('AC-08: doctor detects missing adapters', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove adapters dir
    fs.rmSync(projectAdaptersDir(), { recursive: true, force: true });
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Missing')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Adapters directory')
    );
  });

  it('AC-08: doctor detects wrong core.hooksPath in global mode', async () => {
    setupGlobalInstall();
    seedVersionCache();
    // Custom mock: returns wrong hooksPath to trigger detection
    cp.execSync = (cmd) => {
      if (cmd.includes('git config --global core.hooksPath')) {
        if (cmd.includes('--unset')) {
          return '';
        }
        return '/wrong/path\n';
      }
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd === 'node --version') {
        return 'v20.0.0\n';
      }
      if (cmd === 'git --version') {
        return 'git version 2.39.0\n';
      }
      return '';
    };
    // Async mock matching execSync above
    const mockAsyncExec = (cmd, opts, callback) => {
      if (typeof opts === 'function') { callback = opts; opts = {}; }
      if (cmd.includes('git config --global core.hooksPath')) {
        callback(null, cmd.includes('--unset') ? '' : '/wrong/path\n', '');
      } else if (cmd === 'git rev-parse --git-dir') {
        callback(null, path.join(tmpProject, '.git') + '\n', '');
      } else if (cmd === 'node --version') {
        callback(null, 'v20.0.0\n', '');
      } else if (cmd === 'git --version') {
        callback(null, 'git version 2.39.0\n', '');
      } else {
        callback(null, '', '');
      }
    };
    mockAsyncExec[util.promisify.custom] = (cmd, options) => {
      return new Promise((resolve, reject) => {
        mockAsyncExec(cmd, options, (err, stdout, stderr) => {
          if (err) { err.stdout = stdout || ''; err.stderr = stderr || ''; reject(err); }
          else { resolve({ stdout, stderr }); }
        });
      });
    };
    cp.exec = mockAsyncExec;
    const { doctor } = require('../doctor');
    const result = await doctor([]);
    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Expected '));
  });

  // === AC-10: --fix only when mode === "active" ===

  it('AC-10: doctor --fix does nothing when mode is uninstalled', async () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(
      configFile(),
      JSON.stringify({ mode: 'uninstalled', uninstalled: '2025-01-01' }, null, 2)
    );

    const { doctor } = require('../doctor');
    const result = await doctor(['--fix']);
    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('xp-gate is not installed'));
  });

  it('AC-10: doctor --fix reinstall hooks when mode is active and hooks missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove hooks to create a fixable issue
    fs.unlinkSync(path.join(projectHooksDir(), 'pre-commit'));
    fs.unlinkSync(path.join(projectHooksDir(), 'pre-push'));
    mockExecSuccess();
    const { doctor } = require('../doctor');
    const result = await doctor(['--fix']);
    expect(result).toBe(0);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(true);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(true);
  });

  it('AC-10: doctor --fix restores a missing post-merge hook', async () => {
    setupLocalInstall();
    seedVersionCache();
    fs.unlinkSync(path.join(projectHooksDir(), 'post-merge'));
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    expect(fs.existsSync(path.join(projectHooksDir(), 'post-merge'))).toBe(true);
  });

  it('AC-10: doctor --fix reinstall adapters when mode is active and adapters missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    // `src/npm-package/adapters/` is a GENERATED mirror since ccfc22f3 (P1-E): it
    // is gitignored, so a fresh CI checkout does not have it. `--fix` restores
    // adapters FROM that directory, so without it the restore is impossible,
    // the issue survives, and doctor correctly returns 1. Locally the directory
    // existed from an earlier build, which is why this only failed on CI.
    //
    // Generate it through the same prepack step that creates it in production,
    // rather than committing copies back or skipping the case.
    ensureAdapterSourceGenerated();
    // Remove adapters
    fs.rmSync(projectAdaptersDir(), { recursive: true, force: true });
    mockExecSuccess();
    const { doctor } = require('../doctor');
    const result = await doctor(['--fix']);
    expect(result).toBe(0);
    expect(fs.existsSync(projectAdaptersDir())).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'typescript.sh'))).toBe(true);
  });

  it('AC-10: doctor --fix corrects core.hooksPath in global mode', async () => {
    setupGlobalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Mock hooksPath pointing somewhere else
    cp.execSync = (cmd) => {
      if (cmd.includes('git config --global core.hooksPath')) {
        if (cmd.includes('--unset')) {
          return '';
        }
        // Return WRONG path to trigger fix
        return '/wrong/path\n';
      }
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd === 'node --version') {
        return 'v20.0.0\n';
      }
      if (cmd === 'git --version') {
        return 'git version 2.39.0\n';
      }
      return '';
    };
    // Async exec mock for execWithTimeout (util.promisify(exec) in doctor.js)
    const mockAsyncExec = (cmd, opts, callback) => {
      if (typeof opts === 'function') { callback = opts; opts = {}; }
      if (cmd === 'git rev-parse --git-dir') {
        callback(null, path.join(tmpProject, '.git') + '\n', '');
      } else if (cmd.includes('git config --global core.hooksPath')) {
        callback(null, cmd.includes('--unset') ? '' : '/wrong/path\n', '');
      } else if (cmd === 'node --version') {
        callback(null, 'v20.0.0\n', '');
      } else if (cmd === 'git --version') {
        callback(null, 'git version 2.39.0\n', '');
      } else {
        callback(null, '', '');
      }
    };
    mockAsyncExec[util.promisify.custom] = (cmd, options) => {
      return new Promise((resolve, reject) => {
        mockAsyncExec(cmd, options, (err, stdout, stderr) => {
          if (err) { err.stdout = stdout || ''; err.stderr = stderr || ''; reject(err); }
          else { resolve({ stdout, stderr }); }
        });
      });
    };
    cp.exec = mockAsyncExec;
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    // Exit 1 because post-fix diagnosis still sees wrong path (mock returns wrong path)
    expect(result).toBe(1);
    // Verify fix was attempted — the hook files exist from setupGlobalInstall
    expect(fs.existsSync(path.join(globalHooksDir(), 'pre-commit'))).toBe(true);
  });

  it('AC-10: doctor --fix does NOT fix corrupt config', async () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), 'not valid json');

    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(1);
    // Corrupt config cannot be auto-fixed
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Corrupt JSON')
    );
  });

  // === Edge cases ===

  it('AC-488: doctor rejects unknown flags instead of silently ignoring them', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doctor } = require('../doctor');
    const result = await doctor(['--syn-hooks', 'extra-arg']);
    expect(result).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown flag'));
    errorSpy.mockRestore();
  });

  it('AC-488: doctor still accepts its documented flags', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doctor } = require('../doctor');
    const result = await doctor(['--fix', '--sync-hooks']);
    // Asserted on the RETURN VALUE as well as the absence of flag errors. "No
    // error was printed" alone cannot tell "the flags were understood" from "the
    // function never got far enough to print anything", which is exactly the
    // regression this case exists for: an unrecognised flag makes doctor bail out
    // before it reports anything, and silence reads as success.
    expect(errorSpy).not.toHaveBeenCalled();
    // AC-488 is about flag PARSING, not about this machine being healthy: the exit
    // code legitimately varies with the install state, so the assertion is that it
    // is a doctor verdict (0/1) rather than a crash or an undefined return.
    expect([0, 1]).toContain(result);
    errorSpy.mockRestore();
  });

  it('reports exit code 1 with unhealthy or missing install', async () => {
    const { doctor } = require('../doctor');
    const result = await doctor([]);
    expect(result).toBe(1);
  });

  it('detects missing environment dependencies', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Make checkBash fail for this test (detect-deps module already loaded + mocked in beforeAll)
    const detectDeps = require('../detect-deps.js');
    const origCheckBash = detectDeps.checkBash;
    detectDeps.checkBash = () => ({ ok: false, message: 'Not found' });
    mockExecFail();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Not found')
    );

    // Restore
    detectDeps.checkBash = origCheckBash;
  });

  // === Issue #186: Version mismatch detection ===

  it('detects version mismatch when config version differs from package version', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Write config with old version
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    cfg.version = '0.3.1.1';
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Version mismatch')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('0.3.1.1')
    );
  });

  it('passes version check when config version matches package version', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Write config with matching version
    const pkg = JSON.parse(fs.readFileSync(
      path.join(path.dirname(path.dirname(require.resolve('../doctor'))), 'package.json'), 'utf8'
    ));
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    cfg.version = pkg.version;
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  it('passes version check when config has no version field (legacy)', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Config without version field — legacy install, should not fail
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  // === Issue #188: templateDir validation ===

  it('detects templateDir pointing to wrong platform directory', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Write config with stale opencode templateDir when qoder is active
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    cfg.templateDir = path.join(tmpHome, '.config', 'opencode', 'git-hooks-template');
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));

    // Create qoder marker to simulate qoder environment
    fs.mkdirSync(path.join(tmpHome, '.qoder', 'skills'), { recursive: true });

    // Need fresh module because shared-paths caches detectPlatform at module load
    delete require.cache[require.resolve('../shared-paths')];
    delete require.cache[require.resolve('../doctor')];
    const { doctor: doc2 } = require('../doctor');
    mockExecSuccess();

    const result = await doc2([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('templateDir')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('opencode')
    );
  });

  it('passes templateDir check when templateDir matches current platform', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Write config with correct qoder templateDir
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    cfg.templateDir = path.join(tmpHome, '.qoder', 'git-hooks-template');
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));

    // Create qoder marker — must exist BEFORE loading shared-paths
    fs.mkdirSync(path.join(tmpHome, '.qoder', 'skills'), { recursive: true });

    // Fresh require so shared-paths detectPlatform() sees .qoder/skills
    delete require.cache[require.resolve('../shared-paths')];
    delete require.cache[require.resolve('../doctor')];
    mockExecSuccess();
    const { doctor: doc2 } = require('../doctor');

    const result = await doc2([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  it('passes templateDir check when config has no templateDir field (legacy)', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Config without templateDir — legacy install, should not fail
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  // === REQ-001-04: doctor 集成版本升级检查 (AC-004-01/02) ===

  it('AC-004-01: doctor shows upgrade prompt at end when outdated', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    mockExecSuccess();
    // Serve a version that is always newer than whatever is installed, so the
    // case does not depend on what npm published today -- and never on a live
    // request (see mockRegistry).
    mockRegistry('99.0.0', new Date(Date.now() - 86400000).toISOString());
    process.env.XP_GATE_CACHE_DIR = path.join(tmpHome, '.xp-gate');
    const cacheFile = path.join(process.env.XP_GATE_CACHE_DIR, 'version-cache.json');
    if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);

    delete require.cache[require.resolve('../doctor')];
    delete require.cache[require.resolve('../check-version.js')];
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    // The case is only meaningful if doctor actually asked the registry; a cache
    // hit would make it assert yesterday's answer.
    expect(registryCalls).toBeGreaterThan(0);
    // Doctor should output upgrade message when outdated
    const output = logSpy.mock.calls.map(c => c[0] || '').join('\n');
    expect(output).toMatch(/newer version|upgrade|v\d+\.\d+\.\d+/);
  }, 30000);

  it('AC-004-02: doctor does NOT show upgrade prompt when up to date', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    mockExecSuccess();
    // The registry reports exactly the installed version: equality is the
    // boundary this case is named for, and where a `>=`-vs-`>` slip would hide.
    // An older remote would only prove "local ahead", a different question.
    //
    // The remote is mocked in its REAL shape, not copied from the local string:
    // npm dist-tags carry three segments while this repo builds four
    // (`0.41.139.0`), so production compares a 4-segment local against a
    // 3-segment remote and relies on compareVersions padding the shorter one.
    // Handing the test a 4-segment remote would skip that padding and pass even
    // if it broke.
    const { getLocalVersion, compareVersions } = require('../check-version.js');
    const localVersion = getLocalVersion();
    expect(localVersion, 'the fixture needs a readable local version').toBeTruthy();
    const remoteVersion = localVersion.split('.').slice(0, 3).join('.');
    expect(
      compareVersions(localVersion, remoteVersion),
      'the mocked remote must compare EQUAL to the local build, or this case is not the boundary'
    ).toBe(0);
    mockRegistry(remoteVersion);
    process.env.XP_GATE_CACHE_DIR = path.join(tmpHome, '.xp-gate');

    delete require.cache[require.resolve('../doctor')];
    delete require.cache[require.resolve('../check-version.js')];
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(registryCalls).toBeGreaterThan(0);
    const output = logSpy.mock.calls.map(c => c[0] || '').join('\n');
    // Should NOT contain upgrade-related messages
    expect(output).not.toMatch(/newer version|upgrade/i);
  });

  it('AC-004-03: doctor does NOT fail when version check throws', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    mockExecSuccess();
    // Write corrupt cache to trigger checkUpgrade error path
    const cachePath = path.join(tmpHome, '.xp-gate', 'version-cache.json');
    fs.writeFileSync(cachePath, 'not json');

    delete require.cache[require.resolve('../doctor')];
    delete require.cache[require.resolve('../check-version.js')];
    const { doctor } = require('../doctor');

    // Doctor should NOT throw — version check is non-blocking
    const result = await doctor([]);
    expect(result).toBe(0);
  });

  // === Issue #186: --fix syncs global hooks from package source ===

  it('--fix syncs global hooks when they are outdated', async () => {
    setupGlobalInstall();
    seedVersionCache();
    // Write an outdated pre-commit hook (different content)
    const oldContent = '#!/bin/bash\n# OpenCode Quality Gates - Pre-Commit Hook - OLD VERSION\n';
    fs.writeFileSync(path.join(globalHooksDir(), 'pre-commit'), oldContent);
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    // Should have restored from package source
    const restoredContent = fs.readFileSync(path.join(globalHooksDir(), 'pre-commit'), 'utf8');
    expect(restoredContent).not.toBe(oldContent);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Restored')
    );
  });

  // === Check 9: TUI auto-registration (tui.json) ===

  it('Check 9: PASS when tui.json registers the package root', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    // Create tui.json with the plugin registered
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ plugin: ['@boyingliu01/opencode-plugin'] }, null, 2));
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('@boyingliu01/opencode-plugin registered')
    );
  });

  it('Check 9: FAIL when tui.json is missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    // Ensure no tui.json -- but KEEP the OpenCode config directory. #840: an
    // absent directory now means "OpenCode is not installed" and reports SKIP,
    // because there is nothing to register a TUI into and no OpenCode-specific
    // check should exist on that machine. This case is about an install that IS
    // present and has not registered its TUI, which is the real finding.
    if (fs.existsSync(tuiJsonPath())) fs.unlinkSync(tuiJsonPath());
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('TUI registration: Not registered')
    );
  });

  it('Check 9: FAIL when tui.json exists without @boyingliu01/opencode-plugin/tui entry', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ plugin: ['some-other-plugin'] }, null, 2));
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('TUI registration: Not registered')
    );
  });

  it('Check 9: WARN when tui.json exists but has no plugin array', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ someKey: 'value' }, null, 2));
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('TUI registration: Not registered')
    );
  });

  it('Check 9: FAIL with backup when tui.json is corrupt JSON', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), 'this is not { valid json');
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('TUI registration: Corrupt')
    );
  });

  // === --fix TUI registration ===

  // 15s, not vitest's 5s default (#588). This case runs the full `doctor(['--fix'])`
  // pipeline over a real temp install: it writes hooks, adapters and tui.json and
  // re-diagnoses. Measured in isolation it takes ~3.8s, which is already 76% of the
  // default budget — so under the full suite (where 200 files share the machine) it
  // crossed 5s and failed with "Test timed out in 5000ms". The work is legitimate;
  // the budget was simply too tight for it. Similar cases in this file take 2-4s.
  it('--fix: diagnoses TUI not registered then re-diagnoses after fix', { timeout: 15000 }, async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    // No tui.json
    if (fs.existsSync(path.join(tmpHome, '.config', 'opencode'))) {
      fs.rmSync(path.join(tmpHome, '.config', 'opencode'), { recursive: true, force: true });
    }
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    // After fix, tui.json should exist with the plugin registered
    expect(fs.existsSync(tuiJsonPath())).toBe(true);
    const tui = JSON.parse(fs.readFileSync(tuiJsonPath(), 'utf8'));
    expect(tui.plugin).toContain('@boyingliu01/opencode-plugin');
  });

  it('--fix: append to existing tui.json plugin array', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ plugin: ['some-other-plugin'] }, null, 2));
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    const tui = JSON.parse(fs.readFileSync(tuiJsonPath(), 'utf8'));
    expect(tui.plugin).toContain('some-other-plugin');
    expect(tui.plugin).toContain('@boyingliu01/opencode-plugin');
  });

  it('--fix: idempotent — does not duplicate entry when already registered', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(tuiJsonPath()), { recursive: true });
    fs.writeFileSync(tuiJsonPath(), JSON.stringify({ plugin: ['@boyingliu01/opencode-plugin'] }, null, 2));
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    const tui = JSON.parse(fs.readFileSync(tuiJsonPath(), 'utf8'));
    // Should still have exactly one entry
    expect(tui.plugin.filter(p => p === '@boyingliu01/opencode-plugin').length).toBe(1);
  });

  // === Issue #263 follow-up: Gate script detection ===

  function createGateScripts(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const gateScripts = require('../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
    for (const script of gateScripts) {
      fs.writeFileSync(path.join(dir, script), `#!/bin/bash\n# ${script}\n`);
    }
  }

  it('gate scripts: PASS when all expected gate scripts exist', async () => {
    setupLocalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    createGateScripts(projectAdaptersDir());
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Gate scripts')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('gate script(s) present')
    );
  });

  it('gate scripts: FAIL when gate scripts are missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Clear adapters dir and create with only language adapters, no gate scripts
    fs.rmSync(projectAdaptersDir(), { recursive: true, force: true });
    fs.mkdirSync(projectAdaptersDir(), { recursive: true });
    fs.writeFileSync(path.join(projectAdaptersDir(), 'typescript.sh'), '#!/bin/bash\n');
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor([]);

    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Gate scripts')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Missing')
    );
  });

  it('--fix: restores missing gate scripts', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Clear adapters dir and create with only language adapters, no gate scripts
    fs.rmSync(projectAdaptersDir(), { recursive: true, force: true });
    fs.mkdirSync(projectAdaptersDir(), { recursive: true });
    fs.writeFileSync(path.join(projectAdaptersDir(), 'typescript.sh'), '#!/bin/bash\n');
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-3.sh'))).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-4.sh'))).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-7.sh'))).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-8.sh'))).toBe(true);
    // gate-9.sh was deleted (#738/#717). It carried a "DEAD CODE — NOT
    // EXECUTED" banner and no hook sourced it; the SAST gate is gate-10.sh.
    // Restoring it would re-ship a script that cannot run into every consumer
    // repo — which is how a C# SAST fix once landed in a file nothing executes.
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-9.sh'))).toBe(false);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'gate-10.sh'))).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Restored')
    );
  });

  it('--fix: idempotent for gate scripts — does not overwrite existing', async () => {
    setupLocalInstall();
    seedVersionCache();
    createGateScripts(projectAdaptersDir());
    const originalContent = fs.readFileSync(path.join(projectAdaptersDir(), 'gate-3.sh'), 'utf8');
    mockExecSuccess();
    const { doctor } = require('../doctor');

    const result = await doctor(['--fix']);

    expect(result).toBe(0);
    const currentContent = fs.readFileSync(path.join(projectAdaptersDir(), 'gate-3.sh'), 'utf8');
    expect(currentContent).toBe(originalContent);
  });

  it('--format json returns valid JSON with tools field', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    const { doctor } = require('../doctor');
    const { formatDoctorJson } = require('../doctor');

    const checks = [
      { name: 'CLI tool: jscpd (Gate 2)', status: 'PASS', detail: 'v0.3.5' },
      { name: 'CLI tool: lizard (Gate 3)', status: 'WARN', detail: 'Not found' },
    ];
    const json = formatDoctorJson(checks, 1);
    expect(json.ok).toBe(false);
    expect(json.issues).toBe(1);
    expect(json.checks).toHaveLength(2);
    expect(json.missing_tools).toBeDefined();
  });

  it('--format json returns ok:true when no issues', async () => {
    const { formatDoctorJson } = require('../doctor');
    const checks = [
      { name: 'CLI tool: jscpd (Gate 2)', status: 'PASS', detail: 'v0.3.5' },
    ];
    const json = formatDoctorJson(checks, 0);
    expect(json.ok).toBe(true);
    expect(json.issues).toBe(0);
  });

  // AC-488-08: the flag was advertised in the release notes since the version
  // that added doctor, and rejected as an unknown flag until now. Asserting the
  // FORMATTER alone would pass while `doctor --format json` still crashed, so
  // this runs the command and inspects what a script would actually parse.
  it('AC-488-08: doctor --format json emits one parseable document and nothing else', async () => {
    setupLocalInstall();
    seedVersionCache();
    mockExecSuccess();
    const { doctor } = require('../doctor');
    const seen = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg) => { seen.push(String(msg)); });

    let code;
    try {
      code = await doctor(['--format', 'json']);
    } finally {
      logSpy.mockRestore();
    }

    expect(seen, `expected exactly one JSON line, got:\n${seen.join('\n')}`).toHaveLength(1);
    const doc = JSON.parse(seen[0]);
    expect(doc.ok).toBe(code === 0);
    expect(Array.isArray(doc.checks)).toBe(true);
    expect(doc.checks.length).toBeGreaterThan(0);
    expect(seen[0]).not.toMatch(/XP-Gate Doctor|Diagnosis Report/);
  });

  it('AC-488-08: a machine-readable doctor run cannot also mutate the machine', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doctor } = require('../doctor');

    expect(await doctor(['--format', 'json', '--fix'])).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--fix'));
    expect(await doctor(['--json', '--sync-hooks'])).toBe(1);
    errorSpy.mockRestore();
  });

  it('AC-488-08: an unknown --format value is rejected instead of silently ignored', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doctor } = require('../doctor');

    expect(await doctor(['--format', 'yaml'])).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--format'));
    errorSpy.mockRestore();
  });

  // AC-488-09 (#488 Round 4, feasibility): the same class as the original issue —
  // a flag that is accepted and then does nothing. `--format` with no value, and
  // `--force` with no mode that reads it, both looked like they ran.
  it('AC-488-09: a value-less --format is rejected instead of silently dropping the flag', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { doctor } = require('../doctor');

    expect(await doctor(['--format'])).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--format'));
    errorSpy.mockRestore();
  });

  it('AC-488-09: --force is refused when no mode consumes it', () => {
    // Asserted through the pure contract rather than by running the command:
    // the only mode that reads --force is the one that copies files over the
    // installed hooks, so a run-based assertion would mutate this machine.
    const { doctorFlagContract } = require('../doctor');

    const bare = doctorFlagContract(['--force']);
    expect(bare.errors).toHaveLength(2);
    expect(bare.errors[0]).toContain('--force');
    expect(bare.errors[0]).toContain('--sync-hooks');
    expect(doctorFlagContract(['--fix', '--force']).errors.length, '--fix does not read --force either').toBeGreaterThan(0);

    const synced = doctorFlagContract(['--sync-hooks', '--force']);
    expect(synced.errors, synced.errors.join('\n')).toHaveLength(0);
    expect(synced.force).toBe(true);
    expect(synced.syncHooks).toBe(true);
  });

  it('AC-488-09: --install-tools is refused unless --fix is the mode that reads it', () => {
    const { doctorFlagContract } = require('../doctor');

    const bare = doctorFlagContract(['--install-tools']);
    expect(bare.errors).toHaveLength(2);
    expect(bare.errors[0]).toContain('--install-tools');
    expect(bare.errors[0]).toContain('--fix');
    expect(doctorFlagContract(['--sync-hooks', '--install-tools']).errors.length).toBeGreaterThan(0);

    const fixing = doctorFlagContract(['--fix', '--install-tools']);
    expect(fixing.errors, fixing.errors.join('\n')).toHaveLength(0);
    expect(fixing.installToolsFlag).toBe(true);
  });
});
