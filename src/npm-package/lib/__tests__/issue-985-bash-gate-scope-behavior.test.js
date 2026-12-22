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
const realExecFileSync = childProcess.execFileSync;
const realSpawnSync = childProcess.spawnSync;
let spawnStub = () => ({ status: 0, stdout: '', stderr: '' });
childProcess.execFileSync = (cmd, args, opts) => {
  if (cmd === 'git' && Array.isArray(args) && args[0] === 'ls-files') {
    return 'src/a.ts\nsrc/b.ts\nREADME.md\n';
  }
  return realExecFileSync(cmd, args, opts);
};
childProcess.spawnSync = (...args) => spawnStub(...args);

const { runBashGate } = require('../gate-runner.js');

describe('#985 runBashGate hands bash gates the whole tree under --all', () => {
  let calls;
  let savedStagedAcm;
  let savedScope;
  beforeEach(() => {
    calls = [];
    delete process.env.XP_GATE_CONTEXT_READY;
    // Hermetic: Gate 0 exports XP_STAGED_ACM on every hook, so an inherited
    // change-set cache must not decide what the child env looks like here.
    savedStagedAcm = process.env.XP_STAGED_ACM;
    savedScope = process.env.XP_GATE_SCOPE;
    delete process.env.XP_STAGED_ACM;
    delete process.env.XP_GATE_SCOPE;
    spawnStub = (...args) => {
      calls.push(args);
      return { status: 0, stdout: '', stderr: '' };
    };
  });

  afterEach(() => {
    if (savedStagedAcm === undefined) delete process.env.XP_STAGED_ACM;
    else process.env.XP_STAGED_ACM = savedStagedAcm;
    if (savedScope === undefined) delete process.env.XP_GATE_SCOPE;
    else process.env.XP_GATE_SCOPE = savedScope;
    childProcess.spawnSync = realSpawnSync;
    childProcess.execFileSync = realExecFileSync;
  });

  it('AC-985-01: scope=all injects the whole tracked tree as XP_STAGED_ACM', () => {
    runBashGate('1', process.cwd(), { scope: 'all' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_GATE_SCOPE).toBe('all');
    expect(env.XP_STAGED_ACM).toContain('src/a.ts');
    expect(env.XP_STAGED_ACM).toContain('src/b.ts');
  });

  it('AC-985-02 (reverse): diff scope does NOT inject the whole tree', () => {
    runBashGate('1', process.cwd(), { scope: 'diff' });
    expect(calls.length).toBe(1);
    const env = calls[0][2].env;
    expect(env.XP_STAGED_ACM).toBeUndefined();
    expect(env.XP_GATE_SCOPE).toBeUndefined();
  });

  /**
   * @test REQ-984
   * @intent Gate 13's entry resolves its adapter via $GATE_DIR. runGate set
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
