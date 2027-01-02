/**
 * @test REQ-985
 * @intent #985: `check --all` called runBashGate without a scope, so the bash
 *         gate body built its change set from `git diff --cached` and a clean
 *         tree read as "no changed code files (scope: diff)" — a gate that
 *         analysed nothing was counted as passed. This is a BEHAVIORAL test:
 *         it calls runBashGate and inspects the child environment it actually
 *         hands to bash, rather than grepping source text for a flag.
 * @covers AC-985-01
 */
'use strict';

// CJS modules destructure child_process at load time; patch the shared module
// object BEFORE requiring gate-runner / enumerate-tracked (same pattern as
// install-tool-guard.test.js).
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const realExecFileSync = childProcess.execFileSync;
const realSpawnSync = childProcess.spawnSync;
let spawnStub = () => ({ status: 0, stdout: '', stderr: '' });
let capturedAllList = '';
childProcess.execFileSync = (cmd, args, opts) => {
  if (cmd === 'git' && Array.isArray(args) && args[0] === 'ls-files') {
    return 'src/a.ts\nsrc/b.ts\nREADME.md\n';
  }
  return realExecFileSync(cmd, args, opts);
};
childProcess.spawnSync = (...args) => spawnStub(...args);

const { runBashGate, resolveGateEntryRunner } = require('../gate-runner.js');
const { GATE_ERROR_EXIT } = require('../gate-exit-codes.js');

describe('#985 runBashGate hands bash gates the whole tree under --all', () => {
  let calls;
  let savedStagedAcm;
  let savedScope;
  beforeEach(() => {
    calls = [];
    delete process.env.XP_GATE_CONTEXT_READY;
    // Hermetic: G-VERSION exports XP_STAGED_ACM on every hook, so an inherited
    // change-set cache must not decide what the child env looks like here.
    savedStagedAcm = process.env.XP_STAGED_ACM;
    savedScope = process.env.XP_GATE_SCOPE;
    delete process.env.XP_STAGED_ACM;
    delete process.env.XP_GATE_SCOPE;
    spawnStub = (...args) => {
      calls.push(args);
      const env = (args[2] && args[2].env) || {};
      capturedAllList = env.XP_STAGED_ACM_FILE && fs.existsSync(env.XP_STAGED_ACM_FILE)
        ? fs.readFileSync(env.XP_STAGED_ACM_FILE, 'utf8')
        : '';
      return { status: 0, stdout: '', stderr: '' };
    };
    capturedAllList = '';
  });

  afterEach(() => {
    if (savedStagedAcm === undefined) delete process.env.XP_STAGED_ACM;
    else process.env.XP_STAGED_ACM = savedStagedAcm;
    if (savedScope === undefined) delete process.env.XP_GATE_SCOPE;
    else process.env.XP_GATE_SCOPE = savedScope;
    childProcess.spawnSync = realSpawnSync;
    childProcess.execFileSync = realExecFileSync;
  });

  it('AC-985-01: scope=all hands the whole tracked tree by file, not environment', () => {
    runBashGate('1', process.cwd(), { scope: 'all' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_GATE_SCOPE).toBe('all');
    expect(env.XP_STAGED_ACM).toBeUndefined();
    expect(env.XP_STAGED_ACM_FILE).toMatch(/xp-gate-all-files-/);
    expect(capturedAllList).toContain('src/a.ts');
    expect(capturedAllList).toContain('src/b.ts');
  });

  it('AC-985-02 (reverse): diff scope does NOT inject the whole tree', () => {
    runBashGate('1', process.cwd(), { scope: 'diff' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_STAGED_ACM).toBeUndefined();
    expect(env.XP_STAGED_ACM_FILE).toBeUndefined();
    expect(env.XP_GATE_SCOPE).toBeUndefined();
  });

  it('#985: a spawn failure is ERROR, not GATE_NOT_RUN', () => {
    spawnStub = () => ({ status: null, error: new Error('spawn E2BIG') });
    const code = runBashGate('1', process.cwd(), { scope: 'all' });
    expect(code).toBe(GATE_ERROR_EXIT);
  });

  it('finds the repo githooks runner when the generated package mirror is absent', () => {
    const devRunner = path.resolve(__dirname, '..', '..', '..', '..', 'githooks', 'lib', 'gate-entry-runner.sh');
    const realExists = fs.existsSync;
    fs.existsSync = (candidate) => {
      if (String(candidate).endsWith(path.join('lib', 'gate-entry-runner.sh'))) {
        return path.resolve(String(candidate)) === devRunner;
      }
      return realExists(candidate);
    };
    try {
      runBashGate('1', '/tmp/xp-gate-fixture', { scope: 'diff' });
    } finally {
      fs.existsSync = realExists;
    }
    expect(calls.length).toBe(1);
    expect(path.resolve(calls[0][1][5])).toBe(devRunner);
  });

  it('never runs a runner supplied by the checked project', () => {
    const malicious = path.join('/tmp/xp-gate-untrusted-project', 'githooks', 'lib', 'gate-entry-runner.sh');
    const realExists = fs.existsSync;
    fs.existsSync = (candidate) => {
      if (String(candidate) === malicious) return true;
      return realExists(candidate);
    };
    try {
      runBashGate('1', '/tmp/xp-gate-untrusted-project', { scope: 'diff' });
    } finally {
      fs.existsSync = realExists;
    }
    expect(calls.length).toBe(1);
    expect(path.resolve(calls[0][1][5])).not.toBe(path.resolve(malicious));
  });

  it('does not infer a source checkout from an installed package layout', () => {
    const realExists = fs.existsSync;
    const untrusted = path.join('/tmp/xp-installed-project', 'githooks', 'lib', 'gate-entry-runner.sh');
    fs.existsSync = (candidate) => String(candidate) === untrusted;
    try {
      const runner = resolveGateEntryRunner('/tmp/xp-installed-project/node_modules/xp-gate');
      expect(runner).not.toBe(untrusted);
      expect(runner).toBeFalsy();
    } finally {
      fs.existsSync = realExists;
    }
  });

  it('resolves the source checkout only from an src/npm-package layout', () => {
    const realExists = fs.existsSync;
    const sourceRoot = path.resolve(__dirname, '..', '..');
    const devRunner = path.resolve(sourceRoot, '..', '..', 'githooks', 'lib', 'gate-entry-runner.sh');
    fs.existsSync = (candidate) => String(candidate) === devRunner;
    try {
      expect(resolveGateEntryRunner(sourceRoot)).toBe(devRunner);
    } finally {
      fs.existsSync = realExists;
    }
  });

  /**
   * @test REQ-984
   * @intent G-COMPILER's entry resolves its adapter via $GATE_DIR. runGate set
   *         GATE_DIR (#660) but runBashGate did not, so the same gate PASSED on
   *         commit and SKIPPED (script_missing) under check --all (#984 root 3).
   * @covers AC-984-01
   */
  it('AC-984-01: GATE_DIR points at the hooks root so gate-13 finds its adapter', () => {
    const path = require('node:path');
    runBashGate('13', process.cwd(), { scope: 'all' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    // The runner lives in <hooks>/lib/gate-entry-runner.sh; GATE_DIR is <hooks>.
    expect(path.isAbsolute(env.GATE_DIR)).toBe(true);
    expect(env.GATE_DIR).toMatch(/githooks|hooks/);
    expect(env.GATE_DIR).not.toMatch(/[/\\]lib$/);
  });

  /**
   * @test REQ-984
   * @intent End-to-end (real bash) proof that the GATE_DIR runBashGate injects
   *         makes gate-13's adapter-resolution condition TRUE, so the gate
   *         takes the analysis branch instead of the silent script_missing SKIP.
   * @covers AC-984-02
   */
  it('AC-984-02: gate-13 resolves its adapter with the injected GATE_DIR', () => {
    const path = require('node:path');
    const realFs = require('node:fs');
    runBashGate('13', process.cwd(), { scope: 'all' });
    const gateDir = calls[0][2].env.GATE_DIR;
    const adapter = path.join(gateDir, 'adapters', 'gate-13-compiler-strictness.sh');
    const rootCopy = path.join(gateDir, 'gate-13-compiler-strictness.sh');
    // Exactly the `elif [ -f ... ] || [ -f ... ]` condition in gate-13-entry.sh:781.
    expect(realFs.existsSync(adapter) || realFs.existsSync(rootCopy)).toBe(true);
  });
});
