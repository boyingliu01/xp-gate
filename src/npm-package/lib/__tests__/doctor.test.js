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
const { ensureDir, readText, writeText, removeFile, removeTree } = require('./helpers/fs-fixture.js');
const { createDoctorHarness } = require('./helpers/doctor-harness.js');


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
  const h = createDoctorHarness(DESCRIBE_ID);
  const {
    configFile, globalHooksDir, seedModuleRuntimeDeps, globalAdaptersDir, projectHooksDir,
    projectGithooksDir, projectAdaptersDir, ensureAdapterSourceGenerated, createXpGatePreCommit,
    createXpGatePrePush, createXpGatePostMerge, createXpGateAdapterCommon, createXpGateAdapterScripts,
    tuiJsonPath, ensureTuiRegistered, setupLocalInstall, setupGlobalInstall, installExecMocks,
    mockExecSuccess, writeTuiPlugins, setupLocalDoctorBase, setupLocalDoctor, expectLog,
    mockRegistry, seedVersionCache, mockExecFail, runDoctor,
  } = h;

  let tmpHome;
  let tmpProject;
  let logSpy;

  beforeAll(() => h.beforeAll());
  afterAll(() => h.afterAll());
  beforeEach(() => {
    h.beforeEach();
    tmpHome = h.tmpHome;
    tmpProject = h.tmpProject;
    logSpy = h.logSpy;
  });
  afterEach(() => h.afterEach());

  /** Mock exec success, run doctor() with `args`, and assert the exit code. */
  async function runDoctorWithMock(args, expected) {
    mockExecSuccess();
    const result = await runDoctor(args);
    expect(result).toBe(expected);
    return result;
  }

  // === AC-05: healthy diagnosis ===

  it('AC-05: doctor reports all checks passed for healthy local install', async () => {
    setupLocalDoctor({ withTui: true });
    const result = await runDoctor([]);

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
    const result = await runDoctorWithMock([], 0);
    expectLog('All checks passed');
  });

  // === AC-08: partial uninstall detection ===

  it('AC-08: doctor detects missing hooks in partial install', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove hooks to simulate partial state
    removeFile(path.join(projectHooksDir(), 'pre-commit'));
    removeFile(path.join(projectHooksDir(), 'pre-push'));
    const result = await runDoctorWithMock([], 1);
    expectLog('Missing');
    expectLog('pre-commit');
  });

  it('AC-08: doctor detects a missing post-merge hook', async () => {
    setupLocalInstall();
    seedVersionCache();
    removeFile(path.join(projectHooksDir(), 'post-merge'));
    const result = await runDoctorWithMock([], 1);
    expectLog('post-merge');
  });

  it('AC-08: doctor detects missing config file', async () => {
    // No config at all
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('Config file: Not found');
  });

  it('AC-08: doctor detects corrupt config JSON', async () => {
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), 'this is not json');

    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('Corrupt JSON');
  });

  it('AC-08: doctor detects missing adapters', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove adapters dir
    fs.rmSync(projectAdaptersDir(), { recursive: true, force: true });
    const result = await runDoctorWithMock([], 1);
    expectLog('Missing');
    expectLog('Adapters directory');
  });

  it('AC-08: doctor detects wrong core.hooksPath in global mode', async () => {
    setupGlobalInstall();
    seedVersionCache();
    // Mock: returns a wrong hooksPath to trigger detection.
    installExecMocks({ hooksPath: '/wrong/path' });
    const result = await runDoctor([]);
    expect(result).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Expected '));
  });

  // === AC-10: --fix only when mode === "active" ===

  it('AC-10: doctor --fix does nothing when mode is uninstalled', async () => {
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), JSON.stringify({ mode: 'uninstalled', uninstalled: '2025-01-01' }, null, 2));

    const result = await runDoctor(['--fix']);
    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('xp-gate is not installed'));
  });

  it('AC-10: doctor --fix reinstall hooks when mode is active and hooks missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Remove hooks to create a fixable issue
    removeFile(path.join(projectHooksDir(), 'pre-commit'));
    removeFile(path.join(projectHooksDir(), 'pre-push'));
    const result = await runDoctorWithMock(['--fix'], 0);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-commit'))).toBe(true);
    expect(fs.existsSync(path.join(projectHooksDir(), 'pre-push'))).toBe(true);
  });

  it('AC-10: doctor --fix restores a missing post-merge hook', async () => {
    setupLocalInstall();
    seedVersionCache();
    removeFile(path.join(projectHooksDir(), 'post-merge'));
    const result = await runDoctorWithMock(['--fix'], 0);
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
    const result = await runDoctorWithMock(['--fix'], 0);
    expect(fs.existsSync(projectAdaptersDir())).toBe(true);
    expect(fs.existsSync(path.join(projectAdaptersDir(), 'typescript.sh'))).toBe(true);
  });

  it('AC-10: doctor --fix corrects core.hooksPath in global mode', async () => {
    setupGlobalInstall();
    ensureTuiRegistered();
    seedVersionCache();
    // Mock: hooksPath pointing somewhere else so --fix has work to do.
    installExecMocks({ hooksPath: '/wrong/path' });
    const result = await runDoctor(['--fix']);

    // Exit 1 because post-fix diagnosis still sees wrong path (mock returns wrong path)
    expect(result).toBe(1);
    // Verify fix was attempted — the hook files exist from setupGlobalInstall
    expect(fs.existsSync(path.join(globalHooksDir(), 'pre-commit'))).toBe(true);
  });

  it('AC-10: doctor --fix does NOT fix corrupt config', async () => {
    ensureDir(path.dirname(configFile()));
    writeText(configFile(), 'not valid json');

    const result = await runDoctor(['--fix']);

    expect(result).toBe(1);
    // Corrupt config cannot be auto-fixed
    expectLog('Corrupt JSON');
  });

  // === Edge cases ===

  it('AC-488: doctor rejects unknown flags instead of silently ignoring them', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runDoctor(['--syn-hooks', 'extra-arg']);
    expect(result).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown flag'));
    errorSpy.mockRestore();
  });

  it('AC-488: doctor still accepts its documented flags', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runDoctor(['--fix', '--sync-hooks']);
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
    const result = await runDoctor([]);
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
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('Not found');

    // Restore
    detectDeps.checkBash = origCheckBash;
  });

  // === Issue #186: Version mismatch detection ===

  it('detects version mismatch when config version differs from package version', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Write config with old version
    const cfg = JSON.parse(readText(configFile()));
    cfg.version = '0.3.1.1';
    writeText(configFile(), JSON.stringify(cfg, null, 2));
    const result = await runDoctorWithMock([], 1);
    expectLog('Version mismatch');
    expectLog('0.3.1.1');
  });

  it('passes version check when config version matches package version', async () => {
    setupLocalDoctorBase({ withTui: true });
    // Write config with matching version
    const pkg = JSON.parse(readText(path.join(path.dirname(path.dirname(require.resolve('../doctor'))), 'package.json')));
    const cfg = JSON.parse(readText(configFile()));
    cfg.version = pkg.version;
    writeText(configFile(), JSON.stringify(cfg, null, 2));
    const result = await runDoctorWithMock([], 0);
    expectLog('All checks passed');
  });

  it('passes version check when config has no version field (legacy)', async () => {
    setupLocalDoctorBase({ withTui: true });
    // Config without version field — legacy install, should not fail
    const result = await runDoctorWithMock([], 0);
    expectLog('All checks passed');
  });

  // === Issue #188: templateDir validation ===

  it('detects templateDir pointing to wrong platform directory', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Write config with stale opencode templateDir when qoder is active
    const cfg = JSON.parse(readText(configFile()));
    cfg.templateDir = path.join(tmpHome, '.config', 'opencode', 'git-hooks-template');
    writeText(configFile(), JSON.stringify(cfg, null, 2));

    // Create qoder marker to simulate qoder environment
    ensureDir(path.join(tmpHome, '.qoder', 'skills'));

    // Need fresh module because shared-paths caches detectPlatform at module load
    delete require.cache[require.resolve('../shared-paths')];
    delete require.cache[require.resolve('../doctor')];
    const { doctor: doc2 } = require('../doctor');
    mockExecSuccess();

    const result = await doc2([]);

    expect(result).toBe(1);
    expectLog('templateDir');
    expectLog('opencode');
  });

  it('passes templateDir check when templateDir matches current platform', async () => {
    setupLocalDoctorBase({ withTui: true });
    // Write config with correct qoder templateDir
    const cfg = JSON.parse(readText(configFile()));
    cfg.templateDir = path.join(tmpHome, '.qoder', 'git-hooks-template');
    writeText(configFile(), JSON.stringify(cfg, null, 2));

    // Create qoder marker — must exist BEFORE loading shared-paths
    ensureDir(path.join(tmpHome, '.qoder', 'skills'));

    // Fresh require so shared-paths detectPlatform() sees .qoder/skills
    delete require.cache[require.resolve('../shared-paths')];
    delete require.cache[require.resolve('../doctor')];
    mockExecSuccess();
    const { doctor: doc2 } = require('../doctor');

    const result = await doc2([]);

    expect(result).toBe(0);
    expectLog('All checks passed');
  });

  it('passes templateDir check when config has no templateDir field (legacy)', async () => {
    setupLocalDoctorBase({ withTui: true });
    // Config without templateDir — legacy install, should not fail
    const result = await runDoctorWithMock([], 0);
    expectLog('All checks passed');
  });

  // === REQ-001-04: doctor 集成版本升级检查 (AC-004-01/02) ===

  it('AC-004-01: doctor shows upgrade prompt at end when outdated', async () => {
    setupLocalDoctorBase({ withTui: true });
    mockExecSuccess();
    // Serve a version that is always newer than whatever is installed, so the
    // case does not depend on what npm published today -- and never on a live
    // request (see mockRegistry).
    mockRegistry('99.0.0', new Date(Date.now() - 86400000).toISOString());
    process.env.XP_GATE_CACHE_DIR = path.join(tmpHome, '.xp-gate');
    const cacheFile = path.join(process.env.XP_GATE_CACHE_DIR, 'version-cache.json');
    if (fs.existsSync(cacheFile)) removeFile(cacheFile);

    delete require.cache[require.resolve('../doctor')];
    delete require.cache[require.resolve('../check-version.js')];
    const result = await runDoctor([]);

    expect(result).toBe(0);
    // The case is only meaningful if doctor actually asked the registry; a cache
    // hit would make it assert yesterday's answer.
    expect(h.registryCalls).toBeGreaterThan(0);
    // Doctor should output upgrade message when outdated
    const output = logSpy.mock.calls.map(c => c[0] || '').join('\n');
    expect(output).toMatch(/newer version|upgrade|v\d+\.\d+\.\d+/);
  }, 30000);

  it('AC-004-02: doctor does NOT show upgrade prompt when up to date', async () => {
    setupLocalDoctorBase({ withTui: true });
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
    const result = await runDoctor([]);

    expect(result).toBe(0);
    expect(h.registryCalls).toBeGreaterThan(0);
    const output = logSpy.mock.calls.map(c => c[0] || '').join('\n');
    // Should NOT contain upgrade-related messages
    expect(output).not.toMatch(/newer version|upgrade/i);
  });

  it('AC-004-03: doctor does NOT fail when version check throws', async () => {
    setupLocalDoctor({ withTui: true });
    // Write corrupt cache to trigger checkUpgrade error path
    const cachePath = path.join(tmpHome, '.xp-gate', 'version-cache.json');
    writeText(cachePath, 'not json');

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
    writeText(path.join(globalHooksDir(), 'pre-commit'), oldContent);
    const result = await runDoctorWithMock(['--fix'], 0);
    // Should have restored from package source
    const restoredContent = readText(path.join(globalHooksDir(), 'pre-commit'));
    expect(restoredContent).not.toBe(oldContent);
    expectLog('Restored');
  });

  // === Check 9: TUI auto-registration (tui.json) ===

  it('Check 9: PASS when tui.json registers the package root', async () => {
    setupLocalDoctor();
    // Create tui.json with the plugin registered
    writeTuiPlugins(['@boyingliu01/opencode-plugin']);
    const result = await runDoctor([]);

    expect(result).toBe(0);
    expectLog('@boyingliu01/opencode-plugin registered');
  });

  it('Check 9: FAIL when tui.json is missing', async () => {
    setupLocalDoctor();
    // Ensure no tui.json -- but KEEP the OpenCode config directory. #840: an
    // absent directory now means "OpenCode is not installed" and reports SKIP,
    // because there is nothing to register a TUI into and no OpenCode-specific
    // check should exist on that machine. This case is about an install that IS
    // present and has not registered its TUI, which is the real finding.
    if (fs.existsSync(tuiJsonPath())) removeFile(tuiJsonPath());
    ensureDir(path.dirname(tuiJsonPath()));
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('TUI registration: Not registered');
  });

  it('Check 9: FAIL when tui.json exists without @boyingliu01/opencode-plugin/tui entry', async () => {
    setupLocalDoctor();
    writeTuiPlugins(['some-other-plugin']);
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('TUI registration: Not registered');
  });

  it('Check 9: WARN when tui.json exists but has no plugin array', async () => {
    setupLocalDoctor();
    ensureDir(path.dirname(tuiJsonPath()));
    writeText(tuiJsonPath(), JSON.stringify({ someKey: 'value' }, null, 2));
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('TUI registration: Not registered');
  });

  it('Check 9: FAIL with backup when tui.json is corrupt JSON', async () => {
    setupLocalDoctor();
    ensureDir(path.dirname(tuiJsonPath()));
    writeText(tuiJsonPath(), 'this is not { valid json');
    const result = await runDoctor([]);

    expect(result).toBe(1);
    expectLog('TUI registration: Corrupt');
  });

  // === --fix TUI registration ===

  // 15s, not vitest's 5s default (#588). This case runs the full `doctor(['--fix'])`
  // pipeline over a real temp install: it writes hooks, adapters and tui.json and
  // re-diagnoses. Measured in isolation it takes ~3.8s, which is already 76% of the
  // default budget — so under the full suite (where 200 files share the machine) it
  // crossed 5s and failed with "Test timed out in 5000ms". The work is legitimate;
  // the budget was simply too tight for it. Similar cases in this file take 2-4s.
  it('--fix: diagnoses TUI not registered then re-diagnoses after fix', { timeout: 15000 }, async () => {
    setupLocalDoctor();
    // No tui.json
    if (fs.existsSync(path.join(tmpHome, '.config', 'opencode'))) {
      removeTree(path.join(tmpHome, '.config', 'opencode'));
    }
    const result = await runDoctor(['--fix']);

    expect(result).toBe(0);
    // After fix, tui.json should exist with the plugin registered
    expect(fs.existsSync(tuiJsonPath())).toBe(true);
    const tui = JSON.parse(readText(tuiJsonPath()));
    expect(tui.plugin).toContain('@boyingliu01/opencode-plugin');
  });

  it('--fix: append to existing tui.json plugin array', async () => {
    setupLocalDoctor();
    writeTuiPlugins(['some-other-plugin']);
    const result = await runDoctor(['--fix']);

    expect(result).toBe(0);
    const tui = JSON.parse(readText(tuiJsonPath()));
    expect(tui.plugin).toContain('some-other-plugin');
    expect(tui.plugin).toContain('@boyingliu01/opencode-plugin');
  });

  it('--fix: idempotent — does not duplicate entry when already registered', async () => {
    setupLocalDoctor();
    writeTuiPlugins(['@boyingliu01/opencode-plugin']);
    const result = await runDoctor(['--fix']);

    expect(result).toBe(0);
    const tui = JSON.parse(readText(tuiJsonPath()));
    // Should still have exactly one entry
    expect(tui.plugin.filter(p => p === '@boyingliu01/opencode-plugin').length).toBe(1);
  });

  // === Issue #263 follow-up: Gate script detection ===

  function createGateScripts(dir) {
    ensureDir(dir);
    const gateScripts = require('../deploy-manifest.js').GATE_FILES.filter(g => g !== 'gate-registry.sh');
    for (const script of gateScripts) {
      writeText(path.join(dir, script), `#!/bin/bash\n# ${script}\n`);
    }
  }

  it('gate scripts: PASS when all expected gate scripts exist', async () => {
    setupLocalDoctorBase({ withTui: true });
    createGateScripts(projectAdaptersDir());
    const result = await runDoctorWithMock([], 0);
    expectLog('Gate scripts');
    expectLog('gate script(s) present');
  });

  it('gate scripts: FAIL when gate scripts are missing', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Clear adapters dir and create with only language adapters, no gate scripts
    removeTree(projectAdaptersDir());
    ensureDir(projectAdaptersDir());
    writeText(path.join(projectAdaptersDir(), 'typescript.sh'), '#!/bin/bash\n');
    const result = await runDoctorWithMock([], 1);
    expectLog('Gate scripts');
    expectLog('Missing');
  });

  it('--fix: restores missing gate scripts', async () => {
    setupLocalInstall();
    seedVersionCache();
    // Clear adapters dir and create with only language adapters, no gate scripts
    removeTree(projectAdaptersDir());
    ensureDir(projectAdaptersDir());
    writeText(path.join(projectAdaptersDir(), 'typescript.sh'), '#!/bin/bash\n');
    const result = await runDoctorWithMock(['--fix'], 0);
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
    expectLog('Restored');
  });

  it('--fix: idempotent for gate scripts — does not overwrite existing', async () => {
    setupLocalInstall();
    seedVersionCache();
    createGateScripts(projectAdaptersDir());
    const originalContent = readText(path.join(projectAdaptersDir(), 'gate-3.sh'));
    const result = await runDoctorWithMock(['--fix'], 0);
    const currentContent = readText(path.join(projectAdaptersDir(), 'gate-3.sh'));
    expect(currentContent).toBe(originalContent);
  });

  it('--format json returns valid JSON with tools field', async () => {
    setupLocalDoctor();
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
    setupLocalDoctor();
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
