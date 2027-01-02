'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const util = require('node:util');
const { ensureDir, readText, writeText, removeFile, removeTree } = require('./fs-fixture.js');

/**
 * Shared fixture harness for the doctor test suites.
 *
 * Holds the temp HOME/project state, the per-test env/mock setup and teardown,
 * and the fixture builders. Extracted so more than one test file can exercise
 * doctor without copying the setup.
 */

function beforeAllImpl(state) {
  // Snapshot + suppress: Test fixtures don't install real CLI tools.
  delete require.cache[require.resolve('../../detect-deps.js')];
  const detectDeps = require('../../detect-deps.js');
  if (Array.isArray(detectDeps.GATE_CLI_TOOLS)) {
    state.originalDetectDepsTools = [...detectDeps.GATE_CLI_TOOLS];
    detectDeps.GATE_CLI_TOOLS.length = 0;
  }
  // Mock checkBash to return success by default (tests override as needed)
  detectDeps.checkBash = () => ({
    ok: true,
    path: 'bash',
    version: '5.1.16',
  });
}

function afterAllImpl(state) {
  // Restore the shared global so downstream suite runs are not polluted.
  if (state.originalDetectDepsTools) {
    delete require.cache[require.resolve('../../detect-deps.js')];
    const detectDeps = require('../../detect-deps.js');
    if (Array.isArray(detectDeps.GATE_CLI_TOOLS)) {
      detectDeps.GATE_CLI_TOOLS.length = 0;
      detectDeps.GATE_CLI_TOOLS.push(...state.originalDetectDepsTools);
    }
  }
}

function beforeEachImpl(state) {
  prepareTempEnvironmentImpl(state);
  installDoctorStubsImpl(state);
  stubSpawnSyncImpl();
}

function prepareTempEnvironmentImpl(state) {
  state.originalHome = process.env.HOME;
  state.originalXpGateCacheDir = process.env.XP_GATE_CACHE_DIR;
  state.originalRepoRoot = process.env.XP_GATE_REPO_ROOT;
  state.originalExecSync = cp.execSync;
  state.originalExec = cp.exec;
  state.originalSpawnSync = cp.spawnSync;
  // Unique per-describe + per-test prefixes to avoid parallel collisions.
  state.tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `xpgate-dr-${state.describeId}-`));
  state.tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), `xpgate-dr-proj-${state.describeId}-`));
  process.env.HOME = state.tmpHome;
  state.registryCalls = 0;
  // #451: the hook-drift check reads the canonical githooks/ of *this* repo
  // when no override is given. In a fixture whose whole point is "a healthy
  // installation", that would compare the real checkout against synthetic
  // temp files and always report drift. Point it at an empty dir instead:
  // these tests assert installation health, not drift.
  process.env.XP_GATE_REPO_ROOT = path.join(state.tmpProject, 'no-repo-hooks');
  vi.resetModules();
  // Invalidate all cached modules that load path/environment globals at require-time.
  // Do NOT invalidate detect-deps.js — its GATE_CLI_TOOLS was already cleared in beforeAll
  // and reloading it would restore the full tool list, breaking the test mock setup.
  const modulesToInvalidate = [
    '../../doctor', '../../uninstall', '../../init', '../../shared-paths',
    '../../check-version.js', '../../doctor-tui', '../../language-tools.js',
  ];
  for (const mod of modulesToInvalidate) {
    try { delete require.cache[require.resolve(mod)]; } catch { /* first load */ }
  }
}

function installDoctorStubsImpl(state) {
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
  // them, and they must be installed BEFORE require('../../doctor') captures its
  // destructured imports.
  const languageTools = require('../../language-tools.js');
  languageTools.getToolsForLanguages = () => ({});
  languageTools.detectProjectLanguages = () => ({ detected: [], configFiles: {} });
  const checkVersion = require('../../check-version.js');
  checkVersion.checkUpgrade = async () => ({ status: 'current' });
  checkVersion.formatUpgradeMsg = () => '';
  state.logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}

function stubSpawnSyncImpl() {
  // doctor.js destructures `const { execSync, execFileSync, spawnSync } =
  // require('child_process')`, so each reloaded copy captures the function
  // objects that exist at require time. Patching cp.spawnSync AFTER the
  // reload has no effect on it -- that was tried, and the file did not get
  // faster by a single millisecond. The patch therefore goes on the module
  // object here, before the next test's `require('../../doctor')` runs.
  //
  // Why it is safe: checkSpawnCapability() exists to warn a user whose sandbox
  // forbids sync spawns, and no case in this file asserts its verdict. Every
  // real git call here is likewise probing an environment the fixtures have
  // deliberately redirected to state.tmpHome/state.tmpProject, so "not a git repository"
  // is the honest answer rather than a fabricated one. Measured on this
  // machine, one doctor() call spent 80% of its samples inside spawnSync.
  cp.spawnSync = () => ({ error: null, status: 0, stdout: 'v24.0.0\n', stderr: '' });
}

async function afterEachImpl(state) {
  // Restore the real https.get first, then let any pending write-back from this
  // test drain while its cache dir is still the active one. Without the drain,
  // a promise created here can land in the NEXT test's cache dir -- the exact
  // cross-test leak #964 was opened for.
  if (state.originalHttpsGet) {
    require('node:https').get = state.originalHttpsGet;
  }
  // Several macrotasks, not one: the pending chain is `.then()` on an I/O
  // callback, so a single tick is not a boundary.
  //
  // This is HYGIENE, NOT CORRECTNESS (#964): the write-back now captures its
  // destination when the request starts, so it can no longer be redirected into
  // the next test's cache. What remains is keeping state.tmpHome from being recreated
  // after it is removed. If this loop were deleted, the tests would still be
  // correct -- do not let a future reader believe otherwise.
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  process.env.HOME = state.originalHome;
  process.env.XP_GATE_CACHE_DIR = state.originalXpGateCacheDir;
  if (state.originalRepoRoot === undefined) delete process.env.XP_GATE_REPO_ROOT;
  else process.env.XP_GATE_REPO_ROOT = state.originalRepoRoot;
  cp.execSync = state.originalExecSync;
  cp.exec = state.originalExec;
  cp.spawnSync = state.originalSpawnSync;
  if (state.tmpHome && fs.existsSync(state.tmpHome)) {
    fs.rmSync(state.tmpHome, { recursive: true, force: true });
  }
  if (state.tmpProject && fs.existsSync(state.tmpProject)) {
    fs.rmSync(state.tmpProject, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
}

function configFileImpl(state) {
  return path.join(state.tmpHome, '.config', 'xp-gate', 'xp-gate.json');
}

function globalHooksDirImpl(state) {
  return path.join(state.tmpHome, '.config', 'xp-gate', 'hooks');
}

function seedModuleRuntimeDepsImpl(state) {
  const configDir = path.join(state.tmpHome, '.config', 'xp-gate');
  for (const name of Object.keys(require('../../init').moduleRuntimeDeps())) {
    const dir = path.join(configDir, 'node_modules', name);
    ensureDir(dir);
    writeText(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
}

function globalAdaptersDirImpl(state) {
  return path.join(state.tmpHome, '.config', 'xp-gate', 'adapters');
}

function projectHooksDirImpl(state) {
  return path.join(state.tmpProject, '.git', 'hooks');
}

function projectGithooksDirImpl(state) {
  return path.join(state.tmpProject, 'githooks');
}

function projectAdaptersDirImpl(state) {
  return path.join(state.tmpProject, 'githooks', 'adapters');
}

function ensureAdapterSourceGeneratedImpl(state) {
  const pkgRoot = path.join(__dirname, '..', '..', '..');
  const mirror = path.join(pkgRoot, 'adapters');
  if (fs.existsSync(path.join(mirror, 'typescript.sh'))) return;
  // doctor tests set XP_GATE_REPO_ROOT to a temp fixture (no-repo-hooks). The
  // generator must read the REAL repo's canonical githooks/adapters, not that
  // fixture, or it exits on the first missing skill/plugin (mutation dry-run).
  const env = { ...process.env, XP_GATE_REPO_ROOT: path.resolve(pkgRoot, '..', '..') };
  require('node:child_process').execFileSync(
    process.execPath,
    [path.join(pkgRoot, 'scripts', 'sync-package-content.js')],
    { cwd: pkgRoot, stdio: 'ignore', env }
  );
}

function createXpGatePreCommitImpl(state, dir) {
  ensureDir(dir);
  writeText(path.join(dir, 'pre-commit'), '#!/bin/bash\n# OpenCode Quality Gates - Pre-Commit Hook - Test\n');
}

function createXpGatePrePushImpl(state, dir) {
  ensureDir(dir);
  // Mirror the banner the shipped hook actually carries. The previous fixture used
  // '# Pre-push Hook — 8 gates:', which no shipped hook has ever contained -- so
  // these "healthy install" cases passed against a fixture while every real
  // installation failed (#854). A fixture that disagrees with the product turns
  // the test into a check on itself.
  writeText(path.join(dir, 'pre-push'), '#!/bin/bash\n# Pre-push Hook: Gate 10 (Build Integrity) + M (Mutation)\n');
}

function createXpGatePostMergeImpl(state, dir) {
  ensureDir(dir);
  writeText(path.join(dir, 'post-merge'), '#!/usr/bin/env bash\n# post-merge - XP-Gate VERSION sync hook\n');
}

function createXpGateAdapterCommonImpl(state, dir) {
  ensureDir(dir);
  writeText(path.join(dir, 'adapter-common.sh'), '#!/usr/bin/env bash\n\n# Common adapter functions\ndetect_project_lang() {\n  echo "typescript"\n}\n');
}

function createXpGateAdapterScriptsImpl(state, dir) {
  ensureDir(path.join(dir, 'adapters'));
  writeText(path.join(dir, 'adapters', 'typescript.sh'), '#!/usr/bin/env bash\necho "ts adapter"\n');
  writeText(path.join(dir, 'adapters', 'python.sh'), '#!/usr/bin/env bash\necho "py adapter"\n');
  const gateScripts = require('../../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
  for (const script of gateScripts) {
    writeText(path.join(dir, 'adapters', script), `#!/bin/bash\n# ${script}\n`);
  }
}

function tuiJsonPathImpl(state) {
  return path.join(state.tmpHome, '.config', 'opencode', 'tui.json');
}

function ensureTuiRegisteredImpl(state) {
  writeTuiPluginsImpl(state, ['@boyingliu01/opencode-plugin']);
}

function setupLocalInstallImpl(state) {
  createXpGatePreCommitImpl(state, projectHooksDirImpl(state));
  createXpGatePrePushImpl(state, projectHooksDirImpl(state));
  createXpGatePostMergeImpl(state, projectHooksDirImpl(state));
  createXpGateAdapterCommonImpl(state, projectGithooksDirImpl(state));
  createXpGateAdapterScriptsImpl(state, projectGithooksDirImpl(state));

  ensureDir(path.dirname(configFileImpl(state)));
  // #969: a healthy install also has its module runtime deps. Without them the new
  // "Module runtime deps" check correctly reports drift, and every "all checks passed"
  // case would be asserting a healthiness the fixture never provided.
  seedModuleRuntimeDepsImpl(state);
  writeText(configFileImpl(state), JSON.stringify({
      mode: 'local',
      lastInit: new Date().toISOString()
    }, null, 2));
}

function setupGlobalInstallImpl(state) {
  // #969: see setupLocalInstall -- a healthy global install has its module deps too.
  seedModuleRuntimeDepsImpl(state);
  createXpGatePreCommitImpl(state, globalHooksDirImpl(state));
  createXpGatePrePushImpl(state, globalHooksDirImpl(state));
  createXpGatePostMergeImpl(state, globalHooksDirImpl(state));
  createXpGateAdapterCommonImpl(state, globalAdaptersDirImpl(state));
  // For global mode, create adapters directly in globalAdaptersDir (not in a subdirectory)
  ensureDir(globalAdaptersDirImpl(state));
  writeText(path.join(globalAdaptersDirImpl(state), 'typescript.sh'), '#!/usr/bin/env bash\necho "ts adapter"\n');
  writeText(path.join(globalAdaptersDirImpl(state), 'python.sh'), '#!/usr/bin/env bash\necho "py adapter"\n');
  const gateScripts = require('../../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
  for (const script of gateScripts) {
    writeText(path.join(globalAdaptersDirImpl(state), script), `#!/bin/bash\n# ${script}\n`);
  }
  createXpGatePreCommitImpl(state, projectHooksDirImpl(state));
  createXpGatePrePushImpl(state, projectHooksDirImpl(state));
  createXpGateAdapterCommonImpl(state, projectGithooksDirImpl(state));
  createXpGateAdapterScriptsImpl(state, projectGithooksDirImpl(state));

  ensureDir(path.dirname(configFileImpl(state)));
  writeText(configFileImpl(state), JSON.stringify({
      mode: 'global',
      lastInit: new Date().toISOString()
    }, null, 2));
}

function installExecMocksImpl(state, { hooksPath, localGet = 'empty' }) {
  const answer = (cmd) => {
    if (cmd.includes('git config --global core.hooksPath')) {
      return cmd.includes('--unset') ? '' : hooksPath + '\n';
    }
    if (cmd.includes('git config --local --get core.hooksPath')) {
      if (localGet === 'error') {
        const err = new Error('Command failed: git config --local --get core.hooksPath');
        err.status = 1;
        throw err;
      }
      return '';
    }
    if (cmd === 'git rev-parse --git-dir') return path.join(state.tmpProject, '.git') + '\n';
    if (cmd === 'node --version') return 'v20.0.0\n';
    if (cmd === 'git --version') return 'git version 2.39.0\n';
    return '';
  };
  cp.execSync = answer;
  const mockAsyncExec = (cmd, opts, callback) => {
    if (typeof opts === 'function') { callback = opts; opts = {}; }
    try {
      callback(null, answer(cmd), '');
    } catch (err) {
      callback(err, '', '');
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

function mockExecSuccessImpl(state) {
  installExecMocksImpl(state, { hooksPath: globalHooksDirImpl(state), localGet: 'error' });
}

function writeTuiPluginsImpl(state, plugins) {
  ensureDir(path.dirname(tuiJsonPathImpl(state)));
  writeText(tuiJsonPathImpl(state), JSON.stringify({ plugin: plugins }, null, 2));
}

function setupLocalDoctorBaseImpl(state, { withTui = false } = {}) {
  setupLocalInstallImpl(state);
  if (withTui) ensureTuiRegisteredImpl(state);
  seedVersionCacheImpl(state);
}

function setupLocalDoctorImpl(state, { withTui = false } = {}) {
  setupLocalInstallImpl(state);
  if (withTui) ensureTuiRegisteredImpl(state);
  seedVersionCacheImpl(state);
  mockExecSuccessImpl(state);
}

async function runDoctorImpl(state, args) {
  const { doctor } = require('../../doctor');
  return doctor(args);
}

function expectLogImpl(state, needle) {
  expect(state.logSpy).toHaveBeenCalledWith(expect.stringContaining(needle));
}

function mockRegistryImpl(state, latest, publishedAt = '') {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  if (!state.originalHttpsGet) state.originalHttpsGet = https.get;

  https.get = (url, options, callback) => {
    state.registryCalls += 1;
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

function seedVersionCacheImpl(state) {
  process.env.XP_GATE_CACHE_DIR = path.join(state.tmpHome, '.xp-gate');
  const cacheDir = process.env.XP_GATE_CACHE_DIR;
  ensureDir(cacheDir);
  writeText(path.join(cacheDir, 'version-cache.json'), JSON.stringify({ ts: Date.now(), version: '0.8.12', publishedAt: '' }));
}

function mockExecFailImpl(state) {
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

function createDoctorHarness(describeId) {
  const state = {
    describeId,
    tmpHome: null,
    tmpProject: null,
    originalHome: null,
    originalXpGateCacheDir: null,
    originalRepoRoot: null,
    originalDetectDepsTools: null,
    originalExecSync: null,
    originalExec: null,
    originalSpawnSync: null,
    originalHttpsGet: null,
    logSpy: null,
    registryCalls: 0,
  };
  return makeHarnessApi(state);
}

function makeHarnessApi(state) {
  const bind = (fn) => (...args) => fn(state, ...args);
  return {
    beforeAll: bind(beforeAllImpl),
    afterAll: bind(afterAllImpl),
    beforeEach: bind(beforeEachImpl),
    afterEach: bind(afterEachImpl),
    configFile: bind(configFileImpl),
    globalHooksDir: bind(globalHooksDirImpl),
    seedModuleRuntimeDeps: bind(seedModuleRuntimeDepsImpl),
    globalAdaptersDir: bind(globalAdaptersDirImpl),
    projectHooksDir: bind(projectHooksDirImpl),
    projectGithooksDir: bind(projectGithooksDirImpl),
    projectAdaptersDir: bind(projectAdaptersDirImpl),
    ensureAdapterSourceGenerated: bind(ensureAdapterSourceGeneratedImpl),
    createXpGatePreCommit: bind(createXpGatePreCommitImpl),
    createXpGatePrePush: bind(createXpGatePrePushImpl),
    createXpGatePostMerge: bind(createXpGatePostMergeImpl),
    createXpGateAdapterCommon: bind(createXpGateAdapterCommonImpl),
    createXpGateAdapterScripts: bind(createXpGateAdapterScriptsImpl),
    tuiJsonPath: bind(tuiJsonPathImpl),
    ensureTuiRegistered: bind(ensureTuiRegisteredImpl),
    setupLocalInstall: bind(setupLocalInstallImpl),
    setupGlobalInstall: bind(setupGlobalInstallImpl),
    installExecMocks: bind(installExecMocksImpl),
    mockExecSuccess: bind(mockExecSuccessImpl),
    writeTuiPlugins: bind(writeTuiPluginsImpl),
    setupLocalDoctorBase: bind(setupLocalDoctorBaseImpl),
    setupLocalDoctor: bind(setupLocalDoctorImpl),
    runDoctor: bind(runDoctorImpl),
    expectLog: bind(expectLogImpl),
    mockRegistry: bind(mockRegistryImpl),
    seedVersionCache: bind(seedVersionCacheImpl),
    mockExecFail: bind(mockExecFailImpl),
    get tmpHome() { return state.tmpHome; },
    get tmpProject() { return state.tmpProject; },
    get logSpy() { return state.logSpy; },
    get registryCalls() { return state.registryCalls; },
  };
}

module.exports = { createDoctorHarness };
